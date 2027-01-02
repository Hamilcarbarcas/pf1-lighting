/**
 * The precedence contest. DESIGN.md §4.1, §3.3.
 *
 * Pure rules: resolved emitters and suppressors in, what wins out. Shared by `evaluate()` (a point)
 * and `field()` (a cell).
 *
 * The highest spell level sets the threshold for piercing darkness. Each darkness is
 * evaluated against the same ambient light and the darkest independent result wins.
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

  // Daylight can restore ambient and mundane light after ordinary spells are tested.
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

/** Stable tie-breaker for attribution, including otherwise identical castings. */
export function compareBlockers(a, b) {
  if (a.level !== b.level) return b.level - a.level;
  if (a.id === b.id) return 0;
  return a.id < b.id ? -1 : 1;
}

export function strongestBlocker(suppressors) {
  return suppressors.reduce((a, b) => compareBlockers(a, b) <= 0 ? a : b);
}

/** Only magical darkness participates in the special Daylight interaction. */
export function magicalDarkness(s) {
  return s.level >= 1 && eligibilityFn(s.eligibility) === ELIGIBILITY_PRESETS.darkness;
}

/** Ordinary, level-zero reductions describe prevailing conditions. */
export function mundaneDarkness(s) {
  return (s.level ?? 0) === 0 && eligibilityFn(s.eligibility) === ELIGIBILITY_PRESETS.darkness;
}

export function countsAsDaylight(e) {
  return e.kind === "magical" && e.cancelsDarkness === true;
}

/** Low-light vision can extend perceived illumination but never a spell's area of effect. */
export function pierces(e, s) {
  return e.kind === "magical" && !countsAsDaylight(e) && e.inSpellArea !== false && e.level > s.level;
}

/** Paizo, Illuminating Darkness §§5–6. Also used when only ambient spill is being sampled. */
export function daylightNegates(emitters, blocker) {
  return magicalDarkness(blocker)
    && emitters.some((e) => countsAsDaylight(e) && e.inSpellArea !== false)
    && !emitters.some((e) => pierces(e, blocker));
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

/** Compare actual reductions before attributing equal results to the stronger spell. */
export function compareReductions(a, b, ambient) {
  return applyTransform(ambient, a.transform, a.floor) - applyTransform(ambient, b.transform, b.floor)
    || compareBlockers(a, b);
}

/* -------------------------------------------- */
/*  The contest                                 */
/* -------------------------------------------- */

/**
 * @typedef {object} ContestResult
 * @property {number} B - Resolved brightness, 0..1
 * @property {number} baseline - What `B` would have been with no suppressor present
 * @property {object|null} winner - The source determining the darkness tier, if any
 * @property {boolean} applied - Whether that suppressor changed the outcome
 * @property {object[]} negated - Darkness temporarily negated at this point by Daylight.
 */

/**
 * Resolve emitters against suppressors at one place.
 *
 * `winner` and `applied` are separate: a darkness under a surviving light may still change nothing. `applied` is `B < baseline`. Consumers of `winner`
 * (`resolveTier`'s floor, `vision/blindness`) gate on the resolved tier first.
 *
 * @param {{B: number, kind: string, level: number}[]} emitters - Each with the
 *   brightness it contributes *here*, already resolved by the caller
 * @param {{level: number, eligibility: any, transform: object}[]} suppressors
 * @param {object} [trace] Optional decisions for a single GM inspection.
 * @returns {ContestResult}
 */
export function contest(allEmitters, allSuppressors, trace = null) {
  const ambient = 0; // nothing reaching this place

  if (trace) trace.inputs = allEmitters;
  if (!allEmitters.length && !allSuppressors.length) {
    return { B: ambient, baseline: ambient, winner: null, applied: false, negated: [] };
  }

  // {@link stack}, over the original set: `baseline` is this place with no darkness anywhere.
  const baseline = stack(allEmitters);
  const negated = [];
  if (!allSuppressors.length) return { B: baseline, baseline, winner: null, applied: false, negated };

  const blocker = strongestBlocker(allSuppressors);
  if (trace) trace.blocker ??= blocker;
  if (daylightNegates(allEmitters, blocker)) {
    // The failed spells stay suppressed. Removing darkness first would relight them.
    const prevailing = allEmitters.filter((e) => e.kind !== "magical");
    const remaining = allSuppressors.filter((s) => !magicalDarkness(s));
    if (trace) {
      for (const e of allEmitters) {
        if (e.kind !== "magical") continue;
        trace.excluded.set(e, countsAsDaylight(e) && e.inSpellArea !== false ? "Spent" : "Suppressed");
      }
    }
    const result = contest(prevailing, remaining, trace);
    return { ...result, baseline, negated: allSuppressors.filter(magicalDarkness) };
  }

  const isEligible = eligibilityFn(blocker.eligibility);

  // Blocked, over or ground (see the header). Equal-level magical light is blocked by the
  // `darkness` preset, so the suppressor prevails (§4.1).
  const over = [];
  const ground = [];
  for (const e of allEmitters) {
    if (isEligible(e, blocker)) {
      trace?.excluded.set(e, "Suppressed");
      continue;
    }
    if (e.kind === "magical" && e.inSpellArea === false && magicalDarkness(blocker)) {
      trace?.excluded.set(e, "BeyondSpell");
      continue;
    }
    (e.kind === "ambient" ? ground : over).push(e);
  }

  // Heightening increases the threshold, not the number of steps. The source
  // determining the tier also supplies the floor and shadow properties.
  let base = stack(ground);
  let room = null;
  for (const s of allSuppressors) {
    if (mundaneDarkness(s) && (!room || compareReductions(s, room, base) < 0)) room = s;
  }
  let winner = mundaneDarkness(blocker) ? room : blocker;
  if (magicalDarkness(blocker)) {
    // Resolve the prevailing room once. Spells share that same starting point.
    if (room) {
      if (trace) trace.room = { source: room, before: base };
      base = applyTransform(base, room.transform, room.floor);
    }
    for (const s of allSuppressors) {
      if (s !== blocker && magicalDarkness(s) && compareReductions(s, winner, base) < 0) winner = s;
    }
  }
  let B0 = applyTransform(base, winner.transform, winner.floor);
  if (room && magicalDarkness(blocker) && B0 > base) {
    B0 = base;
    winner = room;
  }

  // Step 3: surviving light stacks over `B0`, a zone-less absolute entry. Skipped with nothing
  // over: `stack` would lift `B0 = 0` to Dark's ceiling.
  const inputs = over.length ? [{ B: B0 }, ...over] : null;
  if (trace) Object.assign(trace, { base, reduced: B0, inputs: inputs ?? [] });
  const B = inputs ? stack(inputs) : B0;

  return { B, baseline, winner, applied: B < baseline, negated };
}
