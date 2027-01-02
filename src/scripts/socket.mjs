/**
 * The GM relay. DESIGN.md §12.5 and §12.13 step 2.
 *
 * Every write to a light-effect record goes through **the active GM**, and this is the wire.
 *
 * ## Why one writer
 *
 * `pf1.item.toggle` is fired from `_onUpdate` and `_onDelete`, so it runs on every connected
 * client. With every client writing, the record array would lose whichever write landed second. A
 * player may write their own token's flags (`common/documents/token.mjs:977-979`); that path is not
 * taken, because a second writer makes the array unsafe. One writer also puts §12.4's resolution in
 * one place.
 *
 * ## Operations
 *
 * Owners can request `apply`, `clear` and individual light placement. Cover changes and fuel settlement are GM-only.
 * Item transfers run locally on the writer, in the same queue as the other operations.
 *
 * ## The relay is not an authorization bypass
 *
 * Every operation checks the **sender's** ownership of the anchor, on the GM's side, against the
 * `senderId` Foundry appends itself (`dist/server/sockets.mjs`, `handleCustomSocket`). A client-side
 * check runs first for a prompt response, but it is advisory; this one decides.
 *
 * An effect on a token the player does **not** own (*darkness* on an enemy's weapon, a trap, a
 * vehicle) belongs to a GM-approved request, with §12.7's on-use targeting. Until then it is refused
 * with a message.
 *
 * ## The operation is sent, never the result
 *
 * A request says *add this record* or *remove what matches this*, and the GM computes the new array
 * from **its own** view of the document. A finished array would embed the sender's possibly stale
 * copy.
 */

import { MODULE_ID } from "./constants.mjs";
import { isWriter } from "./ui/scene-config.mjs";

/** Foundry's per-module channel. Requires `"socket": true` in `module.json`. */
const CHANNEL = `module.${MODULE_ID}`;

/** How long a requester waits for the GM before giving up. */
const TIMEOUT_MS = 10_000;

/** op → handler, registered by the module that owns the operation. */
const handlers = new Map();

/** requestId → {resolve, reject, timer} on the requesting client. */
const pending = new Map();

/**
 * Per-anchor promise chains, on the GM.
 *
 * @remarks
 * One writer is not on its own enough: two requests for the same token arriving in the same tick
 * would both read the document before either wrote it. Per anchor, so unrelated tokens do not wait
 * on each other.
 */
const queues = new Map();

function enqueue(key, task) {
  const previous = queues.get(key) ?? Promise.resolve();
  // `then(task, task)` rather than `.then(task)`: a failed predecessor must not cancel the queue.
  const next = previous.then(task, task);
  // The stored link swallows rejections, so a failure surfaces to its own caller and nowhere else.
  const link = next.catch(() => {});
  queues.set(key, link);
  // Drop the entry once nothing queued behind it; the identity check spares a newer tail.
  link.then(() => {
    if (queues.get(key) === link) queues.delete(key);
  });
  return next;
}

/** Run a GM-local inventory change in the same queue as relayed updates. */
export function localWrite(doc, task) {
  if (!isWriter()) return null;
  return enqueue(doc.uuid, task);
}

/**
 * Register an operation the GM will perform on request.
 *
 * @param {string} op
 * @param {(payload: object, senderId: string) => Promise<unknown>} handler
 */
export function register(op, handler) {
  handlers.set(op, handler);
}

/**
 * Perform an operation as the active GM, from wherever it was asked for.
 *
 * @remarks
 * Runs inline when this client *is* the active GM.
 *
 * @param {string} op
 * @param {object} payload - Must carry `anchorUuid`; it is the queue key
 * @returns {Promise<unknown>}
 */
export async function request(op, payload = {}) {
  if (!handlers.has(op)) throw new Error(`${MODULE_ID}: unknown operation "${op}"`);

  if (isWriter()) return run(op, payload, game.user.id);

  if (!game.users?.activeGM) {
    // With no GM connected, nothing happens rather than something half-happening.
    ui.notifications?.warn(
      game.i18n?.localize?.("PF1LIGHTING.Socket.NoGM") ?? "No GM is connected, so the lighting change was not made."
    );
    return null;
  }

  const id = foundry.utils.randomID();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`${MODULE_ID}: the GM did not answer a "${op}" request in time`));
    }, TIMEOUT_MS);
    pending.set(id, { resolve, reject, timer });
    game.socket.emit(CHANNEL, { type: "request", id, op, payload });
  });
}

/** Run a handler, serialized against everything else touching the same anchor. */
function run(op, payload, senderId) {
  const key = payload?.anchorUuid ?? "*";
  return enqueue(key, () => handlers.get(op)(payload, senderId));
}

/* -------------------------------------------- */

/**
 * @param {object} message
 * @param {string} senderId - Foundry appends the sending user's id itself
 *   (`dist/server/sockets.mjs`, `handleCustomSocket`), so a client cannot claim to be someone else.
 */
async function onMessage(message, senderId) {
  // socket.io neither awaits nor catches this handler. The inner `try` reports a handler failing
  // back over the wire; this one catches the frame around it.
  try {
    if (!message || typeof message !== "object") return;

    if (message.type === "request") {
      // Every client receives it; only `activeGM.isSelf` acts.
      if (!isWriter()) return;
      if (!handlers.has(message.op)) return;

      let result = null;
      let error = null;
      try {
        result = await run(message.op, message.payload ?? {}, senderId);
      } catch (caught) {
        error = caught?.message ?? String(caught);
        console.error(`${MODULE_ID} | relayed "${message.op}" failed`, caught);
      }
      game.socket.emit(CHANNEL, { type: "response", id: message.id, result, error });
      return;
    }

    if (message.type === "response") {
      const entry = pending.get(message.id);
      // Not ours: every client sees every response.
      if (!entry) return;
      pending.delete(message.id);
      clearTimeout(entry.timer);
      if (message.error) entry.reject(new Error(message.error));
      else entry.resolve(message.result);
    }
  } catch (caught) {
    console.error(`${MODULE_ID} | socket listener failed`, caught, message);
  }
}

export function registerHooks() {
  Hooks.once("ready", () => {
    if (!game.modules.get(MODULE_ID)?.socket) {
      // Silent failure otherwise: the server only binds the channel when the manifest declares it
      // (`dist/packages/package.mjs`, `registerCustomSocket`), so an emit is accepted and discarded.
      console.error(
        `${MODULE_ID} | "socket": true is missing from module.json — light effects cannot be relayed`
      );
      return;
    }
    game.socket.on(CHANNEL, onMessage);
  });
}

/** Debug readout. */
export function status() {
  const report = {
    channel: CHANNEL,
    declared: game.modules.get(MODULE_ID)?.socket === true,
    isWriter: isWriter(),
    activeGM: game.users?.activeGM?.name ?? null,
    operations: [...handlers.keys()],
    pending: pending.size,
    queues: queues.size,
  };
  console.error(`${MODULE_ID} | socket`, report);
  return report;
}
