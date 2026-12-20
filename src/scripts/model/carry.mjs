/**
 * A lit light item keeps burning when it changes hands. DESIGN.md §12.8.1.
 *
 * When the item a token's HUD light burns as leaves its actor entirely (dropped, looted, given
 * away), the light comes off that token. If an item of the same name then arrives on another actor
 * within {@link WINDOW_MS}, the light goes back on there, keeping `litAt` and `fuel.consumed`, so
 * the burn clock carries on as if nothing happened. Item Piles is the usual mover, but nothing here
 * depends on it: a drop onto the map arrives as a new pile token whose items are created a moment
 * later, which is why this keys on the item's arrival rather than on Item Piles' own hooks.
 *
 * A partial move (one torch of five) leaves the light where it was.
 *
 * Runs on the active GM only; the writes go through the companion's GM primitives anyway.
 */

import * as companion from "./companion.mjs";
import * as socket from "../socket.mjs";
import { HUD_ID } from "../ui/token-hud.mjs";

/** How long a doused light waits for its item to turn up elsewhere. */
const WINDOW_MS = 5000;

/** name → { record, sourceActorUuid, at } */
const pending = new Map();

const isActiveGM = () => !!game.users?.activeGM?.isSelf;

/** The item a record burns as: the HUD's own link, or the fuel clock's. */
export const itemIdOf = (record) => record?.item ?? record?.fuel?.itemId ?? null;

/** The HUD light on any of the actor's tokens that burns as this item, with its anchor. */
function litBy(actor, itemId) {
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

async function onDeleteItem(item) {
  if (!isActiveGM() || !item?.actor) return;
  const found = litBy(item.actor, item.id);
  if (!found) return;
  pending.set(item.name, { record: found.record, sourceActorUuid: item.actor.uuid, at: Date.now() });
  await socket.request("clear", { anchorUuid: found.anchor.uuid, id: found.record.id });
}

async function onArrive(item) {
  if (!isActiveGM() || !item?.actor) return;
  const entry = pending.get(item.name);
  if (!entry) return;
  if (Date.now() - entry.at > WINDOW_MS) {
    pending.delete(item.name);
    return;
  }
  if (item.actor.uuid === entry.sourceActorUuid) return;

  // A token to hang it on, and none already carrying a HUD light.
  const anchor = companion.anchorsOf(item.actor)[0];
  if (!anchor || companion.list(anchor).some((r) => r.id === HUD_ID)) return;
  pending.delete(item.name);

  const { record } = entry;
  await companion.apply(anchor, {
    id: HUD_ID,
    preset: record.preset ?? undefined,
    label: record.label,
    light: record.light,
    config: record.config,
    litAt: record.litAt,
    expires: record.expires,
    fuel: record.fuel ? { ...record.fuel, itemId: item.id } : undefined,
    item: item.id,
  });
}

export function registerHooks() {
  Hooks.on("deleteItem", (item) => {
    onDeleteItem(item).catch((error) => console.error("pf1-lighting | carry: dousing a moved light failed", error));
  });
  Hooks.on("createItem", (item) => {
    onArrive(item).catch((error) => console.error("pf1-lighting | carry: relighting a moved light failed", error));
  });
  // Merging into a stack the receiver already holds is an update, not a create.
  Hooks.on("updateItem", (item, changed) => {
    if (!foundry.utils.hasProperty(changed, "system.quantity")) return;
    onArrive(item).catch((error) => console.error("pf1-lighting | carry: relighting a moved light failed", error));
  });
}
