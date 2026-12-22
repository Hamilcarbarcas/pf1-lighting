/**
 * Light-bearing items, their fuel, and the burn clock. DESIGN.md §12.8, §12.13 step 7.
 *
 * An entry names a preset, optionally a consumable, and how long one unit lasts; everything about
 * the light itself comes from the preset (§10.2.2).
 *
 * The table, keyed by item name, is the default; an item's own descriptor
 * (`flags["pf1-lighting"].emits`, `model/descriptor`) wins.
 *
 * The fuel clock derives within a burn and persists only between burns:
 *
 * | Where | What | Lives |
 * | --- | --- | --- |
 * | the effect record | `litAt`, `fuel.consumed` | this burn |
 * | the light item's flags | `burn.carried`, seconds into the current unit | across burns |
 *
 * While lit, `total = carried + (worldTime - litAt)` and `due = floor(total / unitSeconds)`. The
 * remainder is written back only on extinguish, so partial use survives a douse and repeated
 * `updateWorldTime` events cannot double-count.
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
 * fuel: a dry lantern is offered, exhausted. In *ignore* mode supply is infinite.
 *
 * @param {Actor} actor
 * @returns {{item: Item, entry: object, supply: number, exhausted: boolean}[]}
 */
export function carriedBy(actor) {
  const out = [];
  const ignoring = consumptionMode() === "ignore";
  for (const item of actor?.items ?? []) {
    if ((item.system?.quantity ?? 0) <= 0) continue;
    const entry = resolve(item);
    if (!entry) continue;
    const supply = entry.fuel && !ignoring ? supplyOf(actor, entry.fuel.item) : Infinity;
    out.push({ item, entry, supply, exhausted: supply <= 0 });
  }
  return out;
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

/** Seconds already burnt into the current unit, remembered on the light item. */
const carriedOn = (item) => Number(item?.getFlag?.(MODULE_ID, `${BURN_FLAG}.carried`)) || 0;

/**
 * Work out what one lit effect owes. Pure, so the moment a light went out is arithmetic.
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

  const held = supplyOf(actor, record.fuel.item);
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

  const mode = consumptionMode();

  for (const scene of game.scenes ?? []) {
    for (const doc of scene.tokens ?? []) {
      const actor = doc.actor;
      if (!actor) continue;

      for (const record of companionList(doc)) {
        if (!record.fuel?.item || !(record.fuel.hours > 0)) continue;
        // The light item, which holds `carried`; by id, so a rename cannot lose it.
        const item = actor.items.get(record.fuel.itemId);
        const result = owedBy(record, item, actor, worldTime);
        if (!result.owed) continue;

        // `consumed` still advances, so turning consumption on later bills from that moment.
        if (mode === "ignore") {
          await socket.request("apply", {
            anchorUuid: doc.uuid,
            record: { ...record, fuel: { ...record.fuel, consumed: (record.fuel.consumed ?? 0) + result.owed } },
          });
          continue;
        }

        if (mode !== "announce") await spend(actor, record.fuel.item, result.affordable);
        announce(actor, record, result, mode);
        report.charged += result.affordable;

        // *Announce only* takes nothing, so nothing runs out.
        if (result.dry && mode !== "announce") {
          // Out of fuel: the effect ends and `carried` resets.
          await item?.unsetFlag?.(MODULE_ID, BURN_FLAG);
          await socket.request("clear", { anchorUuid: doc.uuid, id: record.id });
          report.extinguished++;
        } else {
          // Advances in every mode, so nothing is announced twice.
          await socket.request("apply", {
            anchorUuid: doc.uuid,
            record: { ...record, fuel: { ...record.fuel, consumed: (record.fuel.consumed ?? 0) + result.affordable } },
          });
        }
      }
    }
  }
  return report;
}

/** Read through `model/companion.mjs` without importing it. */
let companionList = () => [];

/** Injected in `module.mjs`, the seam `suppression.setVisionModel` established. */
export function setRecordReader(fn) {
  companionList = fn;
}

const consumptionMode = () => {
  try {
    return game.settings.get(MODULE_ID, SETTING_CONSUMPTION);
  } catch {
    return "ignore";
  }
};

/** Take `count` units of a named item off an actor, deleting a stack that reaches zero. */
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

/**
 * Put a lit source out, remembering how far into the current unit it got. The only writer of
 * `carried`; a light that runs dry resets it in {@link burn} instead.
 *
 * @param {foundry.abstract.Document} anchorDoc
 * @param {object} record
 */
export async function douse(anchorDoc, record, worldTime = game.time?.worldTime ?? 0) {
  const actor = anchorDoc?.actor;
  const item = actor?.items?.get(record?.fuel?.itemId);
  const unit = (record?.fuel?.hours ?? 0) * HOUR;

  if (item && unit > 0) {
    const elapsed = Math.max(0, worldTime - (record.litAt ?? worldTime));
    const total = carriedOn(item) + elapsed;
    await item.setFlag(MODULE_ID, `${BURN_FLAG}.carried`, total - Math.floor(total / unit) * unit);
  }
  return socket.request("clear", { anchorUuid: anchorDoc.uuid, id: record.id });
}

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

  Hooks.on("preCreateItem", (item) => {
    try {
      stripSystemLight(item);
    } catch (error) {
      console.error(`${MODULE_ID} | light effect cleanup failed`, error);
    }
  });
}
