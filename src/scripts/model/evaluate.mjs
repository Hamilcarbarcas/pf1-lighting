/**
 * `evaluate(point)`, the model's single point query. DESIGN.md §1 and §4.
 *
 * The registry resolves what is there, the contest what wins. The god's-eye answer (§5.4); observer
 * terms live in `vision/perception.mjs`. §4.4c is applied here: it is per client, not per creature,
 * and the picture carries it.
 */

import { ambientTier, emittersAt, lowLightActive, suppressorsAt } from "./registry.mjs";
import { contest } from "./contest.mjs";
import { TIER, TIER_NAME, resolveTier, tierCeiling, tierOf } from "./tiers.mjs";

export { ELIGIBILITY_PRESETS, contest } from "./contest.mjs";

/**
 * @typedef {object} Evaluation
 * @property {number} B - Brightness, 0..1
 * @property {number} tier - A {@link TIER} value
 * @property {string} tierName
 * @property {number} baseline - `B` as it would have been with no suppressor
 * @property {number} baselineTier - The tier that `baseline` falls in
 * @property {object[]} emitters - Those reaching the point, with their contributions
 * @property {object[]} suppressors - Those covering the point
 * @property {object|null} winner - The source determining the darkness tier, if any
 * @property {boolean} applied - Whether the remaining darkness changed the result.
 * @property {object[]} negated - Suppressors struck out by a *daylight*-style canceller
 */

/**
 * Is this entry's source at or above an elevation? The one place the planar model (§3.6) reads
 * elevation, matching core's roof test (`base-lighting.mjs:394`).
 */
const reachesRoof = (entry, roof) => (entry.source?.elevation ?? 0) >= roof;

/**
 * Light level at a point.
 *
 * @param {{x: number, y: number, elevation?: number}} point - Scene pixel coordinates
 * @param {object} [options]
 * @param {object} [options.vision] Isolated GM sample with its own low-light radii and ambient lift.
 * @param {number|null} [options.roof] - Elevation of a light-restricting roof drawn over the point.
 *   The answer is then the roof's, as §6.2.12 paints it: the sky, not any ambient area beneath, plus
 *   only the lights and darknesses at or above the roof.
 * @returns {Evaluation}
 */
export function evaluate(point, { roof = null, vision = null } = {}) {
  let reaching = emittersAt(point, vision);
  let suppressors = suppressorsAt(point);

  // A roof is outdoors: global light is re-read without the point (no §10.7 area), the sky.
  if (roof !== null) {
    const sky = ambientTier();
    reaching = reaching
      .filter(({ entry }) => entry.isGlobal || reachesRoof(entry, roof))
      .map((hit) => (hit.entry.isGlobal ? { ...hit, B: tierCeiling(sky), tier: sky } : hit));
    suppressors = suppressors.filter((entry) => reachesRoof(entry, roof));
  }

  // Spread, not named fields, so every config field (`cancelsDarkness`, and the resolved `zone`,
  // `tier`, `steps`, `cap` that `contest.stack` needs, §3.2.1) crosses this boundary.
  const emitters = reaching.map(({ entry, ...rest }) => ({ ...entry, entry, ...rest }));

  const { B, baseline, winner, applied, negated } = contest(emitters, suppressors, vision?.trace);

  // Dark and Supernatural Dark are both B = 0; `floor` (default Dark) separates them, and only when
  // a darkness applied (§3.1).
  const resolved = resolveTier(B, { suppressed: applied, floor: winner?.floor });

  // §4.4c: ambient Dim reads as Normal for a low-light observer. Only where no darkness is left
  // standing: `winner`, not `applied`, since a clamp to Dim, or a stronger light restoring Dim,
  // changes nothing net and the ground is still the darkness's. A daylight that cancels it clears
  // `winner`. And only when the ambient itself is Dim (a band over it is already Normal, §3.2.1).
  // `lowLightActive()` before `ambientTier`: false on nearly every client.
  const lifted =
    !winner &&
    resolved === TIER.DIM &&
    (vision ? vision.liftAmbient === true : lowLightActive()) &&
    ambientTier(roof === null ? point : undefined) === TIER.DIM;
  const tier = lifted ? TIER.NORMAL : resolved;

  return {
    // The unsuppressed baseline can include a brighter Daylight that was spent here.
    B: lifted ? tierCeiling(TIER.NORMAL) : B,
    tier,
    tierName: TIER_NAME[tier],
    baseline: lifted ? Math.max(baseline, tierCeiling(TIER.NORMAL)) : baseline,
    baselineTier: lifted ? Math.max(TIER.NORMAL, tierOf(baseline)) : tierOf(baseline),
    emitters,
    suppressors,
    winner,
    applied,
    negated,
  };
}

/**
 * Emitters reaching a point. Retained as a console/debug entry point.
 *
 * @param {{x: number, y: number, elevation?: number}} point
 */
export function gatherEmitters(point) {
  return emittersAt(point).map(({ entry, ...rest }) => ({ ...entry, entry, ...rest }));
}

/**
 * Suppressors covering a point. Retained as a console/debug entry point.
 *
 * @param {{x: number, y: number, elevation?: number}} point
 */
export function gatherSuppressors(point) {
  return suppressorsAt(point);
}
