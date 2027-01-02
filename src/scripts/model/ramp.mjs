/**
 * What one emitter contributes, and where. See DESIGN.md §3.2.1.
 *
 * Two zones:
 *
 *   inner  `d <= inner`           the set `tier`, absolutely
 *   band   `inner < d <= outer`   `+steps` rungs on whatever else is there, ceiling `cap`
 *   beyond `d > outer`            nothing
 *
 * Foundry's radii carry them: `data.bright` is the inner radius, `data.dim` the outer. The set
 * level and step count live in flags, since `LightData`'s schema is fixed.
 */

import { MODULE_ID } from "../constants.mjs";
import { TIER, stepTier, tierCeiling } from "./tiers.mjs";

/**
 * One emitter's light output, independent of position.
 *
 * @typedef {object} Emission
 * @property {number} tier   - The {@link TIER} it provides inside `inner`
 * @property {number} inner  - Radius at that tier, in pixels
 * @property {number} outer  - Outer radius of the relative band, in pixels
 * @property {number} steps  - Rungs the band raises the prevailing level by
 * @property {number} cap    - Ceiling the band may not raise past, a {@link TIER}
 */

/** Which zone a distance falls in. */
export const ZONE = Object.freeze({ NONE: 0, INNER: 1, BAND: 2 });

/**
 * Force the two radii to increase outward. `LightData` does not order them
 * (`common/data/data.mjs:45-49`), and `{bright: 60ft, dim: 0}` is valid; an inner radius past
 * the outer simply has no band, as Foundry renders it.
 *
 * @param {Emission} emission
 * @returns {Emission} With `outer >= inner >= 0`
 */
export function normaliseEmission(emission) {
  const tier = emission?.tier ?? TIER.NORMAL;
  const inner = Math.max(0, emission?.inner ?? 0);
  const outer = Math.max(0, emission?.outer ?? 0, inner);
  return {
    tier,
    inner,
    outer,
    steps: Math.max(0, Math.trunc(emission?.steps ?? 1)),
    // Not floored at `tier`: the band raises the ambient, not this emitter's inner tier, so a
    // Normal-capped halo on a bright lamp is valid. Consumers resolve `max(base, min(step, cap))`.
    cap: emission?.cap ?? tier,
  };
}

/**
 * Which zone of an emitter a point falls in, and what it contributes there. Ingredients, not a
 * level: inner zones contend by `max`, bands are summed.
 *
 * @param {number} distance - Distance from the emitter origin, in pixels
 * @param {Emission} emission
 * @returns {{zone: number, tier?: number, steps?: number, cap?: number}}
 */
export function contributionAt(distance, emission) {
  const e = normaliseEmission(emission);
  if (e.outer <= 0 || distance > e.outer) return { zone: ZONE.NONE };
  // An inner radius of 0 is no inner zone, the origin included.
  if (e.inner > 0 && distance <= e.inner) return { zone: ZONE.INNER, tier: e.tier };
  // A band with no steps reaches nothing.
  if (e.steps <= 0) return { zone: ZONE.NONE };
  // `tier` is the fallback when `cap` is missing (see `contest.stack`).
  return { zone: ZONE.BAND, steps: e.steps, cap: e.cap, tier: e.tier };
}

/**
 * A single emitter's contribution as a brightness, against a known base. For readouts; resolution
 * stacks emitters instead (§3.2.1).
 *
 * @param {number} distance - Distance from the emitter origin, in pixels
 * @param {Emission} emission
 * @param {number} [base=TIER.DARK] - The prevailing tier this emitter would be adding to
 * @returns {number} Brightness, 0..1
 */
export function brightnessAt(distance, emission, base = TIER.DARK) {
  const c = contributionAt(distance, emission);
  switch (c.zone) {
    case ZONE.INNER:
      return tierCeiling(c.tier);
    case ZONE.BAND:
      return tierCeiling(Math.min(stepTier(base, c.steps), c.cap));
    default:
      return 0;
  }
}

/**
 * Radius with no low-light multiplier applied, in pixels. DESIGN.md §4.4a.
 *
 * Read from the document: PF1 scales `source.data` per client
 * (`pf1/module/canvas/low-light-vision.mjs:47-116`) with two independent multipliers.
 * `externalRadius` is folded in as core does (`point-effect-source.mjs:104`).
 *
 * @param {object} source - A PointLightSource
 * @param {boolean} [hasBand] - A zero-step outer zone has no magical reach.
 * @returns {number|null} Pixels, or `null` with no document to read
 */
export function baseRadiusOf(source, hasBand = true) {
  // AmbientLight keeps light config on `config`, TokenDocument on `light`.
  const doc = source?.object?.document;
  const config = doc?.config ?? doc?.light;
  const d = canvas?.dimensions;
  if (!config || !(d?.distance > 0)) return null;

  const scale = d.size / d.distance;
  // Token light distances start at the occupied edge. Foundry adds externalRadius
  // in Token.getLightRadius before PF1 multiplies an observer's perceived radius.
  const authored = value => {
    const units = Math.abs(Number(value) || 0);
    return doc.documentName === "Token" && source.object.getLightRadius
      ? source.object.getLightRadius(units) : units * scale;
  };
  const dim = authored(config.dim);
  const bright = authored(config.bright);
  return Math.max(hasBand ? dim : 0, bright, source.data?.externalRadius ?? 0);
}

/**
 * Read an emitter's emission off a live light source.
 *
 * `data.bright` / `data.dim` are already in pixels by the time they reach the source (PF1's
 * low-light mixin has also already scaled them, if active), so only the flags need reading.
 *
 * @param {object} source - A PointLightSource
 * @returns {Emission}
 */
export function emissionOf(source) {
  const config = source.object?.document?.getFlag?.(MODULE_ID, "config") ?? {};
  const tier = config.emitTier ?? TIER.NORMAL;

  return normaliseEmission({
    tier,
    inner: source.data?.bright ?? 0,
    outer: source.data?.dim ?? 0,
    steps: config.steps ?? 1,
    cap: config.cap ?? tier,
  });
}

/* -------------------------------------------- */
/*  Transforms                                  */
/* -------------------------------------------- */

/**
 * Apply a suppressor's transform to an emitter's output. Reducing lowers the set tier and cap,
 * geometry untouched; `clip.mjs` renders it through the level corrections (§6.2.2).
 *
 * @param {Emission} emission
 * @param {{op: string, steps?: number, max?: number}} transform
 * @returns {Emission}
 */
export function transformEmission(emission, transform) {
  const e = normaliseEmission(emission);
  switch (transform?.op) {
    case "reduce": {
      const n = Math.max(0, transform.steps ?? 1);
      // The band descends with the core.
      return normaliseEmission({ ...e, tier: stepTier(e.tier, -n), cap: stepTier(e.cap, -n) });
    }
    case "clamp": {
      const max = transform.max ?? TIER.DIM;
      return normaliseEmission({
        ...e,
        tier: Math.min(e.tier, max),
        cap: Math.min(e.cap, max),
      });
    }
    default:
      return e;
  }
}
