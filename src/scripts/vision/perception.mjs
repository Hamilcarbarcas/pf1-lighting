/**
 * Vision as perception: what a point's brightness means for seeing. DESIGN.md §4.8, §8.2 step 4.
 *
 * Foundry's light perception asks whether a point is inside any light polygon, and `source.shape`
 * is never clipped (§6.2.4), so a token in darkness stayed visible. Answered from the model instead:
 *
 * | Foundry                | PF1                                  | Here                     |
 * | ---------------------- | ------------------------------------ | ------------------------ |
 * | `lightPerception`      | ordinary sight                       | tier ≥ Dim               |
 * | `basicSight`           | darkvision (PF1 folds blindsight in) | any tier above Supernatural Dark, within range |
 * | `seeInvisibility`      | *see invisibility* / *true seeing*   | in range, or lit         |
 *
 * `perceivedTier` clamps the god's-eye tier by the umbra between observer and point (§4.3).
 */

import { MODULE_ID } from "../constants.mjs";
import { t } from "../i18n.mjs";
import { flag } from "../settings-cache.mjs";
import { evaluate } from "../model/evaluate.mjs";
import { TIER, TIER_NAME } from "../model/tiers.mjs";
import { isNativeSuppressionDisabled } from "../suppression.mjs";

export const SETTING_PERCEPTION = "perceptionEnabled";

/** The dimmest tier ordinary sight can work in. DESIGN.md §4.8. */
export const SIGHT_TIER = TIER.DIM;

/** Tracks the last applied value so `onChange` can ignore no-op saves. */
let lastValue = null;

/**
 * Is the perception layer active? Also requires native suppression to be disabled: otherwise
 * Foundry has already clipped and blinded (§4.1.1 paths 1 and 4) and the model would double-count.
 */
export function isPerceptionEnabled() {
  // Cached reads (`settings-cache.mjs`): the module's hottest setting read, called per test point.
  if (!flag(SETTING_PERCEPTION)) return false;
  return isNativeSuppressionDisabled();
}

export function registerSettings() {
  game.settings.register(MODULE_ID, SETTING_PERCEPTION, {
    name: "Perceive by light level",
    hint:
      "Decide what a creature can see from the lighting model instead of from Foundry's raw light " +
      "polygons: ordinary sight needs dim light or better, darkvision works in darkness but not in " +
      "supernatural darkness. Requires 'Disable native darkness suppression'.",
    scope: "world",
    // Hidden; console: `game.pf1Lighting.settings`.
    config: false,
    type: Boolean,
    // See `suppression.mjs`.
    default: true,
    onChange: (value) => {
      if (value === lastValue) return;
      lastValue = value;
      refresh();
      ui.notifications.info(t(value ? "Notify.PerceptionOn" : "Notify.PerceptionOff"));
    },
  });

  lastValue = (() => {
    try {
      return game.settings.get(MODULE_ID, SETTING_PERCEPTION) === true;
    } catch {
      return false;
    }
  })();
}

/** Re-run visibility so a settings change shows up without a token nudge. */
export function refresh() {
  if (!canvas?.ready) return;
  invalidate();
  canvas.perception.update({ initializeVision: true, refreshVision: true });
}

/* -------------------------------------------- */
/*  Observer scope                              */
/* -------------------------------------------- */

let currentObserver = null;
let probe = null;

/** Scope exactly one synchronous visibility test without touching the frame memo. */
export function withProbe(source, point, raw, test) {
  const saved = probe;
  try {
    let tier = null;
    if (raw !== null) {
      try { tier = clampToUmbra(raw, point, source); }
      catch { /* Shadow geometry unavailable. Other senses can still report. */ }
    }
    probe = { source, point, tier };
    return withObserver(source, () => test(tier));
  } finally {
    probe = saved;
  }
}

/**
 * Run `fn` with `observer` as the creature doing the perceiving. Ambient state because
 * `testInsideLight` is called from core's `DetectionModeLightPerception#_testPoint` with no way to
 * pass an observer.
 *
 * @template T
 * @param {PointVisionSource|null} observer
 * @param {() => T} fn
 * @returns {T}
 */
export function withObserver(observer, fn) {
  const saved = currentObserver;
  currentObserver = observer ?? null;
  try {
    return fn();
  } finally {
    currentObserver = saved;
  }
}

/** The observer currently being tested, if a detection mode is on the stack. */
export function observer() {
  return currentObserver;
}

/* -------------------------------------------- */
/*  Umbra, injected                             */
/* -------------------------------------------- */

/**
 * @type {{clampAt: (point: object, source: object) => number|null}|null}
 *
 * Injected to avoid an import cycle: `vision/umbra.mjs` imports this file. Same seam as
 * `suppression.setVisionModel`.
 */
let umbraModel = null;

export function setUmbraModel(model) {
  umbraModel = model ?? null;
}

/* -------------------------------------------- */
/*  Query                                       */
/* -------------------------------------------- */

/**
 * @type {Map<string, number>}
 *
 * One frame's point queries. Visibility testing asks about the same points repeatedly (tokens times
 * test points times modes). Cleared on the next animation frame: the scene cannot change within one.
 */
const memo = new Map();
let memoScheduled = false;

function scheduleMemoClear() {
  if (memoScheduled) return;
  memoScheduled = true;
  requestAnimationFrame(() => {
    memoScheduled = false;
    memo.clear();
  });
}

/** Drop the memo now. For settings changes and console pokes. */
export function invalidate() {
  memo.clear();
}

/**
 * The light tier at a point, as this observer experiences it.
 *
 * @param {{x: number, y: number, elevation?: number}} point
 * @param {PointVisionSource|null} [obs] - Defaults to whatever {@link withObserver} set
 * @returns {number} A {@link TIER} value
 */
export function perceivedTier(point, obs = currentObserver) {
  if (probe && obs === probe.source && point.x === probe.point.x && point.y === probe.point.y &&
      (point.elevation ?? 0) === (probe.point.elevation ?? 0)) {
    if (probe.tier === null) throw new Error("Observer illumination unavailable");
    return probe.tier;
  }
  // Keyed on the observer too: umbra depends on the path, not just the point. Exact coordinates, since
  // rounding gives two points either side of a boundary one answer.
  const key = `${obs?.sourceId ?? ""}|${point.x}|${point.y}|${point.elevation ?? 0}`;

  const hit = memo.get(key);
  if (hit !== undefined) return hit;

  const tier = clampToUmbra(evaluate(point).tier, point, obs);
  memo.set(key, tier);
  scheduleMemoClear();
  return tier;
}

/**
 * The tier as the current view would perceive it, or `null` in god's eye (no observer, no umbra,
 * §5.4). For callers outside a visibility pass, such as the readout.
 *
 * Several observers combine by `max` (§5.3): lit for one is lit, matching the screen's union.
 *
 * @param {{x: number, y: number, elevation?: number}} point
 * @returns {number|null}
 */
export function viewerTier(point) {
  const sources = [...(canvas?.effects?.visionSources?.values() ?? [])].filter((s) => s.active);
  if (!sources.length) return null;

  let best = -Infinity;
  for (const source of sources) best = Math.max(best, perceivedTier(point, source));
  return Number.isFinite(best) ? best : null;
}

/**
 * Lower a god's-eye tier to what this observer can make out there. Only darkens: a clamp above the
 * point's own tier leaves it alone (§4.3).
 */
function clampToUmbra(tier, point, obs) {
  if (!obs || !umbraModel) return tier;
  const clamp = umbraModel.clampAt(point, obs);
  return clamp !== null && clamp < tier ? clamp : tier;
}

/**
 * How far this creature perceives regardless of light level, in pixels.
 *
 * | Sense | Reach |
 * | --- | --- |
 * | See in darkness (`sid`) | unbounded |
 * | True seeing (`tr`) | its own range |
 * | Blindsight (`bs`) | its own range (not sight; light cannot constrain it) |
 *
 * An exemption from light level, not a wider darkvision: supernatural darkness defeats darkvision
 * and not these. PF1 stores `sid` but gives it no behavior; for true seeing it raises the ranges
 * (`pf1/module/documents/token.mjs:225-232`) but cannot express surviving magical darkness.
 *
 * @param {PointVisionSource|null} source
 * @returns {number} Pixels; `Infinity` for see-in-darkness, `0` for neither sense
 */
export function darkSightRange(source) {
  const senses = source?.object?.actor?.system?.traits?.senses;
  if (!senses) return 0;

  // No range in the rules. `maxR` stands in where a finite number is needed (`suppression.mjs`).
  if (senses.sid === true) return Infinity;

  // The widest bounded sense wins. Blindsight is included so terrain paints for it: `los` is cut at
  // supernatural darkness, which left a blindsighted creature in a void.
  const bounded = Math.max(senses.tr?.total ?? 0, senses.bs?.total ?? 0);
  if (bounded > 0) {
    try {
      const feet = pf1.utils.convertDistance(bounded)[0];
      // `getLightRadius` measures from the token's edge, as Foundry does elsewhere.
      return source.object?.getLightRadius?.(feet) ?? 0;
    } catch {
      return 0;
    }
  }

  return 0;
}

/**
 * Blindsight's range alone, in pixels: the one sense that survives the blinded condition. Separate
 * functions per question, so a call site cannot use the wrong subset unnoticed.
 *
 * @param {PointVisionSource|null} source
 * @returns {number} Pixels; `0` for a creature with no blindsight
 */
export function blindsightRange(source) {
  const range = source?.object?.actor?.system?.traits?.senses?.bs?.total ?? 0;
  if (range <= 0) return 0;
  try {
    // Measured from the token's edge.
    return source.object?.getLightRadius?.(pf1.utils.convertDistance(range)[0]) ?? 0;
  } catch {
    return 0;
  }
}

/**
 * {@link darkSightRange} without blindsight: the senses that are sight. Used for detection, where
 * blindsight succeeding through `lightPerception` would detect the target by the wrong mode and
 * lose PF1's blindsight outline (`groups/visibility.mjs:759-790`).
 *
 * @param {PointVisionSource|null} source
 * @returns {number} Pixels
 */
export function visualDarkSightRange(source) {
  const senses = source?.object?.actor?.system?.traits?.senses;
  if (!senses) return 0;
  if (senses.sid === true) return Infinity;

  const trueSeeing = senses.tr?.total ?? 0;
  if (trueSeeing <= 0) return 0;
  try {
    return source.object?.getLightRadius?.(pf1.utils.convertDistance(trueSeeing)[0]) ?? 0;
  } catch {
    return 0;
  }
}

/**
 * Is this point inside the observer's light-independent sight? No wall test: callers have already
 * checked line of sight.
 */
function withinDarkSight(point, obs) {
  const range = visualDarkSightRange(obs);
  if (range <= 0) return false;
  if (range === Infinity) return true;
  return Math.hypot(point.x - obs.x, point.y - obs.y) <= range;
}

/**
 * Can ordinary sight make something out here?
 *
 * @param {{x: number, y: number, elevation?: number}} point
 * @param {PointVisionSource|null} [obs]
 * @returns {boolean}
 */
export function perceives(point, obs = currentObserver) {
  if (withinDarkSight(point, obs)) return true;
  return perceivedTier(point, obs) >= SIGHT_TIER;
}

/**
 * Can darkvision make something out here? Anything but Supernatural Dark (§3.3). Range is already
 * applied by Foundry (`basicSight`'s `mode.range`).
 *
 * @param {{x: number, y: number, elevation?: number}} point
 * @param {PointVisionSource|null} [obs]
 * @returns {boolean}
 */
export function darkvisionSees(point, obs = currentObserver) {
  if (withinDarkSight(point, obs)) return true;
  return perceivedTier(point, obs) > TIER.SUPERNATURAL_DARK;
}

/**
 * Human-readable reason for a perception verdict. Used by `probe.perception()`.
 *
 * @param {{x: number, y: number, elevation?: number}} point
 * @param {PointVisionSource|null} [obs]
 */
export function explainPoint(point, obs = currentObserver) {
  const tier = perceivedTier(point, obs);

  // Both answers: the point may be dark, or the path; the fixes differ.
  const raw = evaluate(point).tier;
  const clamp = obs && umbraModel ? umbraModel.clampAt(point, obs) : null;

  return {
    tier,
    tierName: TIER_NAME[tier],
    ordinarySight: tier >= SIGHT_TIER,
    darkvision: tier > TIER.SUPERNATURAL_DARK,
    rawTier: raw,
    rawTierName: TIER_NAME[raw],
    // null: nothing between them. A tier: shadowed, and this is what by.
    umbraClamp: clamp === null ? null : TIER_NAME[clamp],
    // The clamp exists and decided the answer.
    umbraApplied: clamp !== null && clamp < raw,
  };
}
