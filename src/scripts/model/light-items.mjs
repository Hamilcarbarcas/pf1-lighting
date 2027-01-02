/**
 * Light-bearing items, their fuel, and the burn clock. DESIGN.md §12.8, §12.13 step 7.
 *
 * An entry names a preset, optionally a consumable, and how long one unit lasts; everything about
 * the light itself comes from the preset (§10.2.2).
 *
 * The table, keyed by item name, is the default; an item's own descriptor
 * (`flags["pf1-lighting"].emits`, `model/descriptor`) wins.
 *
 * Two fuel clocks, both remembered on the light item under {@link BURN_FLAG}:
 *
 * | Light | Flags | A unit is taken |
 * | --- | --- | --- |
 * | burns another item (lantern) | `left`, seconds in it; `at`, world time `left` was true, while lit | when poured in |
 * | burns itself (torch) | `carried`, seconds into the current unit | when burnt out |
 *
 * A torch cannot be paid for up front: the last one would be gone from the sheet while it burned.
 *
 * Both derive while lit and write only on a fill or on going out, so partial use survives a douse
 * and repeated `updateWorldTime` events cannot double-count.
 */

import { MODULE_ID } from "../constants.mjs";
import { table as presetTable } from "./presets.mjs";
import * as descriptor from "./descriptor.mjs";
import * as socket from "../socket.mjs";
import { isWriter } from "../ui/scene-config.mjs";

export const SETTING_ITEMS = "lightItems";
export const SETTING_CONSUMPTION = "fuelConsumption";

/** Where a part-burnt unit is remembered, on the **light item**. */
export const BURN_FLAG = "burn";

const HOUR = 3600;

/**
 * The table as shipped: PF1's core light sources, at RAW burn times. A torch names itself as fuel;
 * an entry with no `fuel` burns forever.
 *
 * @type {Record<string, {preset: string, fuel?: {item: string, hours: number}, aliases?: string[]}>}
 */
export const BUILT_IN_ITEMS = Object.freeze({
  Torch: { preset: "torch", fuel: { item: "Torch", hours: 1 }, aliases: ["Torches"] },
  Candle: { preset: "candle", fuel: { item: "Candle", hours: 1 }, aliases: ["Candles"] },
  Lamp: { preset: "lampCommon", fuel: { item: "Oil (flask)", hours: 6 }, aliases: ["Lamp, common"] },
  "Lantern, hooded": { preset: "lanternHooded", fuel: { item: "Oil (flask)", hours: 6 } },
  "Lantern, bullseye": { preset: "lanternBullseye", fuel: { item: "Oil (flask)", hours: 6 } },
  Sunrod: { preset: "sunrod", fuel: { item: "Sunrod", hours: 6 } },
  "Everburning torch": { preset: "continualFlame" },
});

/* -------------------------------------------- */
/*  The table                                   */
/* -------------------------------------------- */

export function registerSettings() {
  game.settings.register(MODULE_ID, SETTING_ITEMS, {
    scope: "world",
    config: false,
    type: Object,
    default: {},
  });

  game.settings.register(MODULE_ID, SETTING_CONSUMPTION, {
    name: "PF1LIGHTING.Setting.fuelConsumption.Name",
    hint: "PF1LIGHTING.Setting.fuelConsumption.Hint",
    scope: "world",
    config: true,
    type: String,
    // Off by default: fuel is bookkeeping a table opts into.
    default: "ignore",
    choices: {
      ignore: "PF1LIGHTING.Setting.fuelConsumption.ignore",
      consume: "PF1LIGHTING.Setting.fuelConsumption.consume",
      both: "PF1LIGHTING.Setting.fuelConsumption.both",
      announce: "PF1LIGHTING.Setting.fuelConsumption.announce",
    },
  });
}

/** The table in force. Empty until a world edits it, so an untouched world tracks the built-ins. */
export function table() {
  let stored;
  try {
    stored = game.settings.get(MODULE_ID, SETTING_ITEMS);
  } catch {
    return BUILT_IN_ITEMS;
  }
  if (!stored || typeof stored !== "object" || !Object.keys(stored).length) return BUILT_IN_ITEMS;
  return stored;
}

export const setTable = (next) => game.settings.set(MODULE_ID, SETTING_ITEMS, next ?? {});

/** Name → entry, case-insensitively, aliases included. Rebuilt per lookup; the table is tiny. */
function index() {
  const map = new Map();
  for (const [name, entry] of Object.entries(table())) {
    if (!entry?.preset) continue;
    map.set(name.toLowerCase(), { ...entry, name });
    for (const alias of entry.aliases ?? []) map.set(String(alias).toLowerCase(), { ...entry, name });
  }
  return map;
}

/**
 * What this item lights, if anything. The item's own descriptor (read through `model/descriptor`)
 * wins over the table.
 *
 * @param {Item} item
 * @returns {{preset: string, fuel?: {item: string, hours: number}, name: string,
 *   light?: object, config?: object}|null}
 */
export function resolve(item) {
  if (!item?.name) return null;

  const own = descriptor.read(item);
  if (own?.trigger === descriptor.TRIGGER.LIT) return own;

  const entry = index().get(item.name.toLowerCase());
  if (!entry) return null;
  // A deleted preset lights nothing.
  return presetTable()[entry.preset] ? entry : null;
}

/**
 * Every light source an actor is carrying, with its supply. `quantity > 0` gates the item, not its
 * fuel: a dry lantern is offered, exhausted. `left` is the seconds still in a lantern, which can be lit
 * with no supply. In *ignore* mode supply is infinite.
 *
 * @param {Actor} actor
 * @returns {{item: Item, entry: object, supply: number, left: number, exhausted: boolean}[]}
 */
export function carriedBy(actor) {
  const out = [];
  const ignoring = consumptionMode() === "ignore";
  for (const item of actor?.items ?? []) {
    if ((item.system?.quantity ?? 0) <= 0) continue;
    const entry = resolve(item);
    if (!entry) continue;
    const supply = entry.fuel && !ignoring ? fuelSupply(actor, entry.fuel, item) : Infinity;
    const left = entry.fuel && !ignoring && fillsFrom(item, entry.fuel) ? leftIn(item, entry.fuel) : 0;
    out.push({ item, entry, supply, left, exhausted: supply <= 0 && left <= 0 });
  }
  return out;
}

// A self-consuming light owns just its stack. Only separate fuel (oil) is pooled.
function fuelSupply(actor, fuel, item) {
  if (item && !fillsFrom(item, fuel)) return item.system?.quantity ?? 0;
  if (fuel.itemId && !item) return 0;
  return supplyOf(actor, fuel.item);
}

/** How many units of a named fuel an actor holds. */
function supplyOf(actor, name) {
  const wanted = String(name ?? "").toLowerCase();
  let total = 0;
  for (const item of actor?.items ?? []) {
    if (item.name?.toLowerCase() === wanted) total += item.system?.quantity ?? 0;
  }
  return total;
}

/* -------------------------------------------- */
/*  The burn clock                              */
/* -------------------------------------------- */

const now = () => game.time?.worldTime ?? 0;
const sameName = (a, b) => String(a ?? "").toLowerCase() === String(b ?? "").toLowerCase();
const unitOf = (fuel) => (fuel?.hours ?? 0) * HOUR;

/** Is this light filled from another item, rather than being its own fuel? */
function fillsFrom(item, fuel) {
  if (!item || !fuel?.item || fuel.self) return false;
  return !sameName(item.name, fuel.item) && !sameName(resolve(item)?.name, fuel.item);
}

/**
 * What a lantern holds: `left` seconds, as of `at` while it burns. One doused before fuel was paid
 * for up front has only `carried`, and keeps the rest of that unit.
 */
function tankOf(item, unit) {
  const burn = item?.getFlag?.(MODULE_ID, BURN_FLAG) ?? {};
  const carried = Number(burn.carried) || 0;
  const left = Number.isFinite(burn.left) ? burn.left : carried > 0 ? unit - (carried % unit) : 0;
  return { left, at: Number.isFinite(burn.at) ? burn.at : null };
}

/** `at` null: not burning. */
function writeTank(item, left, at = null, options = {}) {
  const path = `flags.${MODULE_ID}.${BURN_FLAG}`;
  const burn = item.getFlag(MODULE_ID, BURN_FLAG) ?? {};
  const changes = { [`${path}.left`]: Math.max(0, Math.round(left)) };
  if (at !== null) changes[`${path}.at`] = at;
  else if (burn.at !== undefined) changes[`${path}.at`] = _del;
  if (burn.carried !== undefined) changes[`${path}.carried`] = _del;
  return item.update(changes, options);
}

/** Time running backwards un-burns nothing. */
const remaining = ({ left, at }, worldTime) => left - (at === null ? 0 : Math.max(0, worldTime - at));

/** The record burning as this item on one of its bearer's tokens here. */
function burningAs(item) {
  for (const doc of item.actor?.getActiveTokens?.(false, true) ?? []) {
    const record = companionList(doc).find((r) => r.fuel?.itemId === item.id);
    if (record) return record;
  }
  return null;
}

/** Seconds in a lantern. `at` counts only while a light really burns as it: a stale one may remain. */
function leftIn(item, fuel, worldTime = now()) {
  const tank = tankOf(item, unitOf(fuel));
  return Math.max(0, burningAs(item) ? remaining(tank, worldTime) : tank.left);
}

/**
 * How much of its current unit a light item has left, for display. For a stack of torches, the one in
 * use. Null when it burns nothing or fuel is ignored.
 *
 * @param {Item} item
 * @param {number} [worldTime]
 * @returns {{left: number, unit: number, lit: boolean, fills: boolean, fuel: string, notable: boolean}|null}
 *   `fills`: filled from `fuel`, rather than its own. `notable`: worth showing; a fresh torch is not
 */
export function fuelOf(item, worldTime = now()) {
  if (consumptionMode() === "ignore") return null;
  const fuel = resolve(item)?.fuel;
  const unit = unitOf(fuel);
  if (!fuel?.item || !(unit > 0)) return null;

  const record = burningAs(item);
  const fills = fillsFrom(item, fuel);
  const common = { unit, lit: !!record, fills, fuel: fuel.item };
  if (fills) return { ...common, left: leftIn(item, fuel, worldTime), notable: true };

  const burnt = (carriedOn(item) + (record ? Math.max(0, worldTime - (record.litAt ?? worldTime)) : 0)) % unit;
  return { ...common, left: unit - burnt, notable: !!record || burnt > 0 };
}

/** Set what {@link fuelOf} reports as `left`, lit or not. */
export function setFuelLeft(item, seconds, options = {}) {
  const fuel = resolve(item)?.fuel;
  const unit = unitOf(fuel);
  if (!(unit > 0)) return null;
  const record = burningAs(item);
  if (fillsFrom(item, fuel)) {
    return writeTank(item, Math.min(seconds, unit), record ? now() : null, options);
  }
  // An item that is its own fuel always has some left: with none it would be the next one in the stack.
  const left = Math.clamp(Math.round(seconds), 1, unit);
  // While lit, counted back from now, so that exactly the units already taken stay paid for.
  const before = record
    ? (record.fuel.consumed ?? 0) * unit - Math.max(0, now() - (record.litAt ?? now()))
    : 0;
  return item.update({ [`flags.${MODULE_ID}.${BURN_FLAG}.carried`]: before + unit - left }, options);
}

/**
 * What a lantern has to take to be burning at `worldTime`. Pure. Empty to the second counts as empty,
 * so lighting a dry one owes its first unit.
 *
 * @param {{left: number, at: number|null}} tank
 * @param {number} unit - Seconds in one unit
 * @param {number} held - Units the bearer has
 * @param {number} worldTime
 * @returns {{owed: number, affordable: number, rest: number, dry: boolean}} `rest` is the seconds
 *   left before filling, negative when it should have been filled already
 */
export function fillOf(tank, unit, held, worldTime) {
  const rest = remaining(tank, worldTime);
  const owed = rest > 0 ? 0 : Math.floor(-rest / unit) + 1;
  const affordable = Math.min(owed, held);
  return { owed, affordable, rest, dry: owed > affordable };
}

/** Seconds already burnt into the current unit, remembered on the light item. */
export const carriedOn = (item) => Number(item?.getFlag?.(MODULE_ID, `${BURN_FLAG}.carried`)) || 0;

/**
 * Work out what a light that is its own fuel owes. Pure, so the moment it went out is arithmetic.
 *
 * @param {object} record - The effect record, carrying `litAt` and `fuel`
 * @param {Item|null} item - The **light** item, which remembers the part-burnt remainder
 * @param {Actor} actor
 * @param {number} worldTime
 * @returns {{owed: number, affordable: number, total: number, dry: boolean, wentOutAt: number|null}}
 */
export function owedBy(record, item, actor, worldTime) {
  const unit = (record.fuel?.hours ?? 0) * HOUR;
  if (!(unit > 0)) return { owed: 0, affordable: 0, total: 0, dry: false, wentOutAt: null };

  // Clamped at zero: rewinding the clock un-burns nothing.
  const elapsed = Math.max(0, worldTime - (record.litAt ?? worldTime));
  const total = carriedOn(item) + elapsed;
  const due = Math.floor(total / unit);
  const owed = Math.max(0, due - (record.fuel?.consumed ?? 0));

  const held = fuelSupply(actor, record.fuel, item);
  const affordable = Math.min(owed, held);
  // Dry when there was not enough, or when paying takes the last of it: the only torch goes out
  // when it is spent, not an hour later.
  const dry = owed > affordable || held - affordable <= 0;

  // When the last affordable unit ran out; the first unit was already part-burnt by `carried`.
  const wentOutAt = dry
    ? (record.litAt ?? worldTime) + ((record.fuel?.consumed ?? 0) + held) * unit - carriedOn(item)
    : null;

  return { owed, affordable, total, dry, wentOutAt };
}

/**
 * Charge every lit effect for the time that has passed. **Active GM only.**
 *
 * @param {number} worldTime - From the hook, never `game.time.worldTime`; see `companion.sweep`
 */
export async function burn(worldTime = game.time?.worldTime ?? 0) {
  const report = { charged: 0, extinguished: 0 };
  if (!isWriter()) return report;

  for (const scene of game.scenes ?? []) {
    for (const doc of scene.tokens ?? []) {
      if (!doc.actor) continue;
      for (const record of companionList(doc)) {
        if (!record.fuel?.item || !(record.fuel.hours > 0)) continue;
        const result = await socket.request("bill", {
          anchorUuid: doc.uuid, id: record.id, docId: record.docId, worldTime,
        });
        if (!result) continue;
        report.charged += result.charged;
        report.extinguished += Number(result.dry);
      }
    }
  }
  return report;
}

/**
 * Fill a lantern that needs it. `at` restarts at each fill, so nothing is billed twice.
 *
 * @param {boolean} [fresh] - Being lit now: any `at` is left over from a light that is gone
 */
async function chargeTank(actor, item, record, worldTime, fresh = false) {
  const unit = unitOf(record.fuel);
  const mode = consumptionMode();
  const tank = tankOf(item, unit);
  if (mode === "ignore") {
    // Stop the clock, so switching fuel on later does not bill for the time it was off.
    if (tank.at !== null) await writeTank(item, tank.left);
    return null;
  }
  if (fresh) tank.at = null;

  const { owed, affordable, rest, dry } = fillOf(tank, unit, supplyOf(actor, record.fuel.item), worldTime);
  if (!owed) {
    if (tank.at === null) await writeTank(item, tank.left, worldTime);
    return null;
  }

  // *Announce only* takes nothing, so nothing runs out.
  const free = mode === "announce";
  const units = free ? owed : affordable;
  const out = dry && !free;
  if (!free) await spend(actor, record.fuel.item, units);
  announce(actor, record, { affordable: units, dry }, mode);
  await (out ? writeTank(item, 0) : writeTank(item, rest + units * unit, worldTime));
  return { charged: units, dry: out, consumed: (record.fuel.consumed ?? 0) + units };
}

/**
 * Start a light's fuel as it is lit, inside the writer queue.
 *
 * @returns {Promise<object>} The record to store
 * @throws {Error} A lantern with nothing in it and nothing to fill it from
 */
export async function startFuel(actor, record, { fresh = true } = {}) {
  const item = actor?.items?.get(record.fuel?.itemId);
  if (!(unitOf(record.fuel) > 0) || !item) return record;
  // Remember a torch is its own fuel even if it is renamed mid-burn.
  if (!fillsFrom(item, record.fuel)) return { ...record, fuel: { ...record.fuel, self: true } };
  const bill = await chargeTank(actor, item, record, now(), fresh);
  return bill ? { ...record, fuel: { ...record.fuel, consumed: bill.consumed } } : record;
}

/** Could this be lit now? Asked before anything is written. `old` is the light it replaces. */
export function canStart(actor, record, old = null) {
  const item = actor?.items?.get(record.fuel?.itemId);
  const unit = unitOf(record.fuel);
  if (!(unit > 0) || !fillsFrom(item, record.fuel) || !["both", "consume"].includes(consumptionMode())) return true;
  const tank = tankOf(item, unit);
  if (old?.fuel?.itemId !== item.id) tank.at = null;
  // Clamped as `bankFuel` clamps it: a relight owes one unit at most.
  const left = Math.max(0, remaining(tank, now()));
  return !fillOf({ left, at: null }, unit, supplyOf(actor, record.fuel.item), now()).dry;
}

/**
 * Remember on the item how far a light that is going out had burnt. Called by whatever removes the
 * record (`model/companion`), so every way of putting a light out keeps its fuel.
 */
export async function bankFuel(actor, record, worldTime = now()) {
  const item = actor?.items?.get(record?.fuel?.itemId);
  const unit = unitOf(record?.fuel);
  if (!item || !(unit > 0)) return;

  if (fillsFrom(item, record.fuel)) {
    const tank = tankOf(item, unit);
    if (tank.at === null) return;
    await writeTank(item, consumptionMode() === "ignore" ? tank.left : remaining(tank, worldTime));
    return;
  }
  const total = carriedOn(item) + Math.max(0, worldTime - (record.litAt ?? worldTime));
  await item.setFlag(MODULE_ID, `${BURN_FLAG}.carried`, total % unit);
}

/** Match a transferred torch's prior burn time, banking this burn as well if it arrived unlit. */
export async function retainBurn(item, record, carried, lit) {
  const unit = unitOf(record.fuel);
  if (!(unit > 0) || fillsFrom(item, record.fuel)) return;
  const value = lit ? carried : (carried + Math.max(0, now() - record.litAt)) % unit;
  if (value !== carriedOn(item)) await item.setFlag(MODULE_ID, `${BURN_FLAG}.carried`, value);
}

/** Seconds in the lantern a light burns as, for one leaving its bearer; null when there is nothing to carry. */
export function tankLeft(item, record) {
  if (consumptionMode() === "ignore" || !(unitOf(record?.fuel) > 0) || !fillsFrom(item, record.fuel)) return null;
  return Math.max(0, remaining(tankOf(item, unitOf(record.fuel)), now()));
}

/** Put that much into the lantern that arrived, burning or not. */
export const setTank = (item, left, lit) => writeTank(item, left, lit ? now() : null);

/** Called inside the same writer queue as cover and removal, using the current record. */
export async function chargeFuel(actor, record, worldTime) {
  if (!actor || !record.fuel?.item) return null;
  const item = actor.items.get(record.fuel.itemId);
  if (record.fuel.itemId && !item) return { charged: 0, dry: true };
  if (fillsFrom(item, record.fuel)) return chargeTank(actor, item, record, worldTime);
  const result = owedBy(record, item, actor, worldTime);
  if (!result.owed) return null;
  const mode = consumptionMode();
  const consumed = record.fuel.consumed ?? 0;
  if (mode === "ignore") return { charged: 0, dry: false, consumed: consumed + result.owed };

  if (mode !== "announce" && result.affordable) {
    if (item) await item.update({ "system.quantity": item.system.quantity - result.affordable });
    else await spend(actor, record.fuel.item, result.affordable);
  }
  announce(actor, record, result, mode);
  const dry = result.dry && mode !== "announce";
  if (dry) await item?.unsetFlag?.(MODULE_ID, BURN_FLAG);
  return { charged: result.affordable, dry, consumed: consumed + result.affordable };
}

/** Read through `model/companion.mjs` without importing it. */
let companionList = () => [];

/** Injected in `module.mjs`, the seam `suppression.setVisionModel` established. */
export function setRecordReader(fn) {
  companionList = fn;
}

/** Recheck fuel before restoring a dormant light, even if billing is still pending. */
export function exhausted(record, actor) {
  if (!record.fuel?.item || !actor || !["both", "consume"].includes(consumptionMode())) return false;
  const item = actor.items.get(record.fuel.itemId);
  const unit = unitOf(record.fuel);
  if (unit > 0 && fillsFrom(item, record.fuel)) {
    return fillOf(tankOf(item, unit), unit, supplyOf(actor, record.fuel.item), now()).dry;
  }
  return owedBy(record, item, actor, now()).dry;
}

const consumptionMode = () => {
  try {
    return game.settings.get(MODULE_ID, SETTING_CONSUMPTION);
  } catch {
    return "ignore";
  }
};

/** Take `count` units of a named item off an actor, leaving empty stacks at zero. */
async function spend(actor, name, count) {
  let left = count;
  const wanted = String(name ?? "").toLowerCase();
  for (const item of actor.items) {
    if (left <= 0) break;
    if (item.name?.toLowerCase() !== wanted) continue;
    const have = item.system?.quantity ?? 0;
    const take = Math.min(have, left);
    left -= take;
    // Zeroed, never deleted.
    await item.update({ "system.quantity": have - take });
  }
}

/** Tell the actor's owners what it cost: one message for the whole advance. */
function announce(actor, record, result, mode) {
  // Mode first: in *announce only* nothing went out.
  const key = mode === "announce" ? "Fuel.Would" : result.dry ? "Fuel.RanDry" : "Fuel.Spent";
  const content = game.i18n.format(`PF1LIGHTING.${key}`, {
    actor: actor.name,
    light: record.label,
    count: result.affordable,
    fuel: record.fuel.item,
  });
  ChatMessage.create({
    content,
    speaker: ChatMessage.getSpeaker({ actor }),
    whisper: game.users.filter((u) => u.isGM || actor.testUserPermission(u, "OWNER")).map((u) => u.id),
  });
}

/** Put a lit source out. The GM's side keeps what is left of its fuel ({@link bankFuel}). */
export const douse = (anchorDoc, record) =>
  socket.request("clear", { anchorUuid: anchorDoc.uuid, id: record.id, docId: record.docId });

/* -------------------------------------------- */

/** Is this embedded effect nothing but a token light? */
function isTokenLightOnly(effect) {
  const changes = effect?.system?.changes ?? [];
  return changes.length > 0 && changes.every((c) => String(c?.key ?? "").startsWith("token.light."));
}

/**
 * Drop PF1's own light effect from a light source this module manages, as it reaches an actor
 * (decision LT-2). PF1 v12's torches carry an Active Effect on `token.light.*` that would burn
 * beside this module's light. Only an effect whose changes are all `token.light.*` goes; unmanaged
 * items keep theirs (LT-3). Runs in `preCreateItem`, before the write.
 */
function stripSystemLight(item) {
  if (item.parent?.documentName !== "Actor" || !resolve(item)) return;
  const effects = item._source.effects ?? [];
  const kept = effects.filter((effect) => !isTokenLightOnly(effect));
  if (kept.length !== effects.length) item.updateSource({ effects: kept });
}

export function registerHooks() {
  // The hook's own `worldTime`: the global can still hold the previous value.
  Hooks.on("updateWorldTime", (worldTime) => {
    burn(worldTime).catch((error) => console.error(`${MODULE_ID} | fuel sweep failed`, error));
  });

  // The light goes with its token; a linked actor keeps the item. An unlinked one goes too.
  Hooks.on("deleteToken", (doc) => {
    if (!isWriter() || !doc.actorLink) return;
    for (const record of companionList(doc)) {
      bankFuel(doc.actor, record).catch((error) => console.error(`${MODULE_ID} | saving a light's fuel failed`, error));
    }
  });

  Hooks.on("preCreateItem", (item) => {
    try {
      stripSystemLight(item);
    } catch (error) {
      console.error(`${MODULE_ID} | light effect cleanup failed`, error);
    }
  });
}
