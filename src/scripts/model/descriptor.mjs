/**
 * The per-item light descriptor. DESIGN.md §12.7, §12.13 step 8.
 *
 * One flag shape on an item, whatever its type, so every declarative trigger reads the same record:
 *
 * ```js
 * flags["pf1-lighting"].emits = {
 *   enabled: true,
 *   trigger: "active",              // derived from the item's type; see triggerFor
 *   preset: "torch",                // or "custom", which reads `custom` instead of the table
 *   light: {}, config: {},          // overrides on top of a table preset; script-only
 *   custom: { negative, light, config },   // preset-shaped; edited from the sheet, §12.7.1
 *   fuel: { item: "Oil (flask)", hours: 6 },   // "lit" only; omit for indefinite
 * }
 * ```
 *
 * Pure: reads a flag and says what it means, shared by `model/light-items.resolve` (*lit*) and
 * `model/buff-driver` (*active*). Every read goes through {@link read}, which drops a fuel entry
 * that names nothing or lasts no time (a blank sheet row) and a preset the world no longer holds.
 */

import { MODULE_ID } from "../constants.mjs";
import { CUSTOM, table as presetTable } from "./presets.mjs";

/** Where a descriptor lives, under this module's flag scope. */
export const EMITS_FLAG = "emits";

/** The item's own light, under the descriptor. Kept while a table preset is selected. §12.7.1 */
export const CUSTOM_KEY = "custom";

/**
 * What makes the light appear. The descriptor says what an object is, not what a use does: an
 * on-use trigger was withdrawn (DESIGN.md §12.13 step 10).
 */
export const TRIGGER = Object.freeze({ ACTIVE: "active", LIT: "lit" });

/**
 * The trigger an item's type implies: one answer per type. Still stored, so a later trigger needs no
 * migration.
 *
 * @param {Item} item
 * @returns {string|null} A {@link TRIGGER} value, or null for a type with no descriptor
 */
export function triggerFor(item) {
  if (!item) return null;
  if (item.type === "buff") return TRIGGER.ACTIVE;
  if (item.isPhysical) return TRIGGER.LIT;
  return null;
}

/** Does this item type have a descriptor at all? Gates the sheet section. */
export const supports = (item) => triggerFor(item) !== null;

/** The raw flag, whatever state it is in. For the sheet, which has to render a half-filled one. */
export const raw = (item) => item?.getFlag?.(MODULE_ID, EMITS_FLAG) ?? null;

/** A fuel entry, or nothing (burns indefinitely). Needs both an item and a positive duration. */
function normaliseFuel(fuel) {
  const item = String(fuel?.item ?? "").trim();
  const hours = Number(fuel?.hours);
  if (!item || !(hours > 0)) return null;
  return { item, hours };
}

/** The stored custom light in preset shape, or null if none has been saved. */
export function customOf(item) {
  const custom = raw(item)?.[CUSTOM_KEY];
  return custom?.light ? custom : null;
}

/**
 * What this item's descriptor says, normalised, or null if it says nothing usable.
 *
 * @param {Item} item
 * @returns {{trigger: string, preset: string, name: string, light: object, config: object,
 *   fuel?: {item: string, hours: number}}|null}
 */
export function read(item) {
  const stored = raw(item);
  if (!stored?.enabled || !stored.preset) return null;
  const custom = stored.preset === CUSTOM ? customOf(item) : null;
  // Custom with nothing saved, or a deleted preset: lights nothing.
  if (stored.preset === CUSTOM ? !custom : !presetTable()[stored.preset]) return null;

  // Derived, never the stored value, which can only be stale.
  const trigger = triggerFor(item);
  if (!trigger) return null;

  const fuel = trigger === TRIGGER.LIT ? normaliseFuel(stored.fuel) : null;

  // A complete light, not overrides. `negative` rides in `light`: `companion.toRecord` reads it
  // from the preset, and `custom` resolves to none.
  const light = custom
    ? { ...custom.light, negative: custom.negative === true }
    : stored.light ?? {};
  const config = custom ? custom.config ?? {} : stored.config ?? {};

  return {
    trigger,
    preset: stored.preset,
    name: item.name,
    light,
    config,
    ...(fuel ? { fuel } : {}),
  };
}
