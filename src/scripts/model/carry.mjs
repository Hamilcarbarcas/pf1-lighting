/**
 * A lit light item keeps burning when it changes hands. DESIGN.md §12.8.1.
 *
 * When the item a token's HUD light burns as leaves its actor entirely (dropped, looted, given
 * away), the light comes off that token. If an item of the same name then arrives on another actor
 * within {@link WINDOW_MS}, the light goes back on there, keeping `litAt` and `fuel.consumed`, so
 * the burn clock carries on as if nothing happened. What is in a lantern goes with it, lit or not. Item Piles is the usual mover, but nothing here
 * depends on it: a drop onto the map arrives as a new pile token whose items are created a moment
 * later, which is why this keys on the item's arrival rather than on Item Piles' own hooks.
 *
 * A partial move (one torch of five) leaves the light where it was.
 *
 * Runs on the active GM only; the writes go through the companion's GM primitives anyway.
 */

import * as companion from "./companion.mjs";
import { carriedOn, retainBurn, setTank, tankLeft } from "./light-items.mjs";
import { HUD_ID } from "../ui/token-hud.mjs";

/** How long a doused light waits for its item to turn up elsewhere. */
const WINDOW_MS = 5000;

/** Name, item type, compendium and initiating user → { transfer, left, sourceActorUuid, at }. The arrival may precede the queued removal. */
const pending = new Map();

const isActiveGM = () => !!game.users?.activeGM?.isSelf;

/** The item a record burns as: the HUD's own link, or the fuel clock's. */
export const itemIdOf = (record) => record?.item ?? record?.fuel?.itemId ?? null;

/** The HUD light on any of the actor's tokens that burns as this item, with its anchor. */
export function litBy(actor, itemId) {
  for (const anchor of companion.anchorsOf(actor)) {
    const record = companion.list(anchor).find((r) => r.id === HUD_ID && itemIdOf(r) === itemId);
    if (record) return { anchor, record };
  }
  return null;
}

/**
 * Whether an item is burning right now: a HUD light on one of its actor's tokens burns as it, or
 * an effect names it as its source. API: `api.lights.isLit(item)`.
 */
export function isItemLit(item) {
  const actor = item?.actor;
  if (!actor) return false;
  if (litBy(actor, item.id)) return true;
  return companion.anchorsOf(actor).some((anchor) => companion.list(anchor).some((r) => r.source === item.uuid));
}

const transferKey = (item, userId) =>
  JSON.stringify([item.name, item.type, item._stats?.compendiumSource ?? null, userId]);

async function onDeleteItem(item, userId) {
  if (!isActiveGM() || !item?.actor) return;
  const found = litBy(item.actor, item.id);
  if (!found) return companion.lostItem(item.actor, item.id);
  const transfer = companion.takeItem(found.anchor, found.record);
  const left = tankLeft(item, found.record);
  const key = transferKey(item, userId);
  const previous = pending.get(key);
  // A later quantity update is a handoff only if the stack grew by the amount removed.
  // Snapshot matching stacks once on a lit item leaving, never on ordinary inventory updates.
  const quantities = new Map();
  for (const token of canvas.scene?.tokens ?? []) {
    for (const candidate of token.actor?.items ?? []) {
      if (candidate.name === item.name && transferKey(candidate, userId) === key) {
        quantities.set(candidate.uuid ?? candidate, candidate.system?.quantity ?? 0);
      }
    }
  }
  const entry = {
    quantities, transfer, left, carried: carriedOn(item), sourceActorUuid: item.actor.uuid, at: Date.now(), count: item.system?.quantity ?? 1,
    ambiguous: !!previous && Date.now() - previous.at <= WINDOW_MS,
  };
  pending.set(key, entry);
  const timer = setTimeout(() => {
    if (pending.get(key) === entry) pending.delete(key);
  }, WINDOW_MS);
  timer.unref?.();
  await transfer;
}

async function onArrive(item, userId, merged = false) {
  if (!isActiveGM() || !item?.actor) return;
  const key = transferKey(item, userId);
  const entry = pending.get(key);
  if (!entry || entry.ambiguous || Date.now() - entry.at > WINDOW_MS) return;
  if (item.actor.uuid === entry.sourceActorUuid) return;
  const quantity = item.system?.quantity ?? 1;
  const before = merged ? entry.quantities.get(item.uuid ?? item) : 0;
  if (before === undefined || quantity - before !== entry.count) return;
  // A creation batch can contain multiple identical candidates. Never choose by hook order.
  if (entry.candidate) {
    if (entry.candidate !== item) entry.ambiguous = true;
    return;
  }
  entry.candidate = item;
  await Promise.resolve();
  if (pending.get(key) !== entry) return;
  pending.delete(key);
  if (entry.ambiguous) return;
  const anchors = companion.anchorsOf(item.actor);
  const anchor = anchors.length === 1 ? anchors[0] : null;
  const free = anchor && !companion.list(anchor).some((r) => r.id === HUD_ID);

  const record = await entry.transfer;
  // Before the light: a lantern with oil in it needs none from its new bearer.
  const fill = (lit) => {
    if (entry.left !== null) return setTank(item, entry.left, lit);
    if (record && itemIdOf(record) && !litBy(item.actor, item.id)) {
      return retainBurn(item, record, entry.carried, lit);
    }
  };
  await fill(!!(free && record));
  if (!free || !record) return;
  // Moving the actual item supersedes the original scene's temporary placement.
  const next = { ...record };
  delete next.placement;
  const lit = await companion.receiveItem(anchor, {
    ...next,
    docId: foundry.utils.randomID(),
    fuel: record.fuel ? { ...record.fuel, itemId: item.id } : undefined,
    item: item.id,
  });
  if (!lit) await fill(false);
}

export function registerHooks() {
  Hooks.on("deleteItem", (item, options, userId) => {
    onDeleteItem(item, userId).catch((error) => console.error("pf1-lighting | carry: dousing a moved light failed", error));
  });
  Hooks.on("createItem", (item, options, userId) => {
    onArrive(item, userId).catch((error) => console.error("pf1-lighting | carry: relighting a moved light failed", error));
  });
  // Merging into a stack the receiver already holds is an update, not a create.
  Hooks.on("updateItem", (item, changed, options, userId) => {
    if (!foundry.utils.hasProperty(changed, "system.quantity")) return;
    if (isActiveGM() && item?.actor && item.system?.quantity <= 0) {
      companion.lostItem(item.actor, item.id).catch(error => console.error("pf1-lighting | supply check failed", error));
      return;
    }
    onArrive(item, userId, true).catch((error) => console.error("pf1-lighting | carry: relighting a moved light failed", error));
  });
}
