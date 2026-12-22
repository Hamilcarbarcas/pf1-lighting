/**
 * Tier → Foundry lighting level. DESIGN.md §6.2.3.
 *
 * Six `CONST.LIGHTING_LEVELS` for five tiers. `BRIGHTEST`, which nothing in core produces, draws
 * `canvas.colors.ambientBrightest` (`environment.mjs:156`, `rendered-effect-source.mjs:587`) and is
 * what §3.2.1's Bright tier renders as.
 */

import { MODULE_ID } from "../constants.mjs";
import { TIER, TIER_TO_DARKNESS, darknessTable, setDarknessTable } from "../model/tiers.mjs";

/** The tier → darkness-level table, from `model/tiers.mjs` (the model sums on it). */
export {
  TIER_TO_DARKNESS,
  DARKNESS_PRESETS,
  darknessTable,
  setDarknessTable,
  tierFromDarkness,
  darknessBand,
} from "../model/tiers.mjs";

/**
 * The Foundry lighting level that paints `target` against a background of `background`.
 *
 * @remarks
 * The four reachable outcomes (`base-lighting.mjs:155-166`):
 *
 * | Level | Paints |
 * | --- | --- |
 * | `UNLIT` (0) | `computedBackgroundColor`, the ground itself |
 * | `DIM` (1) | `mix(bg, computedBrightColor, weightDim)` |
 * | `BRIGHT` (2) | `mix(bg, ambientBrightest, weightBright)` |
 * | `BRIGHTEST` (3) | `ambientBrightest`, absolutely |
 *
 * and {@link deriveWeights} solves the two weights so that on unlit ground `DIM` lands on Dim and
 * `BRIGHT` on Normal.
 *
 * An absolute lookup with a floor (`UNLIT` when the target is not brighter than the ground), not a
 * rung distance: the middle levels are relative but not evenly so. Safe because `DIM` is asked for
 * only on a Dark background, the case its weight is solved for; `BRIGHT` barely moves between Dark
 * and Dim backgrounds (`weightBright` ≈0.9); `BRIGHTEST` and `UNLIT` ignore the weights.
 *
 * @param {number} target - The {@link TIER} this zone should read as
 * @param {number} background - The {@link TIER} of the ground beneath it
 * @returns {number} A `CONST.LIGHTING_LEVELS` value
 */
export function levelForTier(target, background) {
  if (target === TIER.SUPERNATURAL_DARK) return -2; // DARKNESS: the violet
  // No brighter than the ground it falls on.
  if (target <= background) return 0; // UNLIT
  switch (target) {
    case TIER.BRIGHT:
      return 3; // BRIGHTEST: `ambientBrightest` outright
    case TIER.NORMAL:
      return 2; // BRIGHT
    case TIER.DIM:
      return 1; // DIM
    default:
      return 0; // UNLIT: Dark is the absence of light
  }
}

/*
 * Every `dark` cell is drawn by a darkness source, whatever its tier: it subtracts down to the
 * level set per source (`clip.setLevel`). `TIER.DARK` draws as `UNLIT`.
 */

/**
 * The darkness level at or below which global illumination still renders: the Dim/Dark boundary,
 * from the live table. See `render/ambient.mjs`.
 */
export const globalLightCutoff = () => darknessTable()[TIER.DIM];

/**
 * The darkness level a tier should be painted at, and whether global light survives it.
 *
 * @param {number} tier - A {@link TIER} value
 * @returns {{level: number, erase: boolean}} `erase` marks a region global illumination must
 *   neither light nor reveal, the visibility half of the same decision, applied by
 *   `render/darkness-texture.mjs`.
 */
export function darknessFor(tier) {
  const table = darknessTable();
  const level = table[tier] ?? table[TIER.DARK];
  return { level, erase: level > globalLightCutoff() };
}

/* -------------------------------------------- */
/*  Putting lights on the same ladder            */
/* -------------------------------------------- */

/**
 * Derive `CONFIG.Canvas.lightLevels` so a light's zones land on the ambient tiers.
 *
 * @remarks
 * ```glsl
 * computedBrightColor = mix(computedBackgroundColor, ambientBrightest, weights.bright);
 * computedDimColor    = mix(computedBackgroundColor, computedBrightColor, weights.dim);
 * ```
 *
 * At the stock `weights.bright = 1` the background term cancels, so a bright zone is an absolute
 * color nothing in the model can reach. Lights stay relative to the background, with the weights
 * solved from the tier table on unlit ground:
 *
 * ```
 * bright zone on unlit ground  =  mix(bgDark, ambientBrightest, wB)  ==  bg(NORMAL)
 * dim zone on unlit ground     =  mix(bgDark, brightZone,       wD)  ==  bg(DIM)
 * ```
 *
 * Rec. 709 luminance: `ambientDarkness` is blue-tinted. A light inside a Dim umbra dims but does
 * not clamp to Dim.
 *
 * @returns {{dark: number, halfdark: number, dim: number, bright: number}|null}
 */
export function deriveWeights() {
  const colors = canvas?.colors;
  if (!colors?.ambientDarkness) return null;

  const lum = (color) => {
    const [r, g, b] = color.rgb;
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };

  const dark = lum(colors.ambientDarkness);
  const daylight = lum(colors.ambientDaylight);
  const brightest = lum(colors.ambientBrightest);

  // The ambient ladder, as the background shader computes it.
  const bg = (level) => daylight + (dark - daylight) * level;

  const table = darknessTable();
  const floor = bg(table[TIER.DARK]);
  const normal = bg(table[TIER.NORMAL]);
  const dim = bg(table[TIER.DIM]);

  const clamp01 = (x) => Math.min(1, Math.max(0, x));
  const wBright = brightest > floor ? clamp01((normal - floor) / (brightest - floor)) : 1;
  const wDim = normal > floor ? clamp01((dim - floor) / (normal - floor)) : 0;

  // `dark` and `halfdark` stay at core's values: unreachable from these tiers (§6.2.3).
  return { dark: 0, halfdark: 0.5, dim: +wDim.toFixed(4), bright: +wBright.toFixed(4) };
}

/** What `CONFIG.Canvas.lightLevels` held before this module touched it. */
let savedWeights = null;

const sameWeights = (a, b) =>
  !!a && !!b && ["dark", "halfdark", "dim", "bright"].every((k) => a[k] === b[k]);

/**
 * Install the derived weights, if they differ from what is already there. Guarded: applying them
 * fires hooks, and this is called from hooks.
 *
 * @returns {object|null} The weights now in force, or null if nothing changed
 */
export function applyLightWeights() {
  const next = deriveWeights();
  if (!next) return null;
  if (sameWeights(CONFIG.Canvas.lightLevels, next)) return null;

  savedWeights ??= { ...(CONFIG.Canvas.lightLevels ?? {}) };
  CONFIG.Canvas.lightLevels = next;
  // Copied from CONFIG on initialize (`environment.mjs:174`).
  canvas?.environment?.initialize();
  return next;
}

/** Hand Foundry back its own light levels. */
export function restoreLightWeights() {
  if (!savedWeights) return;
  CONFIG.Canvas.lightLevels = savedWeights;
  savedWeights = null;
  canvas?.environment?.initialize();
}

/* -------------------------------------------- */
/*  The tier table as settings                  */
/* -------------------------------------------- */

/**
 * One setting per tier, holding the darkness level that tier paints at (§10.5). Four, not five:
 * Supernatural Dark tracks Dark ({@link TIER_TO_DARKNESS}) and is told apart by its overlay.
 */
export const TIER_SETTINGS = Object.freeze({
  [TIER.BRIGHT]: "tierLevelBright",
  [TIER.NORMAL]: "tierLevelNormal",
  [TIER.DIM]: "tierLevelDim",
  [TIER.DARK]: "tierLevelDark",
});

const readLevel = (tier) => {
  const fallback = TIER_TO_DARKNESS[tier];
  try {
    const value = game.settings.get(MODULE_ID, TIER_SETTINGS[tier]);
    return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : fallback;
  } catch {
    return fallback;
  }
};

/**
 * Build the table from the settings and install it, re-solving the light weights (they read the
 * table) only while they are driven (`savedWeights`).
 *
 * @returns {Record<number, number>} The table now in force
 */
export function applyTierTable() {
  const dark = readLevel(TIER.DARK);
  const table = {
    [TIER.BRIGHT]: readLevel(TIER.BRIGHT),
    [TIER.NORMAL]: readLevel(TIER.NORMAL),
    [TIER.DIM]: readLevel(TIER.DIM),
    [TIER.DARK]: dark,
    [TIER.SUPERNATURAL_DARK]: dark,
  };
  setDarknessTable(table);
  if (savedWeights) applyLightWeights();
  return table;
}

/** Announced whenever the tier table changes. `ui/scene-config.mjs` listens; so can a macro. */
export const TABLE_CHANGED_HOOK = `${MODULE_ID}.tierTableChanged`;

function onTierLevelChange() {
  const table = applyTierTable();
  // After the table is installed, before the perception update.
  Hooks.callAll(TABLE_CHANGED_HOOK, table);
  if (!canvas?.ready) return;
  // `initializeLighting`: the table is a model input. `refreshVision`: the erase meshes.
  canvas.perception.update({
    initializeLighting: true,
    refreshLighting: true,
    refreshVision: true,
  });
}

export function registerSettings() {
  const label = { [TIER.BRIGHT]: "Bright", [TIER.NORMAL]: "Normal", [TIER.DIM]: "Dim", [TIER.DARK]: "Dark" };

  for (const tier of [TIER.BRIGHT, TIER.NORMAL, TIER.DIM, TIER.DARK]) {
    game.settings.register(MODULE_ID, TIER_SETTINGS[tier], {
      // English: only `game.pf1Lighting.settings()` prints it (§10.11).
      name: `Brightness of ${label[tier]}`,
      scope: "world",
      // Edited in Configure visuals (§10.6).
      config: false,
      type: Number,
      default: TIER_TO_DARKNESS[tier],
      onChange: onTierLevelChange,
    });
  }

  // Adopt what is stored before anything reads it.
  applyTierTable();
}
