/**
 * Brightness tiers. See DESIGN.md §3.1.
 *
 * `B` ∈ [0,1] is the primary quantity; tiers are a thresholding of it.
 */

/** Ordered tiers, ascending brightness. */
export const TIER = Object.freeze({
  SUPERNATURAL_DARK: 0,
  DARK: 1,
  DIM: 2,
  NORMAL: 3,
  BRIGHT: 4,
});

/**
 * English, not translated: readouts and `api.tierName()` hand it to other modules, which may key off
 * it. {@link tierLabel} is the one to show a user.
 */
export const TIER_NAME = Object.freeze({
  [TIER.SUPERNATURAL_DARK]: "Supernatural Dark",
  [TIER.DARK]: "Dark",
  [TIER.DIM]: "Dim",
  [TIER.NORMAL]: "Normal",
  [TIER.BRIGHT]: "Bright",
});

/** `lang/en.json` keys under `PF1LIGHTING.Tier`; see {@link tierLabel}. */
const TIER_KEY = Object.freeze({
  [TIER.SUPERNATURAL_DARK]: "SupernaturalDark",
  [TIER.DARK]: "Dark",
  [TIER.DIM]: "Dim",
  [TIER.NORMAL]: "Normal",
  [TIER.BRIGHT]: "Bright",
});

/**
 * A tier's name as a user should read it. Render time only: no translations during `init`
 * (`i18n.mjs`). Falls back to {@link TIER_NAME} for an unknown tier.
 */
export const tierLabel = (tier) =>
  TIER_KEY[tier] ? game.i18n.localize(`PF1LIGHTING.Tier.${TIER_KEY[tier]}`) : (TIER_NAME[tier] ?? "");

/**
 * Upper bound of each tier's `B` band. DESIGN.md §3.1. Supernatural Dark is pinned at 0 and only a
 * suppressor produces it.
 */
export const THRESHOLD = Object.freeze({
  bright: 0.9, // B >  0.9              → Bright
  normal: 0.5, // B >  0.5, <= 0.9      → Normal
  dim: 0.1, // B >  0.1, <= 0.5      → Dim
  //          B <= 0.1              → Dark
});

/** Brightest and darkest tiers reachable by ordinary arithmetic. Bounds for {@link stepTier}. */
const TIER_MIN = TIER.DARK;
const TIER_MAX = TIER.BRIGHT;

/**
 * Move a tier up or down whole rungs, bounded at Dark: light arithmetic never reaches Supernatural
 * Dark (§3.2.1).
 *
 * @param {number} tier - A {@link TIER} value
 * @param {number} steps - Rungs to move; may be negative
 * @returns {number} A {@link TIER} value in `[TIER.DARK, TIER.BRIGHT]`
 */
export function stepTier(tier, steps) {
  return Math.min(TIER_MAX, Math.max(TIER_MIN, tier + Math.trunc(steps || 0)));
}

/** A penetrating light starts from at least ordinary darkness. No increase ever dims the ground. */
export function raiseTier(base, steps, cap) {
  if (!(steps > 0) || cap <= base) return base;
  return Math.min(stepTier(Math.max(TIER.DARK, base), steps), cap);
}

/**
 * Threshold a brightness value into a tier.
 *
 * @param {number} B - Brightness, 0..1
 * @returns {number} A {@link TIER} value. Never returns SUPERNATURAL_DARK.
 */
export function tierOf(B) {
  if (B > THRESHOLD.bright) return TIER.BRIGHT;
  if (B > THRESHOLD.normal) return TIER.NORMAL;
  if (B > THRESHOLD.dim) return TIER.DIM;
  return TIER.DARK;
}

/**
 * Threshold a brightness into a tier, honoring a suppressor's floor. The one way to get a tier from
 * a suppressed brightness: Dark and Supernatural Dark are both `B = 0`.
 *
 * @param {number} B - Brightness after the suppressor's transform
 * @param {object} [options]
 * @param {boolean} [options.suppressed=true] - Did a suppressor actually change the outcome?
 *   Ground that was already unlit is ordinary Dark, not supernatural.
 * @param {number} [options.floor=TIER.DARK] - The winning suppressor's floor
 * @returns {number} A {@link TIER} value
 */
export function resolveTier(B, { suppressed = true, floor = TIER.DARK } = {}) {
  if (suppressed && B <= 0) return floor;
  return tierOf(B);
}

/**
 * The `B` value at the top of a tier's band: "reduce one step" lands here in the tier below.
 *
 * @param {number} tier - A {@link TIER} value
 * @returns {number} Brightness, 0..1
 */
export function tierCeiling(tier) {
  switch (tier) {
    case TIER.BRIGHT:
      return 1.0;
    case TIER.NORMAL:
      return THRESHOLD.bright;
    case TIER.DIM:
      return THRESHOLD.normal;
    case TIER.DARK:
      return THRESHOLD.dim;
    default:
      return 0;
  }
}

/**
 * Step a brightness value down by whole tiers, landing at the top of the target tier (DESIGN.md
 * Appendix B).
 *
 * @param {number} B - Brightness, 0..1
 * @param {number} steps - Whole tiers to descend
 * @param {number} [floor=TIER.SUPERNATURAL_DARK] - Lowest tier this may reach. Suppressors
 *   default to `TIER.DARK`; only a source configured for it goes lower.
 * @returns {number} Reduced brightness
 */
export function reduceTiers(B, steps, floor = TIER.SUPERNATURAL_DARK) {
  const target = Math.max(floor, tierOf(B) - Math.max(0, steps));
  return tierCeiling(target);
}

/**
 * Clamp a brightness value to at most the given tier.
 *
 * @param {number} B - Brightness, 0..1
 * @param {number} maxTier - A {@link TIER} value
 * @returns {number} Clamped brightness
 */
export function clampToTier(B, maxTier) {
  const ceiling = tierCeiling(maxTier);
  return Math.min(B, ceiling);
}

/* -------------------------------------------- */
/*  Tier ↔ darkness level (§7.0, the texture)   */
/* -------------------------------------------- */

/**
 * Tier → darkness level, the `[0,1]` scalar the darkness-level texture carries.
 *
 * In `model/` so the model's ambient rung and the renderer's paint come from one ladder;
 * `render/levels.mjs` re-exports it. A different axis from a lighting level
 * (`render/levels.levelForTier`): a darkness level is the ambient, per fragment.
 *
 * ```glsl
 * computedDarknessLevel = texture2D(darknessLevelTexture, vSamplerUvs).r;
 * computedBackgroundColor = mix(ambientDaylight, ambientDarkness, computedDarknessLevel);
 * ```
 *
 * Every lighting and vision shader samples it, so a region written here keeps its brightness
 * through a vision source's paint (§7.0). Bright is 0, Dark is 1, Normal and Dim divide evenly.
 *
 * @type {Record<number, number>}
 */
export const TIER_TO_DARKNESS = Object.freeze({
  [TIER.BRIGHT]: 0,
  [TIER.NORMAL]: 1 / 3,
  [TIER.DIM]: 2 / 3,
  // Shared: Dark is no light. Supernatural Dark is told apart by the darkness source's overlay.
  [TIER.DARK]: 1,
  [TIER.SUPERNATURAL_DARK]: 1,
});

/**
 * Named alternatives, for comparing on a live scene.
 *
 * - `matched` is {@link TIER_TO_DARKNESS}, the default.
 * - `even` gives Supernatural Dark its own level; Dark no longer means no light. What the §7.0
 *   spike measured.
 * - `bands` is `1 - tierCeiling(tier)`, so ambient never lifts past its own `B` band and a dark
 *   scene stays dark. Its cost is Bright/Normal and Dark/Supernatural sitting 0.1 apart.
 */
export const DARKNESS_PRESETS = Object.freeze({
  matched: TIER_TO_DARKNESS,
  even: Object.freeze({
    [TIER.BRIGHT]: 0,
    [TIER.NORMAL]: 0.25,
    [TIER.DIM]: 0.5,
    [TIER.DARK]: 0.75,
    [TIER.SUPERNATURAL_DARK]: 1,
  }),
  bands: Object.freeze({
    [TIER.BRIGHT]: 0,
    [TIER.NORMAL]: 1 - THRESHOLD.bright,
    [TIER.DIM]: 1 - THRESHOLD.normal,
    [TIER.DARK]: 1 - THRESHOLD.dim,
    [TIER.SUPERNATURAL_DARK]: 1,
  }),
});

/** @type {Record<number, number>} */
let table = TIER_TO_DARKNESS;

/** The table in force. */
export const darknessTable = () => table;

/**
 * Swap the tier → darkness-level table at runtime, for tuning against a live scene.
 *
 * @param {Record<number, number>|string|null} next - A preset name, an explicit table keyed by
 *   {@link TIER}, or `null` to restore the default
 * @returns {Record<number, number>} The table now in force
 */
export function setDarknessTable(next) {
  table = (typeof next === "string" ? DARKNESS_PRESETS[next] : next) ?? TIER_TO_DARKNESS;
  return table;
}

/** Tiers the ambient can actually be, brightest first. Supernatural Dark is not among them. */
const AMBIENT_TIERS = [TIER.BRIGHT, TIER.NORMAL, TIER.DIM, TIER.DARK];

/**
 * A scene darkness level → the ambient tier, through the same table the renderer paints. The base
 * of every additive sum in §3.2.1.
 *
 * Nearest rung, ties to the darker, so the darkness slider steps between tiers. Ties use a
 * tolerance: a float midpoint like `(2/3 + 1) / 2` is not reliably equidistant.
 *
 * @param {number} darkness - 0..1
 * @returns {number} A {@link TIER} value in `[TIER.DARK, TIER.BRIGHT]`
 */
export function tierFromDarkness(darkness) {
  const d = Math.min(1, Math.max(0, darkness ?? 0));
  let best = TIER.DARK;
  let bestGap = Infinity;
  // Darkest first; a rung must be nearer by more than `TIE` to displace the darker one.
  for (let i = AMBIENT_TIERS.length - 1; i >= 0; i--) {
    const tier = AMBIENT_TIERS[i];
    const gap = Math.abs((table[tier] ?? 1) - d);
    if (gap < bestGap - TIE) {
      bestGap = gap;
      best = tier;
    }
  }
  return best;
}

/** How near two rungs' distances must be to count as a tie. Far below any real rung spacing. */
const TIE = 1e-9;

/**
 * How far below a band's open upper edge to land. {@link darknessBand} is `[from, to)`, but
 * `Number#between` is inclusive (`primitives/number.mjs:83`, `light.mjs:159`).
 */
const EDGE = 1e-6;

/**
 * A tier range → the `darkness.min`/`max` pair Foundry gates a light source on. Shared by the
 * light sheet and the preset editor (§10.2.1). The full ladder is `{min: 0, max: 1}`, Foundry's
 * always-on default.
 *
 * @param {number} brightest - The brightest ambient this light is on at
 * @param {number} darkest - The darkest ambient this light is on at
 * @returns {{min: number, max: number}}
 */
export function activationRange(brightest, darkest) {
  const bright = darknessBand(brightest);
  const dark = darknessBand(darkest);
  return {
    // Already closed at the bright end.
    min: bright.from,
    max: dark.to >= 1 ? 1 : dark.to - EDGE,
  };
}

/**
 * The span of darkness levels that {@link tierFromDarkness} answers `tier` for, `[from, to)`.
 * Anything comparing a raw darkness against a tier needs the band, not the point (§10.4.1).
 *
 * Neighbors are found by sorting on level, since the table is editable; a non-monotone table gives
 * degenerate bands, not crossed ones.
 *
 * @param {number} tier - A {@link TIER} value the ambient can hold
 * @returns {{from: number, to: number}} Darkness levels, `from` inclusive and `to` exclusive
 */
export function darknessBand(tier) {
  const level = (t) => table[t] ?? 1;
  const ordered = [...AMBIENT_TIERS].sort((a, b) => level(a) - level(b));
  const i = ordered.indexOf(tier);
  if (i < 0) return { from: 0, to: 1 };
  const here = level(tier);
  return {
    from: i === 0 ? 0 : (level(ordered[i - 1]) + here) / 2,
    to: i === ordered.length - 1 ? 1 : (here + level(ordered[i + 1])) / 2,
  };
}
