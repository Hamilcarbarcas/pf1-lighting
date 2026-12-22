/**
 * The precedence contest. DESIGN.md §4.1, §3.3.
 *
 * Pure rules: resolved emitters and suppressors in, what wins out. Shared by `evaluate()` (a point)
 * and `field()` (a cell).
 *
 * Model B (§4.1): highest level wins, equal levels go to the suppressor. One winning suppressor,
 * applied once; suppressors never compose (Appendix A.4).
 *
 * The order:
 *
 * 1. the darkness removes every light it is eligible to block (they contribute nothing, they are
 *    not dimmed);
 * 2. it transforms what is left on the ground, the ambient;
 * 3. the surviving lights apply over that result, as over any other ground.
 *
 * Example: a Dim scene, a mundane light setting Normal, a level-3 magical light raising one step,
 * and a level-2 darkness reducing by one. The mundane light is blocked; Dim reduces to Dark; the
 * level-3 light raises Dark to Dim. Answer: Dim.
 *
 * Step 3 is `stack()` with the transformed ground injected as an absolute entry.
 *
 * | Category | Test | Effect |
 * | --- | --- | --- |
 * | blocked | eligible per the preset | contributes nothing at all |
 * | over | anything else that is a real light | applies *after* the transform |
 * | ground | the ambient | what the transform acts on |
 */

import { TIER, reduceTiers, clampToTier, stepTier, tierCeiling, tierOf } from "./tiers.mjs";
import { ZONE } from "./ramp.mjs";

/* -------------------------------------------- */
/*  Stacking: DESIGN.md §3.2.1                  */
/* -------------------------------------------- */

/**
 * Resolve a set of emitters at one place into a brightness. Set levels contend (§4.2), bands sum:
 *
 * ```
 * A      = max(every covering inner zone)
 * Σn     = sum of `steps` over every covering band
 * ceil   = max of `cap` over those same bands
 * result = max(A, min(A + Σn, ceil))
 * ```
 *
 * - `ceil` is the max of the caps: a cap states what one source can do alone.
 * - The outer `max(A, …)` stops a low cap darkening brighter ground, as core's shader does
 *   (`base-lighting.mjs:380`).
 *
 * Bands read only `A`, never each other: two passes, no fixed point.
 *
 * @param {{zone?: number, B?: number, emission?: object}[]} emitters - Each carrying the zone
 *   it contributes through *here*, as resolved by the caller
 * @returns {number} Brightness, 0..1
 */
export function stack(emitters) {
  let absolute = -Infinity;
  let steps = 0;
  let ceiling = -Infinity;

  for (const e of emitters) {
    if (e.zone === ZONE.BAND) {
      steps += e.steps ?? 0;
      // Falls back to the light's own tier, as `light-ramps.zonesFor` and the renderer do.
      ceiling = Math.max(ceiling, e.cap ?? e.tier ?? TIER.NORMAL);
    } else if (e.zone === ZONE.INNER) {
      absolute = Math.max(absolute, e.tier ?? TIER.DARK);
    } else if (e.B > 0) {
      // A plain brightness with no zone (global light, the transformed ground): absolute.
      absolute = Math.max(absolute, tierOf(e.B));
    }
  }

  if (absolute === -Infinity) absolute = TIER.DARK;
  if (!steps) return tierCeiling(absolute);

  const raised = Math.min(stepTier(absolute, steps), ceiling);
  return tierCeiling(Math.max(absolute, raised));
}

/* -------------------------------------------- */
/*  Defaults                                    */
/* -------------------------------------------- */

/** An ordinary torch: mundane, no spell level. */
export const DEFAULT_EMITTER = Object.freeze({
  kind: "mundane",
  level: 0,

  /**
   * Daylight: annihilates with suppressors of its own level or lower. Both vanish where they
   * overlap, as if neither had been cast; other sources there are unsuppressed.
   */
  cancelsDarkness: false,
});

/**
 * Applied to a darkness source carrying no module flags, so an unconfigured
 * `negative: true` light behaves as the *darkness* spell rather than doing nothing.
 */
export const DEFAULT_SUPPRESSOR = Object.freeze({
  kind: "magical",
  level: 2,
  transform: { op: "reduce", steps: 1 },
  eligibility: "preset:darkness",
  blocksPath: true,

  /**
   * Lowest tier this suppressor can drive an area to. Supernatural Dark is opt-in per source:
   * deeper darkness sets `floor: TIER.SUPERNATURAL_DARK`.
   */
  floor: TIER.DARK,
});

/**
 * Does this suppressor block sight through it, casting an umbra (§4.3)? Only magical darkness
 * (`level >= 1`): in an ordinary dark room the doorway is still visible. `blocksPath: false` opts a
 * magical darkness out. Shared by §4.3's umbra and §4.5.1's blindness.
 *
 * @param {object|null} suppressor
 * @returns {boolean}
 */
export function castsUmbra(suppressor) {
  if (!suppressor) return false;
  return (suppressor.level ?? 0) >= 1 && suppressor.blocksPath !== false;
}

/**
 * Does this suppressor hide terrain inside it from an observer outside? DESIGN.md §4.5.2.
 *
 * Narrower than {@link castsUmbra}: these become global sight-blocking edges with no per-observer
 * exception, so only Supernatural Dark, the same for everyone. Ordinary darkness is already
 * unpainted for normal sight and correctly painted by darkvision.
 *
 * @param {object|null} suppressor
 * @returns {boolean}
 */
export function blocksSight(suppressor) {
  if (!castsUmbra(suppressor)) return false;
  return (suppressor.floor ?? TIER.DARK) <= TIER.SUPERNATURAL_DARK;
}

/* -------------------------------------------- */
/*  Eligibility                                 */
/* -------------------------------------------- */

/** Which emitters a suppressor is allowed to touch. DESIGN.md §3.3: GMs pick a preset. */
export const ELIGIBILITY_PRESETS = {
  /**
   * Darkness: blocks mundane light, and magical light of its own level or lower. Mundane darkness
   * (level 0) blocks nothing: an unlit cellar does not put out a torch. It still reduces the ambient.
   */
  darkness: (emitter, suppressor) =>
    (suppressor.level ?? 0) >= 1 &&
    (emitter.kind === "mundane" ||
      (emitter.kind === "magical" && emitter.level <= suppressor.level)),

  /** Blocks everything, ambient included. Not a PF1 effect; useful for testing. */
  total: () => true,

  /** Blocks nothing. Isolates the contest from eligibility when debugging. */
  none: () => false,
};

export function eligibilityFn(spec) {
  if (typeof spec === "function") return spec;
  const key = String(spec ?? "").replace(/^preset:/, "");
  return ELIGIBILITY_PRESETS[key] ?? ELIGIBILITY_PRESETS.darkness;
}

/**
 * Does this emitter strip a suppressor of its force where the two overlap? Only daylight. A
 * surviving higher-level light leaves the region standing and lights the ground it produced;
 * daylight takes the region away (`field.resolveRegions` cuts it).
 *
 * @param {object} emitter
 * @param {object} suppressor
 * @returns {boolean}
 */
export function breaks(emitter, suppressor) {
  return emitter.cancelsDarkness === true && emitter.level >= suppressor.level;
}

/**
 * May this suppressor put this emitter out entirely? Entitled to block it, and not annihilated by
 * it first. Used by §3.3.1's origin rule; shared so it cannot drift from the pointwise contest.
 *
 * @param {object} suppressor
 * @param {object} emitter
 * @returns {boolean}
 */
export function extinguishes(suppressor, emitter) {
  if (breaks(emitter, suppressor)) return false;
  return eligibilityFn(suppressor.eligibility)(emitter, suppressor);
}

/* -------------------------------------------- */
/*  Transforms                                  */
/* -------------------------------------------- */

/**
 * Apply a suppressor's effect to a brightness value. Defined on tiers, so it quantizes (Appendix B).
 * The floor constrains only `reduce`; `clamp` names its tier.
 */
export function applyTransform(B, transform, floor = TIER.DARK) {
  switch (transform?.op) {
    case "reduce":
      return reduceTiers(B, transform.steps ?? 1, floor);
    case "clamp":
      return clampToTier(B, transform.max ?? TIER.DIM);
    default:
      return B;
  }
}

/* -------------------------------------------- */
/*  Mutual annihilation (daylight)              */
/* -------------------------------------------- */

/**
 * Resolve *daylight*-style annihilation before the contest runs. A pre-pass: it decides what reaches
 * the contest. A canceller is spent only if it cancelled something.
 *
 * @param {object[]} emitters
 * @param {object[]} suppressors
 * @returns {{emitters: object[], suppressors: object[], negated: object[]}}
 */
function annihilate(emitters, suppressors) {
  const cancellers = emitters.filter((e) => e.cancelsDarkness);
  if (!cancellers.length || !suppressors.length) {
    return { emitters, suppressors, negated: [] };
  }

  const negated = new Set();
  const spent = new Set();

  for (const canceller of cancellers) {
    const victims = suppressors.filter((s) => s.level <= canceller.level);
    if (!victims.length) continue;
    for (const victim of victims) negated.add(victim);
    spent.add(canceller);
  }

  if (!negated.size) return { emitters, suppressors, negated: [] };

  return {
    emitters: emitters.filter((e) => !spent.has(e)),
    suppressors: suppressors.filter((s) => !negated.has(s)),
    negated: [...negated],
  };
}

/* -------------------------------------------- */
/*  The contest                                 */
/* -------------------------------------------- */

/**
 * @typedef {object} ContestResult
 * @property {number} B - Resolved brightness, 0..1
 * @property {number} baseline - What `B` would have been with no suppressor present
 * @property {object|null} winner - The strongest suppressor present, if any
 * @property {boolean} applied - Whether that suppressor changed the outcome
 * @property {object[]} negated - Suppressors struck out by a *daylight*-style canceller
 *   before the contest ran. Those emitters are removed too, so a region where the two
 *   overlap resolves as if neither spell had been cast.
 */

/**
 * Resolve emitters against suppressors at one place.
 *
 * `winner` and `applied` are separate: a darkness under a surviving level-3 light is the strongest
 * suppressor and may still change nothing. `applied` is `B < baseline`. Consumers of `winner`
 * (`resolveTier`'s floor, `vision/blindness`) gate on the resolved tier first.
 *
 * @param {{B: number, kind: string, level: number}[]} emitters - Each with the
 *   brightness it contributes *here*, already resolved by the caller
 * @param {{level: number, eligibility: any, transform: object}[]} suppressors
 * @returns {ContestResult}
 */
export function contest(allEmitters, allSuppressors) {
  const ambient = 0; // nothing reaching this place

  if (!allEmitters.length && !allSuppressors.length) {
    return { B: ambient, baseline: ambient, winner: null, applied: false, negated: [] };
  }

  // {@link stack}, over the original set: `baseline` is this place with no darkness anywhere.
  const brightest = (list) => stack(list);
  const baseline = brightest(allEmitters);

  // Daylight removes effects from play before the contest.
  const { emitters, suppressors, negated } = annihilate(allEmitters, allSuppressors);

  if (!suppressors.length) {
    return { B: brightest(emitters), baseline, winner: null, applied: false, negated };
  }

  // One winner, never a composition. Ties go to the first.
  const strongest = suppressors.reduce((best, s) => (s.level > best.level ? s : best));
  const isEligible = eligibilityFn(strongest.eligibility);

  // Blocked, over or ground (see the header). Equal-level magical light is blocked by the
  // `darkness` preset, so the suppressor prevails (§4.1).
  const over = [];
  const ground = [];
  for (const e of emitters) {
    if (isEligible(e, strongest)) continue;
    (e.kind === "ambient" ? ground : over).push(e);
  }

  // Step 2: the transform acts on the ground only.
  const B0 = applyTransform(brightest(ground), strongest.transform, strongest.floor ?? TIER.DARK);

  // Step 3: surviving light stacks over `B0`, a zone-less absolute entry. Skipped with nothing
  // over: `stack` would lift `B0 = 0` to Dark's ceiling.
  const B = over.length ? stack([{ B: B0 }, ...over]) : B0;

  return { B, baseline, winner: strongest, applied: B < baseline, negated };
}
