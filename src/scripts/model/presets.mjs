/**
 * Named light and darkness configurations. DESIGN.md §10.2.
 *
 * Model, not UI: the table is PF1's vocabulary (a GM places a deeper darkness, not four flags).
 *
 * The sync is one way and the preset name is stored. Selecting a preset pre-fills the fields;
 * changing any governed field flips the record to `custom`, and it never flips back. So there is an
 * {@link applyPreset} and no matcher: the name records where the numbers came from, not what they
 * resemble. Nothing in the model reads `preset`.
 *
 * {@link BUILT_IN} ships; {@link table} is what the sheet reads, a world setting edited through
 * `ui/preset-editor.mjs`. The setting is empty until the editor saves (so an untouched world tracks
 * the built-ins), then holds the whole table, not a diff: once a world edits, it owns every entry.
 * Editing or deleting a preset does not reach lights already placed from it.
 */

import { MODULE_ID } from "../constants.mjs";
import { t } from "../i18n.mjs";
import { TIER, activationRange } from "./tiers.mjs";

/** The stored value meaning "these numbers came from nowhere in particular". */
export const CUSTOM = "custom";

/**
 * Which config keys a preset governs, and so which ones flip the select to Custom. Radii are written
 * but not governed: a wider torch is still a torch.
 */
export const GOVERNED = Object.freeze([
  "kind",
  "level",
  "cancelsDarkness",
  "emitTier",
  "steps",
  "cap",
  "transform",
  "floor",
]);

/**
 * @typedef {object} Preset
 * @property {string} label      - What the select shows
 * @property {boolean} negative  - Is this a darkness? Decides which branch of the sheet applies
 * @property {object} config     - Flag values to write under `flags.pf1-lighting.config`
 * @property {object} [light]    - Native `LightData` values to write alongside, in **feet**
 * @property {object} [placement] - `AmbientLightDocument` root fields (`rotation`, `walls`,
 *   `vision`). Written only for an ambient light; a token's light has no home for them.
 */

/* -------------------------------------------- */
/*  Appearance (§12.13 step 5)                  */
/* -------------------------------------------- */

/**
 * Every preset states every appearance field, or none may state any: `applyPreset` writes nothing
 * for an omitted field, so it would persist across a change of preset. Hence {@link NEUTRAL};
 * `color: null` means untinted. The angle is explicit so switching away from a
 * bullseye lantern also restores a circular light.
 */
export const APPEARANCE = Object.freeze(["color", "alpha", "attenuation", "animation", "angle"]);

/** No animation, spelled out, so a previous preset's flicker does not persist. */
const STILL = Object.freeze({ type: null, speed: 5, intensity: 5, reverse: false });

/** A flame. `torch` is Foundry's *Flickering Light*; `flame` is its *Torch* (`client/config.mjs:753`). */
const flicker = (speed, intensity) => Object.freeze({ type: "torch", speed, intensity, reverse: false });

/** What a preset with no opinion about its appearance writes. */
const NEUTRAL = Object.freeze({ color: null, alpha: 0.5, attenuation: 0.5, animation: STILL });

/**
 * The table as shipped. Keys are stored verbatim in `config.preset`. Read through {@link table},
 * never directly.
 *
 * @type {Record<string, Preset>}
 */
export const BUILT_IN = Object.freeze({
  candle: {
    label: "Candle",
    negative: false,
    config: {
      kind: "mundane",
      level: 0,
      cancelsDarkness: false,
      // `emitTier` never applies: the inner radius is zero, so a candle only raises.
      emitTier: TIER.NORMAL,
      steps: 1,
      cap: TIER.NORMAL,
    },
    // No inner zone: a candle is its one-step band.
    light: { angle: 360, bright: 0, dim: 5, color: "#ff9329", alpha: 0.22, attenuation: 0.65, animation: flicker(2, 2) },
  },

  torch: {
    label: "Torch",
    negative: false,
    config: {
      kind: "mundane",
      level: 0,
      cancelsDarkness: false,
      emitTier: TIER.NORMAL,
      steps: 1,
      cap: TIER.NORMAL,
    },
    light: { angle: 360, bright: 20, dim: 40, color: "#ff9329", alpha: 0.32, attenuation: 0.5, animation: flicker(3, 3) },
  },

  lampCommon: {
    label: "Lamp, common",
    negative: false,
    config: {
      kind: "mundane",
      level: 0,
      cancelsDarkness: false,
      emitTier: TIER.NORMAL,
      steps: 1,
      cap: TIER.NORMAL,
    },
    light: { angle: 360, bright: 15, dim: 30, color: "#ffb066", alpha: 0.3, attenuation: 0.5, animation: flicker(1, 1) },
  },

  lanternBullseye: {
    label: "Lantern, bullseye",
    negative: false,
    config: {
      kind: "mundane",
      level: 0,
      cancelsDarkness: false,
      emitTier: TIER.NORMAL,
      steps: 1,
      cap: TIER.NORMAL,
    },
    light: { angle: 90, bright: 60, dim: 120, color: "#ffd6a0", alpha: 0.3, attenuation: 0.4, animation: STILL },
  },

  lanternHooded: {
    label: "Lantern, hooded",
    negative: false,
    config: {
      kind: "mundane",
      level: 0,
      cancelsDarkness: false,
      emitTier: TIER.NORMAL,
      steps: 1,
      cap: TIER.NORMAL,
    },
    light: { angle: 360, bright: 30, dim: 60, color: "#ffb066", alpha: 0.3, attenuation: 0.5, animation: STILL },
  },

  sunrod: {
    label: "Sunrod",
    negative: false,
    config: {
      kind: "mundane",
      level: 0,
      cancelsDarkness: false,
      emitTier: TIER.NORMAL,
      steps: 1,
      cap: TIER.NORMAL,
    },
    light: { angle: 360, bright: 30, dim: 60, color: "#cfe4ff", alpha: 0.35, attenuation: 0.5, animation: STILL },
  },

  continualFlame: {
    label: "Continual flame",
    negative: false,
    config: {
      // Level 2: `level` is what the §4.1 contest weighs against a darkness.
      kind: "magical",
      level: 2,
      cancelsDarkness: false,
      emitTier: TIER.NORMAL,
      steps: 1,
      cap: TIER.NORMAL,
    },
    light: { angle: 360, bright: 20, dim: 40, color: "#b8d8ff", alpha: 0.35, attenuation: 0.5, animation: flicker(2, 2) },
  },

  light: {
    label: "Light",
    negative: false,
    config: {
      kind: "magical",
      level: 0,
      cancelsDarkness: false,
      emitTier: TIER.NORMAL,
      steps: 1,
      cap: TIER.NORMAL,
    },
    light: { angle: 360, bright: 20, dim: 40, ...NEUTRAL },
  },

  daylight: {
    label: "Daylight",
    negative: false,
    config: {
      kind: "magical",
      level: 3,
      // Special overlap rule after other magical lights have tried to penetrate.
      cancelsDarkness: true,
      emitTier: TIER.BRIGHT,
      steps: 1,
      cap: TIER.BRIGHT,
    },
    light: { angle: 360, bright: 60, dim: 120, color: "#fff4e0", alpha: 0.4, attenuation: 0.5, animation: STILL },
  },

  darkness: {
    label: "Darkness",
    negative: true,
    config: {
      kind: "magical",
      level: 2,
      transform: { op: "reduce", steps: 1 },
      floor: TIER.DARK,
    },
    light: { angle: 360, bright: 0, dim: 20, ...NEUTRAL },
  },

  deeperDarkness: {
    label: "Deeper darkness",
    negative: true,
    config: {
      kind: "magical",
      level: 3,
      transform: { op: "reduce", steps: 2 },
      floor: TIER.SUPERNATURAL_DARK,
    },
    light: { angle: 360, bright: 0, dim: 60, ...NEUTRAL },
  },
});

/* -------------------------------------------- */
/*  The table as a setting                      */
/* -------------------------------------------- */

export const SETTING_TABLE = "presetTable";

/** The hook fired when the stored table changes, so open sheets can rebuild their selects. */
export const TABLE_CHANGED_HOOK = `${MODULE_ID}.presetsChanged`;

export function registerSettings() {
  game.settings.register(MODULE_ID, SETTING_TABLE, {
    // Edited through the editor (§10.6), not the settings list.
    scope: "world",
    config: false,
    type: Object,
    default: {},
    onChange: () => Hooks.callAll(TABLE_CHANGED_HOOK, table()),
  });
}

/**
 * The table in force. Validated on the way out, so a malformed entry costs a missing row rather
 * than a sheet that fails to render. An entry needs a label and a `config` object. Not cached:
 * read rarely.
 *
 * @returns {Record<string, Preset>}
 */
export function table() {
  let stored;
  try {
    stored = game.settings.get(MODULE_ID, SETTING_TABLE);
  } catch {
    return BUILT_IN;
  }
  if (!stored || typeof stored !== "object" || !Object.keys(stored).length) return BUILT_IN;

  const out = {};
  for (const [key, preset] of Object.entries(stored)) {
    if (!preset || typeof preset !== "object") continue;
    if (typeof preset.label !== "string" || !preset.label) continue;
    if (!preset.config || typeof preset.config !== "object") continue;
    out[key] = {
      label: preset.label,
      negative: preset.negative === true,
      config: preset.config,
      light: preset.light && typeof preset.light === "object" ? preset.light : undefined,
      placement:
        preset.placement && typeof preset.placement === "object" ? preset.placement : undefined,
    };
  }
  return Object.keys(out).length ? out : BUILT_IN;
}

/**
 * Replace the stored table.
 *
 * @param {Record<string, Preset>|null} next - `null` restores the built-ins
 */
export async function setTable(next) {
  return game.settings.set(MODULE_ID, SETTING_TABLE, next ?? {});
}

/** Put this world back on the module's built-in table. */
export const resetTable = () => setTable(null);

/**
 * A key that is not taken, derived from a label. Once, at creation: the key is identity, so a rename
 * never orphans documents.
 *
 * @param {string} label
 * @param {Record<string, unknown>} existing
 * @returns {string}
 */
export function newKey(label, existing = {}) {
  const base =
    String(label ?? "")
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .trim()
      .split(" ")
      .map((word, i) => (i === 0 ? word : word.charAt(0).toUpperCase() + word.slice(1)))
      .join("") || "preset";

  if (base !== CUSTOM && !(base in existing)) return base;
  let n = 2;
  while (`${base}${n}` in existing) n++;
  return `${base}${n}`;
}

/* -------------------------------------------- */
/*  Consumers                                   */
/* -------------------------------------------- */

/**
 * Options for a select, Custom first.
 *
 * @param {boolean} [negative] - Restrict to darkness or to light presets; omit for all
 * @returns {{value: string, label: string}[]}
 */
export function presetChoices(negative) {
  // `Custom` is translated; preset labels are stored world data and are not.
  const out = [{ value: CUSTOM, label: t("Presets.Custom") }];
  for (const [value, preset] of Object.entries(table())) {
    if (negative !== undefined && preset.negative !== negative) continue;
    out.push({ value, label: preset.label });
  }
  return out;
}

/**
 * The update a preset expands to, as flat dotted paths (a merge, not a replacement of `config`).
 * Radii are in scene units, matching `LightData`.
 *
 * @param {string} name - A key of {@link table}, or {@link CUSTOM}
 * @param {object} [options]
 * @param {string} [options.prefix="config"] - `"config"` for an AmbientLight, `"light"` for a
 *   token's light. The flag path is the same either way; only the native fields move.
 * @param {boolean} [options.radii=true] - Write the preset's radii too
 * @returns {Record<string, any>} Empty for Custom, which changes nothing by design
 */
export function applyPreset(name, { prefix = "config", radii = true } = {}) {
  const preset = table()[name];
  if (!preset) return {};

  const update = { [`flags.pf1-lighting.config.preset`]: name };
  for (const [key, value] of Object.entries(preset.config)) {
    update[`flags.pf1-lighting.config.${key}`] = value;
  }

  // `negative` picks the source class, so it is always written.
  update[`${prefix}.negative`] = preset.negative;

  if (radii && preset.light) {
    for (const [key, value] of Object.entries(preset.light)) {
      update[`${prefix}.${key}`] = value;
    }
  }

  // `placement`: root fields of an `AmbientLightDocument` (rotation, walls, vision; §10.2.2). Ambient
  // lights only; a token's light has no home for them.
  if (prefix === "config" && preset.placement) {
    for (const [key, value] of Object.entries(preset.placement)) {
      update[key] = value;
    }
  }

  // Activation range: stored as two tiers, written as `darkness.min`/`max` (§10.4.1), so it
  // follows the tier table. No range means always, and leaves a hand-set range alone.
  const { activeFrom, activeTo } = preset.config ?? {};
  if (Number.isFinite(activeFrom) && Number.isFinite(activeTo)) {
    const { min, max } = activationRange(Math.max(activeFrom, activeTo), Math.min(activeFrom, activeTo));
    update[`${prefix}.darkness.min`] = min;
    update[`${prefix}.darkness.max`] = max;
  }

  return update;
}

/**
 * The label to show for a stored preset value.
 *
 * @param {string} [name]
 * @returns {string}
 */
export function presetLabel(name) {
  return table()[name]?.label ?? "Custom";
}
