/**
 * The public API. DESIGN.md §11.
 *
 * Distinct from `game.pf1Lighting.*`, a debug surface that changes shape without notice. This half
 * is stable; {@link VERSION} moves on a breaking change.
 *
 * Scalar in, scalar out; array in, array out. Batch where possible — the field rebuilds when the
 * registry version moves, so ten calls can pay for ten rebuilds where one call with ten subjects
 * pays once. {@link perceive} is the exception: one record per (observer, observed) pair.
 */

import { MODULE_ID } from "./constants.mjs";
import { TIER, TIER_NAME } from "./model/tiers.mjs";
import { evaluate } from "./model/evaluate.mjs";
import { footprint, majorityPoints, majorityTier } from "./sample.mjs";
import * as perception from "./vision/perception.mjs";
import * as sceneConfig from "./ui/scene-config.mjs";
import * as companion from "./model/companion.mjs";
import { isItemLit } from "./model/carry.mjs";
import { resolve as resolveLightItem } from "./model/light-items.mjs";
import * as withheldRegions from "./withheld.mjs";
import * as revealedRegions from "./revealed.mjs";
import * as unexploredRegions from "./unexplored.mjs";
import * as attenuatedRegions from "./attenuated.mjs";
import { isPatched as umbraMaskPatched } from "./vision/umbra-mask.mjs";
import { hold as holdReadout } from "./ui/readout.mjs";

/**
 * Regions withheld from an observer's view. DESIGN.md §4.3.2.
 *
 * @remarks
 * `active()` is "the carve is installed", which it always is while this module is enabled: the
 * umbra-mask patch runs unconditionally at `init`, and no light-model setting turns another module's
 * carve off. A consumer that hides things on the assumption they are fogged gates on it.
 */
const withheld = Object.freeze({
  LAYERS: withheldRegions.LAYERS,
  // §4.3.5: `register(id, provider, {treatment: "obstructed"})`; present means supported.
  TREATMENTS: withheldRegions.TREATMENTS,
  register: withheldRegions.register,
  unregister: withheldRegions.unregister,
  invalidate: withheldRegions.invalidate,
  active: () => umbraMaskPatched(),
  get generation() {
    return withheldRegions.currentGeneration();
  },
});

/**
 * Regions revealed to an observer beyond its `los`. DESIGN.md §4.3.3.
 *
 * @remarks
 * Drawn into the light-perception and sight `.preview` graphics, so light decides what shows and
 * fog never explores them; paint counts them as seen ground. Same contract as {@link withheld}.
 */
const revealed = Object.freeze({
  LAYERS: revealedRegions.LAYERS,
  register: revealedRegions.register,
  unregister: revealedRegions.unregister,
  invalidate: revealedRegions.invalidate,
  active: () => umbraMaskPatched(),
  get generation() {
    return revealedRegions.currentGeneration();
  },
});

/**
 * Regions an observer sees that fog must not explore. DESIGN.md §4.3.4.
 *
 * @remarks
 * The observer's light perception and sight inside these regions are drawn into the `.preview`
 * graphics, which show but which fog's commit hides. Nothing else changes: light, paint, and
 * detection still treat them as seen. Same contract as {@link withheld}.
 */
const unexplored = Object.freeze({
  LAYERS: unexploredRegions.LAYERS,
  register: unexploredRegions.register,
  unregister: unexploredRegions.unregister,
  invalidate: unexploredRegions.invalidate,
  active: () => umbraMaskPatched(),
  get generation() {
    return unexploredRegions.currentGeneration();
  },
});

/**
 * Ground an observer sees, dimmed by another module's depth mesh. DESIGN.md §4.3.6.
 *
 * @remarks
 * Seen, not withheld: nothing is carved or kept from fog, and detection is unaffected. Caps are areas
 * never dimmed past a given depth; `invalidateCaps` redraws them without a vision refresh.
 */
const attenuated = Object.freeze({
  register: attenuatedRegions.register,
  unregister: attenuatedRegions.unregister,
  invalidate: attenuatedRegions.invalidate,
  invalidateCaps: attenuatedRegions.invalidateCaps,
  active: () => umbraMaskPatched(),
  get generation() {
    return attenuatedRegions.currentGeneration();
  },
});

/**
 * Breaking changes only: a removed function, a changed return shape, a changed meaning. Added
 * fields and new functions do not move it.
 */
export const VERSION = 1;

/** Fired after {@link setSceneTier} commits, and after any other write of the scene's tier. */
export const TIER_CHANGED_HOOK = `${MODULE_ID}.sceneTierChanged`;

/* -------------------------------------------- */
/*  Subjects                                    */
/* -------------------------------------------- */

const isArray = Array.isArray;
const many = (v) => (isArray(v) ? v : [v]);
const like = (input, results) => (isArray(input) ? results : results[0]);

/**
 * A placed `Token` from whatever a caller had to hand: `TokenDocument`, `Token`, or id.
 *
 * @remarks
 * Only the placeable carries `vision` and `_getVisionSourceData`, which the vision pipeline needs.
 */
function tokenOf(subject) {
  if (!subject) return null;
  if (subject instanceof CONFIG.Token.objectClass) return subject;
  if (subject.object && subject.documentName === "Token") return subject.object;
  if (typeof subject === "string") return canvas?.tokens?.get(subject) ?? null;
  return subject.center ? subject : null;
}

/**
 * A `{x, y, elevation}` from a token, a token document, or a point.
 *
 * @remarks
 * Elevation is carried but ignored by the model (§3.6); taken anyway so the signature survives
 * §3.6 changing.
 */
function pointOf(subject) {
  const token = tokenOf(subject);
  if (token?.center) {
    return {
      x: token.center.x,
      y: token.center.y,
      elevation: token.document?.elevation ?? 0,
    };
  }
  if (Number.isFinite(subject?.x) && Number.isFinite(subject?.y)) {
    return { x: subject.x, y: subject.y, elevation: subject.elevation ?? 0 };
  }
  return null;
}

/* -------------------------------------------- */
/*  Sampling                                    */
/* -------------------------------------------- */

/**
 * How a subject that occupies more than a point resolves to one tier. DESIGN.md §11.3.
 *
 * @remarks
 * `center` is shared with grid cells (2026-08-28), so a token and its square always agree, and
 * both match the readout.
 *
 * `min`/`max` are opt-in, for the asymmetric stealth case: a creature hides in the darkest square
 * it occupies and is spotted by the brightest. No `average` — averaging tiers and re-thresholding
 * matches no rule in the game.
 *
 * `majority` is the default for tokens (§11.3.1): the highest tier more than half of a token's
 * sample points reach. Attacks, stealth, the readout, and the light-level target all read it.
 */
const SAMPLE = Object.freeze({ CENTER: "center", MIN: "min", MAX: "max", MAJORITY: "majority" });

/** The points one subject resolves to, under `sample`. */
function pointsFor(subject, sample) {
  if (sample === SAMPLE.CENTER) {
    const point = pointOf(subject);
    return point ? [point] : [];
  }
  const token = tokenOf(subject);
  if (!token?.document) {
    const point = pointOf(subject);
    return point ? [point] : [];
  }
  const points = sample === SAMPLE.MAJORITY ? majorityPoints(token) : footprint(token);
  return points.length ? points : [pointOf(token)].filter(Boolean);
}

/** Fold several sampled tiers into the one the caller asked for. */
function fold(tiers, sample) {
  if (!tiers.length) return TIER.DARK;
  if (sample === SAMPLE.MIN) return Math.min(...tiers);
  if (sample === SAMPLE.MAX) return Math.max(...tiers);
  if (sample === SAMPLE.MAJORITY) return majorityTier(tiers);
  return tiers[0];
}

/* -------------------------------------------- */
/*  Vision sources                              */
/* -------------------------------------------- */

/**
 * A usable `PointVisionSource` for a token, building a throwaway one if the canvas has none.
 *
 * @remarks
 * `token.vision` is `undefined` for every token the user neither owns nor controls
 * (`placeables/token.mjs:868-880`) — exactly the interesting observers for a stealth check.
 *
 * Building one is safe because registration is separate: core does `new
 * CONFIG.Canvas.visionSourceClass(...)`, `initialize(...)`, then `add()` (`token.mjs:884-892`), and
 * only `add()` reaches `canvas.effects.visionSources`. Skipping it leaves nothing to clean up
 * beyond the object.
 *
 * Blinded states are copied first, as core does: `isBlinded` gates `basicSight` and
 * `lightPerception`, and a source without them reports a blinded creature as sighted.
 *
 * Costs a polygon sweep, the expensive operation in this module (§9.6) — once per die roll, not on
 * a movement hook. A cache would go stale on the first wall.
 *
 * @param {Token} token
 * @returns {{source: object|null, dispose: () => void}}
 */
function visionSourceFor(token) {
  const live = token?.vision;
  if (live) return { source: live, dispose: () => {} };

  const cls = CONFIG.Canvas.visionSourceClass;
  if (!cls || !token?._getVisionSourceData) return { source: null, dispose: () => {} };

  let source = null;
  try {
    source = new cls({ sourceId: `${MODULE_ID}.probe.${token.id}`, object: token });
    const blinded = token._getVisionBlindedStates?.() ?? {};
    for (const state in blinded) source.blinded[state] = blinded[state];
    source.initialize(token._getVisionSourceData());
  } catch (error) {
    console.error(`${MODULE_ID} | could not build a vision source for ${token?.name}`, error);
    try {
      source?.destroy?.();
    } catch {
      /* already gone */
    }
    return { source: null, dispose: () => {} };
  }

  return {
    source,
    dispose: () => {
      try {
        source.destroy?.();
      } catch {
        /* PIXI teardown, nothing to salvage */
      }
    },
  };
}

/* -------------------------------------------- */
/*  Brightness                                  */
/* -------------------------------------------- */

/**
 * The light tier at one or more points.
 *
 * @remarks
 * `observer` selects between two different questions, not a default and a refinement. Omitted:
 * god's eye — the model's own tier, what a GM sees, what the readout reports. Given a token:
 * clamped by any umbra between token and point (§4.3), so a lit room seen through a darkness
 * reports the darkness's tier.
 *
 * @param {object|object[]} points - `{x, y, elevation?}`, a Token, or a TokenDocument
 * @param {object} [options]
 * @param {Token|TokenDocument|null} [options.observer]
 * @returns {number|number[]} A {@link TIER} value per input
 */
export function brightnessAt(points, { observer = null } = {}) {
  const list = many(points);
  const obs = observer ? visionSourceFor(tokenOf(observer)) : null;
  try {
    const out = list.map((subject) => {
      const point = pointOf(subject);
      if (!point) return TIER.DARK;
      if (!obs?.source) return evaluate(point).tier;
      return perception.withObserver(obs.source, () =>
        perception.perceivedTier(point, obs.source)
      );
    });
    return like(points, out);
  } finally {
    obs?.dispose();
  }
}

/**
 * The light tier a token is standing in.
 *
 * @param {Token|TokenDocument|(Token|TokenDocument)[]} tokens
 * @param {object} [options]
 * @param {Token|TokenDocument|null} [options.observer]
 * @param {"majority"|"center"|"min"|"max"} [options.sample="majority"] - See {@link SAMPLE}
 * @returns {number|number[]}
 */
export function brightnessOf(tokens, { observer = null, sample = SAMPLE.MAJORITY } = {}) {
  const list = many(tokens);
  const obs = observer ? visionSourceFor(tokenOf(observer)) : null;
  try {
    const out = list.map((subject) => {
      const points = pointsFor(subject, sample);
      if (!points.length) return TIER.DARK;
      const tiers = points.map((point) =>
        obs?.source
          ? perception.withObserver(obs.source, () =>
              perception.perceivedTier(point, obs.source)
            )
          : evaluate(point).tier
      );
      return fold(tiers, sample);
    });
    return like(tokens, out);
  } finally {
    obs?.dispose();
  }
}

/**
 * The light tier of the grid space containing a point.
 *
 * @remarks
 * The space's centre, the same rule a token gets, so the two cannot disagree. A separate function
 * rather than caller-side snapping keeps that rule in one place.
 *
 * @param {object|object[]} points
 * @param {object} [options]
 * @param {Token|TokenDocument|null} [options.observer]
 * @returns {number|number[]}
 */
export function brightnessInSquare(points, { observer = null } = {}) {
  const list = many(points);
  const centres = list.map((subject) => {
    const point = pointOf(subject);
    if (!point || !canvas?.grid) return point;
    const centre = canvas.grid.getCenterPoint(point);
    return { x: centre.x, y: centre.y, elevation: point.elevation };
  });
  const out = brightnessAt(centres, { observer });
  return like(points, many(out));
}

/* -------------------------------------------- */
/*  Perception                                  */
/* -------------------------------------------- */

/**
 * Detection modes that do not consult light at all.
 *
 * @remarks
 * The field a stealth pass branches on: for these observers the tier is irrelevant, so a hider in
 * pitch darkness is no better off than one in daylight. Keyed by mode id because nothing on a
 * `DetectionMode` declares it — PF1 puts darkvision on `basicSight`, and blindsight rides the same
 * mode (`pf1/module/documents/token.mjs:205-213`).
 *
 * Unregistered ids answer `null`, not `false`, separating "ignores light" from "unknown here".
 * {@link registerLightIndependentMode} adds one.
 */
const LIGHT_INDEPENDENT = new Set(["basicSight", "blindSight", "feelTremor"]);
const LIGHT_DEPENDENT = new Set(["lightPerception", "seeInvisibility", "visionLight"]);

/** Teach {@link perceive} that a mode ignores light. */
export function registerLightIndependentMode(id) {
  if (id) LIGHT_INDEPENDENT.add(id);
  return [...LIGHT_INDEPENDENT];
}

function lightIndependenceOf(id) {
  if (!id) return null;
  if (LIGHT_INDEPENDENT.has(id)) return true;
  if (LIGHT_DEPENDENT.has(id)) return false;
  return null;
}

/**
 * Every detection mode that can see `observed` from `source`, in core's own order.
 *
 * @remarks
 * Not a reimplementation. `CanvasVisibility#testVisibility` short-circuits on the first mode
 * returning true (`groups/visibility.mjs:735-792`) and yields a boolean, but every mode has a
 * public per-mode entry point and its argument comes from a callable method — so the same loop
 * without the short circuit keeps every rule inside core's mode instances. That is what composes
 * with PF1's replaced `seeInvisibility` and `limits`' wrap of `_testPoint`; a hand-written
 * range-and-light test would drop both silently.
 *
 * Three details, each of which changes an answer:
 *
 * - A vision-granting light is a fourth route, tested before any mode
 *   (`visibility.mjs:745-749`). No mode id, no observer — `lightSource.testVisibility` takes only
 *   the config — so it reveals to everyone equally. Reported as `"visionLight"`.
 * - `isBlinded` gates `basicSight` and `lightPerception` but not the special modes; a blinded
 *   creature still feels tremors.
 * - `testVisibility` mutates the target, assigning `object.detectionFilter` when a special mode
 *   wins (`visibility.mjs:788`). Saved and restored here, or a probe leaves a rendering artefact
 *   on an unexamined token.
 */
function modesSeeing(source, observed, point, { tolerance } = {}) {
  const found = [];
  const visibility = canvas?.visibility;
  if (!visibility?._createVisibilityTestConfig) return found;

  // `tolerance` undefined keeps core's own default (2 px); `perceive` and `perceivedAlong` pass a
  // token's own (a quarter of its smaller side), as `Token#isVisible` does.
  // An array: v14 reads `points.at(0)` for the test elevation.
  const config = visibility._createVisibilityTestConfig([point], { object: observed, tolerance });
  const modes = CONFIG.Canvas.detectionModes ?? {};
  const doc = source?.object?.document;

  const savedFilter = observed?.detectionFilter;
  try {
    for (const lightSource of canvas?.effects?.lightSources?.values() ?? []) {
      if (!lightSource.data?.vision || !lightSource.active) continue;
      if (lightSource.testVisibility?.(config) === true) {
        found.push("visionLight");
        break;
      }
    }

    if (source && doc) {
      // Keyed by id on v14 (`common/documents/token.mjs:102`); `vision/senses.mjs` keys PF1's array.
      const run = (id) => {
        const mode = doc.detectionModes?.[id];
        if (!mode || !mode.enabled) return;
        const impl = modes[id];
        if (!impl) return;
        const seen = perception.withObserver(source, () =>
          impl.testVisibility(source, mode, config)
        );
        if (seen === true) found.push(id);
      };

      if (!source.isBlinded) {
        run("basicSight");
        run("lightPerception");
      }
      if (observed instanceof CONFIG.Token.objectClass) {
        for (const id of Object.keys(doc.detectionModes ?? {})) {
          if (id === "basicSight" || id === "lightPerception") continue;
          run(id);
        }
      }
    }
  } finally {
    if (observed) observed.detectionFilter = savedFilter;
  }

  return found;
}

/**
 * What one observer can tell about one target.
 *
 * @remarks
 * One record per pair — the one departure from scalar-in, scalar-out, since a matrix has no scalar
 * shape. Each record names both ends, so a flat list stays unambiguous. Two scalar arguments give
 * a single record, not an array of one.
 *
 * `distance` is bundled because every consumer recomputes it; a Perception DC rises with it.
 * `losBlocked` likewise — hidden behind a wall and hidden by darkness need different rulings, and
 * `visible: false` cannot separate them.
 *
 * Costs a polygon sweep per observer with no live vision source ({@link visionSourceFor}).
 *
 * @param {Token|TokenDocument|(Token|TokenDocument)[]} observers
 * @param {Token|TokenDocument|(Token|TokenDocument)[]} observed
 * @param {object} [options]
 * @param {"majority"|"center"|"min"|"max"} [options.sample="majority"]
 * @param {boolean} [options.lean=false] - Skip `distance` and `losBlocked` (both null), for a caller
 *   asking about many tokens at once that needs neither.
 * @param {(reasons: string[]) => boolean} [options.needTier] - Called with each record's `reasons`;
 *   false skips the light sampling (`tier` and `tierName` null), as when a light-independent mode
 *   already sees the target.
 * @returns {object|object[]}
 */
export function perceive(observers, observed, { sample = SAMPLE.MAJORITY, lean = false, needTier } = {}) {
  const obsList = many(observers).map(tokenOf).filter(Boolean);
  const targetList = many(observed).map(tokenOf).filter(Boolean);
  const out = [];

  for (const observer of obsList) {
    const { source, dispose } = visionSourceFor(observer);
    try {
      for (const target of targetList) {
        out.push(record(observer, source, target, sample, { lean, needTier }));
      }
    } finally {
      dispose();
    }
  }

  const single = !isArray(observers) && !isArray(observed);
  return single ? (out[0] ?? null) : out;
}

/** Grid distance between two points in scene units, or `null` when either is missing. */
function distanceBetween(from, to) {
  if (!from || !to) return null;
  return (
    canvas?.grid?.measurePath?.([from, to])?.distance ??
    Math.hypot(to.x - from.x, to.y - from.y) / (canvas?.dimensions?.distancePixels ?? 1)
  );
}

function record(observer, source, target, sample, { lean = false, needTier } = {}) {
  const point = pointOf(target);
  // Core's own tolerance for a token (`Token#isVisible`): a quarter of its smaller side, so `visible`
  // agrees with whether the token is drawn. Points stay core's 2 px.
  const size = Math.min(target?.w ?? 0, target?.h ?? 0);
  const tolerance = size > 0 ? size / 4 : undefined;
  const reasons = point ? modesSeeing(source, target, point, { tolerance }) : [];
  const reason = reasons[0] ?? null;

  const wantTier = typeof needTier !== "function" || needTier(reasons) !== false;
  const tier = !wantTier ? null : point
    ? fold(
        pointsFor(target, sample).map((p) =>
          source
            ? perception.withObserver(source, () => perception.perceivedTier(p, source))
            : evaluate(p).tier
        ),
        sample
      )
    : TIER.DARK;

  const from = pointOf(observer);
  const distance = lean ? null : distanceBetween(from, point);

  return {
    observer,
    observed: target,
    visible: reasons.length > 0,
    reason,
    reasons,
    tier,
    tierName: tier === null ? null : TIER_NAME[tier],
    lightIndependent: lightIndependenceOf(reason),
    blinded: source?.isBlinded === true,
    distance: distance === null ? null : +distance.toFixed(2),
    losBlocked: !lean && from && point ? sightBlocked(source, from, point, target) : null,
    // No live vision source: the canvas is not drawing for this observer, so the answer came from
    // a source built for the question. The expensive path.
    ephemeral: !observer?.vision,
  };
}

/**
 * Whether walls (or surfaces) stand between an observer and a point.
 *
 * @remarks
 * Through core's own detection test when there is a vision source, so the levels the ray crosses
 * and the surfaces between them count (`detection-mode.mjs:211`), as they do for every detection
 * mode. Without one, a plain sweep test on the viewed level from the observer's position.
 *
 * @param {PointVisionSource|null} source
 * @param {{x: number, y: number, elevation: number}} from
 * @param {{x: number, y: number, elevation: number}} point
 * @param {Token|object} target
 * @returns {boolean}
 */
function sightBlocked(source, from, point, target) {
  if (source?.level) {
    const level = canvas.scene?.levels?.get(tokenOf(target)?.document?.level) ?? source.level;
    const test = { point: { x: point.x, y: point.y, elevation: point.elevation ?? 0 }, level };
    return foundry.canvas.perception.DetectionMode._testCollision(source, test, { type: "sight" }) === true;
  }
  return CONFIG.Canvas.polygonBackends.sight.testCollision(from, point, { type: "sight", mode: "any" }) === true;
}

/**
 * Who can see this token, and how. The stealth call.
 *
 * @remarks
 * One field build and one sweep per candidate, rather than N calls paying for both each time.
 * `observers` defaults to every other token on the scene with sight enabled; narrowing it is the
 * caller's, since which NPCs are entitled to notice is a table question.
 *
 * Sorted seers first, brightest perception first within that — the next step is almost always to
 * partition the list.
 *
 * @param {Token|TokenDocument} observed
 * @param {object} [options]
 * @param {(Token|TokenDocument)[]} [options.observers]
 * @param {"majority"|"center"|"min"|"max"} [options.sample="majority"] - See {@link SAMPLE}
 * @returns {object[]}
 */
export function perceivedBy(observed, { observers, sample = SAMPLE.MAJORITY } = {}) {
  const target = tokenOf(observed);
  if (!target) return [];

  const candidates = (observers ? many(observers).map(tokenOf) : canvas?.tokens?.placeables ?? [])
    .filter(Boolean)
    .filter((token) => token !== target && token.document?.sight?.enabled !== false);

  const results = perceive(candidates, target, { sample });
  return many(results).sort(
    (a, b) => Number(b.visible) - Number(a.visible) || b.tier - a.tier
  );
}

/**
 * Which points of a path each observer could have seen the token at. Stealth's call for a move.
 *
 * @remarks
 * {@link perceivedBy} answers for where the token stands now. A stealth check also asks about the
 * path it took to get there, so this tests every point with **one** vision source per observer —
 * the sweep is the expensive part (§9.6), and the points cost only a containment test each.
 *
 * Each point is where the token's centre was. Detection modes still get the token itself as the
 * object, so its current statuses (invisible) decide as they would on the canvas. The tolerance is
 * core's own for a token, a quarter of its smaller side (`Token#isVisible`), so a point counts as
 * seen exactly when the token standing there would have been drawn.
 *
 * `tier` is the `"majority"` reading (§11.3.1) of the token standing at each point: the token's own
 * majority points, shifted from where it stands now to the point.
 *
 * Observers default to every other token on the scene with sight enabled, as in
 * {@link perceivedBy}. Records come back with observers that saw any point first.
 *
 * @param {Token|TokenDocument} observed
 * @param {{x: number, y: number, elevation?: number}[]} points - Token centres along the path.
 *   A point without `elevation` takes the token's current one.
 * @param {object} [options]
 * @param {(Token|TokenDocument)[]} [options.observers]
 * @returns {{observer: Token, observed: Token, samples: object[], seen: number[], blinded: boolean,
 *   ephemeral: boolean}[]}
 */
export function perceivedAlong(observed, points, { observers } = {}) {
  const target = tokenOf(observed);
  if (!target) return [];

  const ownElevation = target.document?.elevation ?? 0;
  const path = (points ?? []).map((p) =>
    Number.isFinite(p?.x) && Number.isFinite(p?.y)
      ? { x: p.x, y: p.y, elevation: Number.isFinite(p.elevation) ? p.elevation : ownElevation }
      : null
  );
  const size = Math.min(target.w ?? 0, target.h ?? 0);
  const tolerance = size > 0 ? size / 4 : undefined;

  // The majority points as offsets from the token's centre, re-placed at each path point.
  const centre = target.center;
  const offsets = centre ? majorityPoints(target).map((p) => ({ dx: p.x - centre.x, dy: p.y - centre.y })) : [];
  if (!offsets.length) offsets.push({ dx: 0, dy: 0 });

  const candidates = (observers ? many(observers).map(tokenOf) : canvas?.tokens?.placeables ?? [])
    .filter(Boolean)
    .filter((token) => token !== target && token.document?.sight?.enabled !== false);

  const out = [];
  for (const observer of candidates) {
    const { source, dispose } = visionSourceFor(observer);
    try {
      const from = pointOf(observer);
      const tierAt = (p) =>
        source ? perception.withObserver(source, () => perception.perceivedTier(p, source)) : evaluate(p).tier;
      const samples = path.map((point, index) => {
        if (!point) return { index, point: null, visible: false, reason: null, reasons: [], tier: TIER.DARK, distance: null };
        const reasons = modesSeeing(source, target, point, { tolerance });
        const tier = majorityTier(
          offsets.map((o) => tierAt({ x: point.x + o.dx, y: point.y + o.dy, elevation: point.elevation }))
        );
        const distance = distanceBetween(from, point);
        return {
          index,
          point,
          visible: reasons.length > 0,
          reason: reasons[0] ?? null,
          reasons,
          tier,
          distance: distance === null ? null : +distance.toFixed(2),
        };
      });
      out.push({
        observer,
        observed: target,
        samples,
        seen: samples.filter((s) => s.visible).map((s) => s.index),
        blinded: source?.isBlinded === true,
        ephemeral: !observer?.vision,
      });
    } finally {
      dispose();
    }
  }

  return out.sort((a, b) => Number(b.seen.length > 0) - Number(a.seen.length > 0));
}

/* -------------------------------------------- */
/*  The scene                                   */
/* -------------------------------------------- */

/**
 * The scene's own light level, as a tier.
 *
 * @remarks
 * From `flags.pf1-lighting.tier` where the scene was set through this module, otherwise the
 * nearest rung to its stored darkness (§10.5.1). Both answer the same question; callers need not
 * tell them apart.
 */
export function sceneTier(scene = canvas?.scene) {
  const stored = sceneConfig.tierOf(scene);
  if (stored !== null) return stored;
  return sceneConfig.nearestTier(scene);
}

/**
 * Set the scene's light level. GM only, and **refused on a darkness-locked scene**.
 *
 * @remarks
 * Reuses core's darkness-level lock, which already carries this meaning (2026-08-28, §10.5.2):
 * `Scene#_preUpdate` silently deletes `environment.darknessLevel` from a locked scene's update
 * (`documents/scene.mjs:416-419`), so writing anyway reports success and changes nothing. Checked
 * up front instead; returns `null`.
 *
 * Also the natural filter for a time-of-day driver, with one consequence: the lock means frozen,
 * not merely not-clock-driven. A locked dungeon resists the GM's dropdown too. Hand-settable but
 * clock-ignored would need a second flag; none exists.
 *
 * @param {number} tier - A {@link TIER} value the ambient can hold
 * @param {Scene} [scene=canvas.scene]
 * @returns {Promise<number|null>} The tier set, or null if nothing was written
 */
export function setSceneTier(tier, scene = canvas?.scene) {
  return sceneConfig.setSceneTier(tier, scene);
}

/**
 * The flat scene update {@link setSceneTier} would write, for a caller writing it itself.
 *
 * @remarks
 * For folding a tier into another update (a scene's activation) or sending it with update options.
 * Both fields or neither — the flag is the source of truth and the darkness level is derived from the
 * tier table (§10.5.1). **Does not check the darkness lock**; on a locked scene core silently drops
 * the darkness half, so check `scene.environment.darknessLock` first.
 *
 * @param {number} tier - A {@link TIER} value the ambient can hold
 * @returns {object|null} `{"flags.pf1-lighting.tier", "environment.darknessLevel"}`, or null
 */
export function sceneTierUpdate(tier) {
  return sceneConfig.sceneTierUpdate(tier);
}

/* -------------------------------------------- */
/*  Light effects                               */
/* -------------------------------------------- */

/**
 * Ephemeral light and darkness that follows what it was cast on. DESIGN.md §12.
 *
 * @remarks
 * The whole surface is asynchronous and GM-relayed (§12.5), so every mutator returns a promise and
 * reports refusal rather than throwing: `apply` answers `null` when nothing was applied, and the two
 * removers answer how many records came off. A caller is never left believing a write happened.
 *
 * **Ownership decides.** A request is honoured for an anchor the caller owns — which for a token
 * means its actor's ownership — and refused otherwise, with the GM-side check being the one that
 * counts. Applying to a token the caller does not own is a GM's decision, not an API call (§12.5.1).
 *
 * `place` is here rather than under a separate heading because it answers the question callers ask
 * next, and it is deliberately a different verb: it creates a real `AmbientLight` owned by the scene
 * from then on, where `apply` attaches something ephemeral to a thing.
 */
const lights = Object.freeze({
  apply: companion.apply,
  clear: companion.clear,
  clearAll: companion.clearAll,
  list: companion.list,
  place: companion.place,
  // Added 2026-12-01 for astora-mod's improvised weapons (a torch's fire); feature-detect with
  // `api.lights.isLit !== undefined`.
  isLit: isItemLit,
  isLightItem: (item) => !!resolveLightItem(item),
});

/* -------------------------------------------- */

/** @type {object|null} Built once; both addresses hand back the same object. */
let surface = null;

/**
 * The frozen object handed to consumers.
 *
 * @remarks
 * Memoised: published at two addresses, which must not drift.
 * `game.modules.get("pf1-lighting").api` is Foundry's convention and what other modules should
 * use. `game.pf1Lighting.api` is a console alias for the same object, since `pf1-lighting.api` is
 * not typeable — the hyphen parses as a minus sign.
 */
export function build() {
  return (surface ??= Object.freeze({
    version: VERSION,
    TIER: Object.freeze({ ...TIER }),
    tierName: (tier) => TIER_NAME[tier] ?? null,
    SAMPLE,
    TIER_CHANGED_HOOK,

    brightnessAt,
    brightnessOf,
    brightnessInSquare,

    perceive,
    perceivedBy,
    // §11.4.2. Added 2026-11-09 for astora-mod's stealth; feature-detect with
    // `api.perceivedAlong !== undefined`.
    perceivedAlong,
    registerLightIndependentMode,

    sceneTier,
    setSceneTier,
    // Added 2026-09-24 for astora-mod's daylight driver; `VERSION` unchanged.
    sceneTierUpdate,

    // §12. Added, not changed, so `VERSION` does not move — a consumer feature-detects with
    // `api.lights !== undefined` rather than on the version.
    lights,

    // §4.3.2. Added 2026-10-05 for astora-mod's wall umbras; feature-detect with
    // `api.withheld !== undefined`.
    withheld,

    // §4.3.3. Added 2026-10-08 for astora-mod's tile reveals; feature-detect with
    // `api.revealed !== undefined`.
    revealed,

    // §4.3.4. Added 2026-10-08 for astora-mod's roofs seen from above; feature-detect with
    // `api.unexplored !== undefined`.
    unexplored,

    // §4.3.6. Added 2026-11-21 for astora-mod's tapered fog; feature-detect with
    // `api.attenuated !== undefined`.
    attenuated,

    // §11.9. Added 2026-11-17 for astora-mod's teleport crosshair; feature-detect with
    // `api.holdReadout !== undefined`. Returns a release function.
    holdReadout,
  }));
}

/**
 * Publish at the address other modules will actually look at.
 *
 * @remarks
 * At `init`, and the timing is the point. `game.pf1Lighting` is assigned in `ready`, too late: a
 * consumer's own `ready` hook races it on registration order, making the API's existence depend on
 * module load order. Set here, `.api` is visible to every consumer's `setup` and `ready` alike.
 *
 * {@link build} touches neither canvas nor settings — function references and frozen constants
 * only — so `init` is not too early.
 */
export function publish() {
  const mod = game.modules?.get(MODULE_ID);
  if (mod) mod.api = build();
  return mod?.api ?? null;
}
