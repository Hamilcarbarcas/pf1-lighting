/**
 * The emitter / suppressor registry. DESIGN.md §8.2 step 1.
 *
 * A resolved snapshot of everything on the scene affecting light level, between Foundry's source
 * collections and the model: `evaluate()` runs on mousemove (§9.1) and `field()` needs the same
 * data per cell. Rebuilt lazily on a dirty flag, which coalesces hook bursts without a debounce.
 * Invalidation is wholesale; every entry carries an id, so per-entry invalidation can come later
 * (§8.3).
 */

import { MODULE_ID, isSynthetic } from "../constants.mjs";
import { baseRadiusOf, brightnessAt, contributionAt, emissionOf, ZONE } from "./ramp.mjs";
import { intersection } from "../geometry.mjs";
import { breaks, DEFAULT_EMITTER, DEFAULT_SUPPRESSOR, extinguishes } from "./contest.mjs";
import { TIER, tierCeiling, tierFromDarkness } from "./tiers.mjs";
import { ambientTierAt } from "./areas.mjs";
import * as sunken from "./sunken.mjs";

/* -------------------------------------------- */
/*  Entries                                     */
/* -------------------------------------------- */

/**
 * One resolved source. Config and emission are read once per rebuild; geometry is derived lazily,
 * most entries never being asked for their polygon.
 */
class Entry {
  constructor(source, config) {
    this.source = source;
    this.id = source.sourceId;
    Object.assign(this, config);
  }

  /** @type {PIXI.Polygon|undefined} The shape the cached path was derived from. */
  #shapeRef;

  /** @type {{X: number, Y: number}[]|null} */
  #path = null;

  /** The source's outline, unclipped: the render clip lives in `RENDER_SHAPE` (§6.2.4). */
  get shape() {
    return this.source.shape ?? null;
  }

  /**
   * This entry's outline as a Clipper path, cached on `source.shape` identity: `_createShapes`
   * builds a fresh polygon on every geometry change.
   *
   * @param {number} scale - Clipper scaling factor; must match whatever consumes it
   * @returns {{X: number, Y: number}[]|null}
   */
  path(scale) {
    const shape = this.shape;
    if (!shape?.points?.length) return null;
    if (this.#path && this.#shapeRef === shape && this.#pathScale === scale) return this.#path;

    const pts = shape.points;
    const path = new Array(pts.length / 2);
    for (let i = 0, j = 0; i < pts.length; i += 2, j++) {
      path[j] = { X: Math.round(pts[i] * scale), Y: Math.round(pts[i + 1] * scale) };
    }

    this.#shapeRef = shape;
    this.#pathScale = scale;
    return (this.#path = path);
  }

  /** @type {number|undefined} */
  #pathScale;

  /** @type {PIXI.Polygon|undefined} The shape the cached bounds were derived from. */
  #boundsRef;

  /** @type {{minX: number, minY: number, maxX: number, maxY: number}|null} */
  #bounds = null;

  /**
   * This entry's axis-aligned extent, cached on `shape` identity. From `points`, since a bare
   * `PIXI.Polygon` has no `bounds`.
   *
   * @returns {{minX: number, minY: number, maxX: number, maxY: number}|null}
   */
  bounds() {
    const shape = this.shape;
    const pts = shape?.points;
    if (!pts?.length) return null;
    if (this.#bounds && this.#boundsRef === shape) return this.#bounds;

    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (let i = 0; i < pts.length; i += 2) {
      if (pts[i] < minX) minX = pts[i];
      if (pts[i] > maxX) maxX = pts[i];
      if (pts[i + 1] < minY) minY = pts[i + 1];
      if (pts[i + 1] > maxY) maxY = pts[i + 1];
    }

    this.#boundsRef = shape;
    return (this.#bounds = { minX, minY, maxX, maxY });
  }

  /**
   * Does this source cover a point? `source.testPoint()` (`base-effect-source.mjs:343-345`) written
   * out, with an exact cached bounds test first: `emittersAt` asks every emitter about every point,
   * and these rings are wall sweeps of hundreds of vertices.
   */
  contains(point) {
    const box = this.bounds();
    if (!box) return false;
    if (point.x < box.minX || point.x > box.maxX) return false;
    if (point.y < box.minY || point.y > box.maxY) return false;
    return this.shape.contains(point.x, point.y) === true;
  }
}

/**
 * Ambient brightness right now, read live: darkness transitions animate without a document update.
 *
 * @returns {number} 0..1
 */
export function ambientBrightness(point) {
  return tierCeiling(ambientTier(point));
}

/**
 * The ambient tier, the base of every additive sum in §3.2.1. Read live, through the §7.0 darkness
 * table the renderer paints from. A point applies §10.7 areas; omit it for the scene's tier.
 *
 * @param {{x: number, y: number}} [point]
 */
export function ambientTier(point) {
  const darkness =
    canvas?.environment?.darknessLevel ?? canvas?.scene?.environment?.darknessLevel ?? 0;
  return ambientTierAt(point, tierFromDarkness(darkness));
}

/* -------------------------------------------- */
/*  Low-light vision on the ambient (§4.4c)     */
/* -------------------------------------------- */

/**
 * @type {(() => boolean)|null}
 *
 * Injected, so `model/` never imports from `vision/`.
 */
let lowLightProbe = null;

export function setLowLightProbe(fn) {
  lowLightProbe = typeof fn === "function" ? fn : null;
}

/** Is PF1's low-light multiplier in play for this client? See `vision/llv.isActive`. */
export const lowLightActive = () => lowLightProbe?.() === true;

/**
 * Ambient dim light as a low-light observer reads it. DESIGN.md §4.4c.
 *
 * > Characters with low-light vision can see outdoors on a moonlit night as well as they can during
 * > the day.
 *
 * CRB *Vision and Light*; PF1's own text lacks this sentence, so it is a reading.
 *
 * Ambient only: a torch's dim ring is already doubled by PF1's multiplier (§4.4). Display-time
 * only: applied to a resolved tier, never to a base a band sums from or a suppressor transforms.
 * Universal, fog and smoke included.
 *
 * @param {number} tier - A resolved {@link TIER} value
 * @returns {number} The same tier, or Normal where it was ambient Dim
 */
export const lowLightAmbient = (tier) =>
  tier === TIER.DIM && lowLightActive() ? TIER.NORMAL : tier;

/** An emitter: contributes brightness. */
class EmitterEntry extends Entry {
  /**
   * Which zone of this emitter a point falls in (§3.2.1). Not a number: only `contest.stack` can
   * resolve a band.
   *
   * @param {{x: number, y: number, elevation?: number}} [point]
   * @param {object} [emission]  Another emission to read, as on sunken ground (§3.6.1)
   * @returns {{zone: number, tier?: number, steps?: number, cap?: number}}
   */
  contributionAt(point, emission = this.emission) {
    // Global light: a set level, no origin or band, read live.
    if (this.isGlobal) return { zone: ZONE.INNER, tier: ambientTier(point) };
    const distance = Math.hypot(point.x - this.source.x, point.y - this.source.y);
    return contributionAt(distance, emission);
  }

  /**
   * Brightness contributed at a point over unlit ground: a lower bound, for readouts.
   *
   * @param {{x: number, y: number, elevation?: number}} [point]
   * @param {number} [base] - The prevailing tier to raise from
   * @param {object} [emission]  As {@link contributionAt}
   * @returns {number} 0..1
   */
  brightnessAt(point, base = TIER.DARK, emission = this.emission) {
    if (this.isGlobal) return ambientBrightness(point);
    const distance = Math.hypot(point.x - this.source.x, point.y - this.source.y);
    return brightnessAt(distance, emission, base);
  }

  /* ------------------------------------------ */
  /*  Cancellation reach (§4.1.2, §4.4a)        */
  /* ------------------------------------------ */

  /**
   * Authored radius, unmultiplied: how far this emitter cancels darkness (§4.4a). `Infinity` with no
   * document, falling back to the source's shape.
   */
  get cancelRadius() {
    if (this.#cancelRadius === undefined) this.#cancelRadius = baseRadiusOf(this.source) ?? Infinity;
    return this.#cancelRadius;
  }

  /** @type {number|undefined} */
  #cancelRadius;

  /**
   * Radius half of {@link cancels}, for `emittersAt`, which has already proved containment (§9.9).
   *
   * @param {{x: number, y: number}} point
   * @returns {boolean}
   */
  withinCancelRadius(point) {
    const r = this.cancelRadius;
    if (!Number.isFinite(r)) return true;
    return Math.hypot(point.x - this.source.x, point.y - this.source.y) <= r;
  }

  /**
   * Does this emitter annihilate a suppressor at this point? Containment and radius, so walls stop it.
   *
   * @param {{x: number, y: number}} point
   * @returns {boolean}
   */
  cancels(point) {
    if (this.cancelsDarkness !== true || this.isGlobal) return false;
    if (!this.contains(point)) return false;
    return this.withinCancelRadius(point);
  }

  /**
   * Area within which this emitter annihilates, as Clipper paths. DESIGN.md §4.1.2, §4.4a.
   * `shape ∩ disc(origin, cancelRadius)` is exactly the sweep at the smaller radius. `[path]` with no
   * multiplier in effect; cached on `shape` identity.
   *
   * @param {number} scale
   * @returns {{X: number, Y: number}[][]}
   */
  cancelPaths(scale) {
    const paths = this.#flatCancelPaths(scale);
    // §3.6.1: down in sunken ground, only where the light reaches.
    return (paths.length && sunken.reachOf(this)?.clip(paths)) || paths;
  }

  #flatCancelPaths(scale) {
    const path = this.path(scale);
    if (!path) return [];

    // `source.radius`, not the shape's extent: a bounding box would clear a square whose corners
    // fall outside the disc.
    const r = this.cancelRadius;
    if (!Number.isFinite(r) || (this.source.radius ?? 0) <= r) return [path];

    if (this.#cancelRef === this.shape && this.#cancelScale === scale) return this.#cancelPaths;

    this.#cancelRef = this.shape;
    this.#cancelScale = scale;
    return (this.#cancelPaths = intersection(
      [path],
      [discPath(this.source.x, this.source.y, r, scale)]
    ));
  }

  /** @type {PIXI.Polygon|undefined} */
  #cancelRef;

  /** @type {number|undefined} */
  #cancelScale;

  /** @type {{X: number, Y: number}[][]} */
  #cancelPaths = [];
}

/** A circle as a Clipper path. 60 segments, matching `vision/umbra.discPath`. */
function discPath(x, y, radius, scale, segments = 60) {
  const path = new Array(segments);
  for (let i = 0; i < segments; i++) {
    const angle = (i / segments) * Math.PI * 2;
    path[i] = {
      X: Math.round((x + Math.cos(angle) * radius) * scale),
      Y: Math.round((y + Math.sin(angle) * radius) * scale),
    };
  }
  return path;
}

/** A suppressor: reduces or clamps whatever reaches it. */
class SuppressorEntry extends Entry {}

/* -------------------------------------------- */
/*  State                                       */
/* -------------------------------------------- */

let emitterList = null;
let activeEmitterList = null;
let suppressorList = null;
let generation = 0;

/** Where everything stood when the origin marks were made; see {@link placementChanged}. */
let placement = [];

/** Read module config off whatever document backs a source, over defaults. */
function configOf(source, defaults) {
  const flags = source.object?.document?.getFlag?.(MODULE_ID, "config") ?? {};
  return { ...defaults, ...flags };
}

/**
 * A suppressor's resolved config, without the registry: for callers during source initialization,
 * such as `requiresEdges` (§4.5.2).
 *
 * @param {object} source
 * @returns {object}
 */
export function suppressorConfigOf(source) {
  return configOf(source, DEFAULT_SUPPRESSOR);
}

/**
 * Should this source take part in the model? Not a drag preview (`placeables/light.mjs:55`): the
 * field reflects committed state and settles on drop.
 */
function usable(source) {
  if (isSynthetic(source)) return false; // §6.6: never read this module's own output back
  if (source.object?.isPreview) return false;
  return true;
}

function buildEmitters() {
  const out = [];
  const globalSource = canvas.environment?.globalLightSource;

  for (const source of canvas.effects.lightSources) {
    if (!source.active) continue;
    if (!usable(source)) continue;

    if (source === globalSource) {
      // No origin or radius; brightness comes from {@link ambientBrightness}, read live.
      out.push(
        new EmitterEntry(source, {
          kind: "ambient",
          level: 0,
          isGlobal: true,
          placeholder: true,
          emission: null,
        })
      );
      continue;
    }

    out.push(
      new EmitterEntry(source, {
        ...configOf(source, DEFAULT_EMITTER),
        isGlobal: false,
        emission: emissionOf(source),
      })
    );
  }

  return out;
}

function buildSuppressors() {
  const out = [];
  for (const source of canvas.effects.darknessSources) {
    if (!source.active || source.data?.disabled) continue;
    if (!usable(source)) continue;
    out.push(new SuppressorEntry(source, configOf(source, DEFAULT_SUPPRESSOR)));
  }
  return out;
}

/**
 * Put out every emitter standing inside a suppressor entitled to block it. DESIGN.md §3.3.1. A torch
 * carried into a darkness goes out; it does not light ground beyond the bubble.
 *
 * Marked, not removed: the renderer and readouts read {@link emitters}; resolution reads
 * {@link activeEmitters}. Except where a daylight cancels the darkness at the origin (§4.1.2;
 * reach per {@link EmitterEntry#cancels}).
 */
function markOriginSuppression(emitterEntries, suppressorEntries) {
  for (const emitter of emitterEntries) emitter.suppressedAtOrigin = false;
  if (!suppressorEntries.length) return;

  // Empty on nearly every scene, which keeps the inner test off the common path.
  const cancellers = emitterEntries.filter((e) => e.cancelsDarkness && !e.isGlobal);

  for (const emitter of emitterEntries) {
    // Global illumination has no origin to stand anywhere.
    if (emitter.isGlobal) continue;
    const origin = { x: emitter.source.x, y: emitter.source.y };
    for (const suppressor of suppressorEntries) {
      if (!extinguishes(suppressor, emitter)) continue;
      if (!suppressor.contains(origin)) continue;
      // Cancelled here by a daylight.
      if (cancellers.some((c) => breaks(c, suppressor) && c.cancels(origin))) continue;
      emitter.suppressedAtOrigin = true;
      break;
    }
  }
}

function rebuild() {
  emitterList = buildEmitters();
  suppressorList = buildSuppressors();
  placement = [];
  placementChanged();
  markOriginSuppression(emitterList, suppressorList);
  activeEmitterList = emitterList.filter((entry) => !entry.suppressedAtOrigin);
  generation++;
}

/**
 * Has anything {@link markOriginSuppression} reads moved since the last call? Compared in place: this
 * runs on every point query while a suppressor is on the scene.
 */
function placementChanged() {
  let changed = false;
  let i = 0;
  const see = (value) => {
    if (placement[i] !== value) {
      placement[i] = value;
      changed = true;
    }
    i++;
  };
  // A new object on every `initialize`, so position, radius and rotation are covered.
  for (const { source } of suppressorList) see(source.shape);
  for (const { source, isGlobal, cancelsDarkness } of emitterList) {
    if (isGlobal) continue;
    see(source.x);
    see(source.y);
    // A daylight spares the lights its own area reaches.
    if (cancelsDarkness) see(source.shape);
  }
  return changed;
}

/**
 * Bring the lists up to date for a read. A moving source keeps its entry, which reads position live,
 * but whether its origin is inside a suppressor has to follow it. A light going out or relighting is a
 * change of membership, so it is a new version.
 */
function settle() {
  if (emitterList === null) return rebuild();
  if (!suppressorList.length || !placementChanged()) return;
  markOriginSuppression(emitterList, suppressorList);
  const active = emitterList.filter((entry) => !entry.suppressedAtOrigin);
  if (active.length === activeEmitterList.length && active.every((e, i) => e === activeEmitterList[i])) return;
  activeEmitterList = active;
  generation++;
}

/* -------------------------------------------- */
/*  Public                                      */
/* -------------------------------------------- */

/** Mark the registry stale. Cheap; the rebuild happens on next read. */
export function invalidate() {
  emitterList = null;
  activeEmitterList = null;
  suppressorList = null;
}

/**
 * Bumped on every rebuild and whenever a light goes out or relights at its origin: a cache key for
 * anything derived from the registry, such as `field()`.
 */
export function version() {
  settle();
  return generation;
}

/**
 * Every emitter the registry knows about, including ones that are out.
 *
 * @returns {EmitterEntry[]}
 * @see activeEmitters, what resolution reads. This list is for the renderer and readouts.
 */
export function emitters() {
  settle();
  return emitterList;
}

/**
 * The emitters that contribute: {@link emitters} less those put out at their origin. `field()` and
 * `emittersAt()` both read this one list.
 *
 * @returns {EmitterEntry[]}
 */
export function activeEmitters() {
  settle();
  return activeEmitterList;
}

/** @returns {SuppressorEntry[]} */
export function suppressors() {
  if (suppressorList === null) rebuild();
  return suppressorList;
}

/**
 * Emitters reaching a point, each with the zone it reaches through. `B` is a lower bound over unlit
 * ground; `contest.stack` gives the answer (§3.2.1). Reaching is tested on the zone, so a band worth
 * nothing against Dark still stacks. `cancelsDarkness` is per point (§4.4a), and this is what
 * `contest.annihilate` sees.
 *
 * @param {{x: number, y: number, elevation?: number}} point
 * @returns {{entry: EmitterEntry, B: number, zone: number, cancelsDarkness: boolean, tier?: number,
 *   steps?: number, cap?: number}[]}
 */
export function emittersAt(point) {
  const out = [];
  const area = sunken.areaAt(point);
  for (const entry of activeEmitters()) {
    // Global illumination covers everything and has no polygon to test.
    if (!entry.isGlobal && !entry.contains(point)) continue;
    // §3.6.1: null where the light passes over sunken ground without reaching its floor.
    const emission = area && !entry.isGlobal ? sunken.emissionAt(entry, point, area) : entry.emission;
    if (area && !entry.isGlobal && !emission) continue;
    const contribution = entry.contributionAt(point, emission);
    if (contribution.zone === ZONE.NONE) continue;
    out.push({
      entry,
      B: entry.brightnessAt(point, TIER.DARK, emission),
      // Containment already established: only the radius half.
      cancelsDarkness:
        entry.cancelsDarkness === true && !entry.isGlobal && entry.withinCancelRadius(point),
      ...contribution,
    });
  }
  return out;
}

/**
 * Suppressors covering a point.
 *
 * @param {{x: number, y: number, elevation?: number}} point
 * @returns {SuppressorEntry[]}
 */
export function suppressorsAt(point) {
  return suppressors().filter((entry) => entry.contains(point));
}

/** Debug readout. */
export function stats() {
  // Captured first: every read below rebuilds.
  const dirty = emitterList === null;
  return {
    dirty,
    generation: version(),
    emitters: emitters().length,
    // Lights put out at their origin (§3.3.1); nonzero with no darkness would be a bug.
    extinguished: emitters().filter((e) => e.suppressedAtOrigin).length,
    suppressors: suppressors().length,
    global: emitters().filter((e) => e.isGlobal).length,
  };
}

/**
 * Does this document change alter anything the registry has resolved (config and emission)?
 * Position and shape are read live, so a moving torch does not stale it. {@link settle} covers the
 * one result that depends on them.
 *
 * @param {object} changed - The diff Foundry passes to `updateX`
 * @param {string[]} keys - Top-level keys that matter for this document type
 */
function affectsRegistry(changed, keys) {
  if (foundry.utils.hasProperty(changed, `flags.${MODULE_ID}`)) return true;
  return keys.some((key) => key in changed);
}

/**
 * Hooks that make the registry stale. Creation and deletion change membership; updates are
 * filtered, `updateToken` firing for every hit point.
 */
export function registerHooks() {
  const dirty = () => invalidate();

  Hooks.on("initializeLightSources", dirty);
  Hooks.on("canvasReady", dirty);
  Hooks.on("canvasTearDown", dirty);

  for (const doc of ["AmbientLight", "Token"]) {
    Hooks.on(`create${doc}`, dirty);
    // Its source starts only once drawn; a read since `create` would have cached the list without it.
    Hooks.on(`draw${doc}`, dirty);
    Hooks.on(`delete${doc}`, dirty);
  }

  // An ambient light is only lighting: no filter.
  Hooks.on("updateAmbientLight", dirty);

  // `hidden` changes membership.
  Hooks.on("updateToken", (_doc, changed) => {
    if (affectsRegistry(changed, ["light", "hidden"])) dirty();
  });

  // `grid`: the distance scale feeds every radius.
  Hooks.on("updateScene", (_doc, changed) => {
    if (affectsRegistry(changed, ["environment", "darkness", "grid"])) dirty();
  });
}
