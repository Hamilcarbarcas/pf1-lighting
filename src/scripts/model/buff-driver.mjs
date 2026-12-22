/**
 * Buffs that emit light. DESIGN.md §12.7, §12.13 step 8.
 *
 * A buff carrying a descriptor with `trigger: "active"` puts a light on its actor's tokens while it
 * is active. `pf1.item.toggle` fires on create-while-active, toggle and delete, and duration expiry
 * arrives as a toggle to false (`actor-pf.mjs:322`).
 *
 * The hooks do not carry the change: each one triggers {@link reconcile}, which compares what the
 * buffs want with what the tokens carry. Idempotent, so `canvasReady` can reconcile a scene the
 * writer was not on when a buff toggled.
 *
 * The driver owns records whose id begins with {@link PREFIX} and nothing else (HUD, API and picker
 * lights share the anchor). `source` is the buff's uuid, so the reaper (§12.5.2) collects records
 * of a deleted buff.
 */

import { MODULE_ID } from "../constants.mjs";
import * as descriptor from "./descriptor.mjs";
import * as companion from "./companion.mjs";
import { isWriter } from "../ui/scene-config.mjs";

/** Every record this driver owns is `emit:<itemId>`, and no record it does not own ever is. */
const PREFIX = "emit:";

const recordId = (item) => `${PREFIX}${item.id}`;
const isOurs = (record) => typeof record?.id === "string" && record.id.startsWith(PREFIX);

/**
 * The effects this actor's buffs currently ask for, keyed by record id.
 *
 * @param {Actor} actor
 * @param {Set<string>} off - Item ids to treat as inactive whatever they currently say
 */
function wantedOn(actor, off) {
  const wanted = new Map();
  for (const item of actor?.items ?? []) {
    if (item.type !== "buff") continue;
    // `off` covers a delete: the item is still in the collection when the toggle hook fires.
    if (off.has(item.id) || !item.isActive) continue;

    const emits = descriptor.read(item);
    if (!emits || emits.trigger !== descriptor.TRIGGER.ACTIVE) continue;

    wanted.set(recordId(item), {
      id: recordId(item),
      source: item.uuid,
      preset: emits.preset,
      label: item.name,
      light: emits.light,
      config: emits.config,
    });
  }
  return wanted;
}

/** Has the descriptor moved under a record that is already placed? */
const differs = (record, effect) =>
  record.preset !== effect.preset ||
  record.label !== effect.label ||
  record.source !== effect.source;

/**
 * Bring an actor's tokens into line with what its buffs ask for. **Active GM only.**
 *
 * @param {Actor} actor
 * @param {object} [options]
 * @param {Iterable<string>} [options.off] - Item ids to treat as inactive
 * @param {string|null} [options.force] - A record id to re-apply even if it looks unchanged
 * @returns {Promise<{applied: number, cleared: number}>}
 */
export async function reconcile(actor, { off = [], force = null } = {}) {
  const report = { applied: 0, cleared: 0 };
  // One writer (§12).
  if (!isWriter() || !actor) return report;

  const anchors = companion.anchorsOf(actor);
  // No token on this scene is ordinary; `canvasReady` picks it up later.
  if (!anchors.length) return report;

  const wanted = wantedOn(actor, new Set(off));

  for (const doc of anchors) {
    const current = companion.list(doc);

    for (const record of current) {
      if (!isOurs(record) || wanted.has(record.id)) continue;
      report.cleared += (await companion.clear(doc, record.id)) > 0 ? 1 : 0;
    }

    for (const [id, effect] of wanted) {
      const existing = current.find((record) => record.id === id);
      // Already correct: no write.
      if (existing && id !== force && !differs(existing, effect)) continue;
      if (await companion.apply(doc, effect)) report.applied++;
    }
  }

  return report;
}

/* -------------------------------------------- */

/**
 * One reconcile at a time per actor, so overlapping runs do not decide against the same pre-state.
 * The relay already makes the writes safe; this saves redundant work.
 */
const queues = new Map();

function run(actor, options) {
  if (!actor?.id) return;
  const previous = queues.get(actor.id) ?? Promise.resolve();
  const next = previous
    .catch(() => {})
    .then(() => reconcile(actor, options))
    .catch((error) => console.error(`${MODULE_ID} | buff light reconcile failed`, error))
    .finally(() => {
      if (queues.get(actor.id) === next) queues.delete(actor.id);
    });
  queues.set(actor.id, next);
}

/** Did this update touch the descriptor? A v14 delete (`_del`) arrives under the same key. */
function touchesDescriptor(changes) {
  return foundry.utils.hasProperty(changes, `flags.${MODULE_ID}.${descriptor.EMITS_FLAG}`);
}

export function registerHooks() {
  // Toggle, create-while-active, delete-while-active and expiry
  // (`models/item/buff-model.mjs:103`, `:133`, `:157`).
  Hooks.on("pf1.item.toggle", (item, active) => {
    if (item?.type !== "buff" || !item.actor) return;
    run(item.actor, { off: active ? [] : [item.id] });
  });

  // A descriptor edited on an active buff; the toggle hook stays silent.
  Hooks.on("updateItem", (item, changes) => {
    if (!item?.actor || !touchesDescriptor(changes)) return;
    run(item.actor, { force: recordId(item) });
  });

  // A token dropped for an actor whose buff is already active.
  Hooks.on("createToken", (doc) => {
    if (doc?.actor) run(doc.actor);
  });

  // Reconcile every actor on the scene on arrival; no writes when nothing changed.
  Hooks.on("canvasReady", () => {
    if (!isWriter()) return;
    const actors = new Set();
    for (const token of canvas?.tokens?.placeables ?? []) {
      if (token.actor) actors.add(token.actor);
    }
    for (const actor of actors) run(actor);
  });
}

/** What the driver believes, for the console. */
export function status() {
  const out = [];
  for (const token of canvas?.tokens?.placeables ?? []) {
    for (const record of companion.list(token.document)) {
      if (isOurs(record)) out.push({ token: token.name, id: record.id, preset: record.preset, source: record.source });
    }
  }
  return { writer: isWriter(), pending: queues.size, records: out };
}
