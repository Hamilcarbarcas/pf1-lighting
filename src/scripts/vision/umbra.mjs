/**
 * Umbra geometry. DESIGN.md §4.3, §8.2 step 6.
 *
 * The region an observer cannot see clearly because a magical darkness lies between them and it
 * (§2.3's failure case: ground beyond a darkness reading bright through it).
 *
 * A difference of sweeps:
 *
 * ```
 * umbra at tier T  =  the observer's reach  −  that reach swept respecting every region at
 *                                              least as dark as T
 * ```
 *
 * Edges are ranked by how dark the region behind them is, and a sweep at rank R respects every edge
 * ranked R or above (`clockwise-sweep.mjs:236`). Sweeps at successive ranks nest; peeling each off
 * the next gives disjoint regions, each with its own clamp. An observer inside a darkness gets a
 * 360° umbra with no special case.
 *
 * | | Rank |
 * | --- | --- |
 * | Normal region | 1 |
 * | Dim region | 2 |
 * | Dark region | 3 |
 * | Supernatural Dark region | 4 |
 * | Ordinary vision sweep | 4 (blocked only by Supernatural Dark) |
 * | Light-independent sight | 5 (blocked by nothing) |
 *
 * Walls are excluded from the sweeps ({@link umbraFor}) and can never be unblocked: they sit at
 * `-Infinity` (`clockwise-sweep.mjs:101`). Cost: one base reach plus one sweep per tier present.
 *
 * {@link clampAt} feeds `perceivedTier`, so every detection mode becomes observer-relative.
 * Rendering is separate (§7.1). Edges come from `field()` cells (`umbra-edges.mjs`), and the ranks
 * swept here are read from the same cells.
 */

import {
  CLIPPER_SCALE,
  containsPoint,
  difference,
  fromClipperPaths,
  intersection,
  splitRings,
  toClipperPath,
} from "../geometry.mjs";
import { TIER, TIER_NAME } from "../model/tiers.mjs";
import { castsUmbra } from "../model/contest.mjs";
import * as field from "../model/field.mjs";
import { MODULE_ID, VISION_RANK, umbraRank } from "../constants.mjs";
import { t } from "../i18n.mjs";
import { flag } from "../settings-cache.mjs";
import { isPerceptionEnabled, visualDarkSightRange } from "./perception.mjs";
import { stats as edgeStats } from "./umbra-edges.mjs";

/**
 * Umbra tiers present on the scene, darkest first, read from the field's cells like
 * `umbra-edges.mjs`.
 *
 * Includes Supernatural Dark: ground beyond it is absent from `los` but still painted, so it needs
 * a clamp. Nothing ranks above it, so the base reach is swept at `VISION_RANK.PIERCING`.
 */
function umbraTiersPresent() {
  const ranks = new Set();
  for (const cell of field.get().shadowCells) {
    // `dark` only (§4.1.1a).
    if (cell.kind !== "dark") continue;
    if (!cell.suppressor || !castsUmbra(cell.suppressor)) continue;
    const rank = umbraRank(cell.tier);
    if (rank > 0) ranks.add(rank);
  }
  // Darkest first, so nesting can be peeled outward.
  return [...ranks].sort((a, b) => b - a);
}

/** The tier a rank corresponds to. Inverse of {@link umbraRank}. */
function tierOfRank(rank) {
  for (const tier of [TIER.SUPERNATURAL_DARK, TIER.DARK, TIER.DIM, TIER.NORMAL]) {
    if (umbraRank(tier) === rank) return tier;
  }
  return TIER.DARK;
}

/**
 * Does this observer see umbra at all? Only see in darkness (unbounded) is exempt. Bounded true
 * seeing is cut out of the umbra as a disc in {@link umbraFor}. Uses `visualDarkSightRange`, so
 * blindsight, which is not sight, grants no exemption.
 */
function subjectToUmbra(source) {
  return isPerceptionEnabled() && visualDarkSightRange(source) !== Infinity;
}

/** A circle as a Clipper path. Used to cut a bounded sight exemption out of the umbra. */
function discPath(x, y, radius, segments = 60) {
  const path = new Array(segments);
  for (let i = 0; i < segments; i++) {
    const angle = (i / segments) * Math.PI * 2;
    path[i] = {
      X: Math.round((x + Math.cos(angle) * radius) * CLIPPER_SCALE),
      Y: Math.round((y + Math.sin(angle) * radius) * CLIPPER_SCALE),
    };
  }
  return path;
}

/**
 * The umbra-casting ground the observer is standing on. DESIGN.md §4.3.
 *
 * Every region from `umbraFor` is `los − sweep`, and a sweep from inside a darkness is that
 * darkness, so the observer's own disc fell in no region and rendered brighter than its surroundings.
 * A creature in magical darkness sees nothing there either. Clamped to its own tier, intersected with
 * `los` so a bounded true-seeing exemption carries over.
 *
 * @param {{x: number, y: number}} origin
 * @param {object[]} losPath - The observer's reach, exemptions already removed
 * @returns {{polygons: PIXI.Polygon[], clamp: number}|null}
 */
function standingIn(origin, losPath) {
  // Usually one cell, but `dark` cells split per domain and annulus: take the darkest, not the first.
  const under = [];
  let darkest = null;
  for (const cell of field.get().shadowCells) {
    if (cell.kind !== "dark") continue;
    if (!cell.suppressor || !castsUmbra(cell.suppressor)) continue;
    if (umbraRank(cell.tier) <= 0) continue;
    if (!containsPoint([cell.polygon, ...(cell.holes ?? [])], origin)) continue;
    under.push(cell);
    if (darkest === null || cell.tier < darkest) darkest = cell.tier;
  }
  if (darkest === null) return null;

  // Bounded by the observer's reach, which carries the true-seeing exemption.
  const paths = under
    .filter((cell) => cell.tier === darkest)
    .map((cell) => toClipperPath(cell.polygon, CLIPPER_SCALE));
  const inside = intersection(paths, losPath);
  if (!inside.length) return null;

  const polygons = fromClipperPaths(inside, CLIPPER_SCALE);
  return polygons.length ? { polygons, clamp: darkest } : null;
}

/** Fast-path hits and sweep fallbacks for {@link unobstructedReach}, for {@link stats}. */
let reachDirect = 0;
let reachSwept = 0;

/**
 * The observer's unobstructed reach, without a sweep. DESIGN.md §9.9.
 *
 * The base config (`wall: false`, `PIERCING`) admits no edge, so the sweep only returns its
 * boundary. Built from core's own `initialize()`, which computes the bounding box without sweeping
 * (`source-polygon.mjs:76-80`). 360° only: a cone falls back to the real sweep, as does anything
 * unexpected.
 *
 * @param {{x: number, y: number}} origin
 * @param {object} config - The sweep configuration, already carrying `priority` and `edgeOptions`
 * @returns {PIXI.Polygon|null} The reach, or `null` to sweep for it
 */
function unobstructedReach(origin, config) {
  // A cone is not its bounding box.
  if ((config.angle ?? 360) < 360) return null;
  try {
    const cls = CONFIG.Canvas.polygonBackends.sight;
    const poly = new cls();
    // A copy: `initialize` writes into it, and the caller reuses it for the rank sweeps.
    poly.initialize(origin, { ...config });

    const box = poly.config?.boundingBox;
    if (!(box?.width > 0 && box?.height > 0)) return null;

    // The box is padded a pixel (`clockwise-sweep.mjs:269-273`); the sweep follows the unpadded
    // rect. Return that rect, as core's `useInnerBounds` chooses (`clockwise-sweep.mjs:53`).
    const rect = poly.useInnerBounds ? canvas.dimensions?.sceneRect : canvas.dimensions?.rect;
    if (!(rect?.width > 0 && rect?.height > 0)) return null;

    // A box smaller than the rect means a boundary shape clips the reach: sweep instead. With
    // `radius = maxR` this always passes.
    if (
      box.x > rect.x ||
      box.y > rect.y ||
      box.right < rect.right ||
      box.bottom < rect.bottom
    ) {
      return null;
    }

    return rect.toPolygon();
  } catch (error) {
    console.error("PF1 Lighting | unobstructed reach fast path failed; falling back to a sweep", error);
    return null;
  }
}

/**
 * The umbra for one observer: disjoint regions, each with its own clamp. Never assume one tier.
 *
 * @param {PointVisionSource} source
 * @returns {{regions: {polygons: PIXI.Polygon[], clamp: number}[], ms: number}}
 */
export function umbraFor(source) {
  const t0 = performance.now();
  const empty = { regions: [], ms: 0 };

  if (!source?.los || !subjectToUmbra(source)) return empty;

  const ranks = umbraTiersPresent();
  if (!ranks.length) return empty;

  // Walls excluded (`edgeTypes: {wall: false}`, `clockwise-sweep.mjs:116-126`): an umbra is about
  // darkness, and walls cut wall-shaped bites into the painted shadow. A point a wall hides already
  // fails `_testLOS`. So the base cannot reuse `source.los`. No surface exposure: an umbra is
  // planar (`elevated-surface-exposure.mjs:106`).
  const base = { ...source._getPolygonConfiguration() };
  base.edgeTypes = { ...(base.edgeTypes ?? {}), wall: false };
  base.surfaceExposure = {};

  // Full radius even when blinded by darkness: blinding collapses `radius` to the token's footprint
  // (`point-vision-source.mjs:289-290`), which would erase the umbra of the bubble the observer is
  // in. `maxR` is what an unblinded source gets; `los` and detection still bound what is seen.
  if (source.data?.disabled || source.suppressed) return empty;
  base.radius = canvas.dimensions.maxR;

  // `PIERCING`, so no darkness stops the base, Supernatural Dark included.
  const baseConfig = { ...base, priority: VISION_RANK.PIERCING };
  // Built rather than swept where possible ({@link unobstructedReach}).
  let unshadowed = unobstructedReach(source.origin, baseConfig);
  if (unshadowed) reachDirect++;
  else {
    reachSwept++;
    try {
      unshadowed = CONFIG.Canvas.polygonBackends.sight.create(source.origin, baseConfig);
    } catch (error) {
      console.error("PF1 Lighting | umbra base sweep failed", error);
      return empty;
    }
  }

  let losPath = [toClipperPath(unshadowed, CLIPPER_SCALE)];

  // Bounded light-independent sight is a hole in the umbra, cut from the base so every rank inherits
  // it. Measured from the observer, as `withinDarkSight` in `perception.mjs`.
  const exempt = visualDarkSightRange(source);
  if (Number.isFinite(exempt) && exempt > 0) {
    losPath = difference(losPath, [discPath(source.x, source.y, exempt)]);
    if (!losPath.length) return empty;
  }

  const regions = [];

  // Darkest first: each tier's umbra contains every darker one, so peeling the previous result gives
  // disjoint regions with the darkest applicable clamp.
  let darker = null;

  for (const rank of ranks) {
    let blocked;
    try {
      // The base configuration; only `priority` differs.
      blocked = CONFIG.Canvas.polygonBackends.sight.create(source.origin, { ...base, priority: rank });
    } catch (error) {
      console.error("PF1 Lighting | umbra probe sweep failed", error);
      continue;
    }

    const cumulative = difference(losPath, [toClipperPath(blocked, CLIPPER_SCALE)]);
    if (!cumulative.length) {
      darker = cumulative;
      continue;
    }

    const own = darker?.length ? difference(cumulative, darker) : cumulative;
    darker = cumulative;

    const polygons = fromClipperPaths(own, CLIPPER_SCALE);
    if (polygons.length) regions.push({ polygons, clamp: tierOfRank(rank) });
  }

  // The ground underfoot ({@link standingIn}), disjoint from the regions above by construction.
  const floor = standingIn(source.origin, losPath);
  if (floor) regions.push(floor);

  return { regions, ms: Math.round((performance.now() - t0) * 100) / 100 };
}

/* -------------------------------------------- */
/*  Consumption: DESIGN.md §4.3 stage B          */
/* -------------------------------------------- */

export const SETTING_UMBRA = "umbraPerception";

/**
 * Does the umbra change what a creature can see? Separate from perception so the two can be
 * bisected: a wrong point versus wrong geometry between points.
 */
export function isUmbraPerceptionEnabled() {
  // Cached: asked on every point query.
  return flag(SETTING_UMBRA, true);
}

export function registerSettings() {
  game.settings.register(MODULE_ID, SETTING_UMBRA, {
    name: "PF1LIGHTING.Setting.umbraPerception.Name",
    hint: "PF1LIGHTING.Setting.umbraPerception.Hint",
    scope: "world",
    config: true,
    type: Boolean,
    default: true,
    onChange: () => {
      cache = new WeakMap();
      if (canvas?.ready) canvas.perception.update({ refreshVision: true });
    },
  });
}

/**
 * @type {WeakMap<object, {field: object, los: object, regions: object[]}>}
 *
 * Resolved umbra per observer, keyed on identity: `field.get()` returns a new object only on change,
 * and `source.los` is replaced, not mutated, when the observer moves. Two reference compares per
 * point query.
 */
let cache = new WeakMap();

/** Axis-aligned bounds, for rejecting a point without walking hundreds of vertices. */
function boundsOf(polygons) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const polygon of polygons) {
    const pts = polygon.points;
    for (let i = 0; i < pts.length; i += 2) {
      if (pts[i] < minX) minX = pts[i];
      if (pts[i] > maxX) maxX = pts[i];
      if (pts[i + 1] < minY) minY = pts[i + 1];
      if (pts[i + 1] > maxY) maxY = pts[i + 1];
    }
  }
  return { minX, minY, maxX, maxY };
}

/**
 * This observer's umbra regions, cached.
 *
 * @param {PointVisionSource|null} source
 * @returns {{polygons: PIXI.Polygon[], clamp: number, bounds: object}[]}
 */
export function regionsFor(source) {
  if (!source?.los || !isUmbraPerceptionEnabled()) return [];

  const currentField = field.get();
  const hit = cache.get(source);
  if (hit && hit.field === currentField && hit.los === source.los) return hit.regions;

  const regions = umbraFor(source).regions.map((region) => ({
    ...region,
    bounds: boundsOf(region.polygons),
  }));

  cache.set(source, { field: currentField, los: source.los, regions });
  return regions;
}

/** Re-entrancy guard, as in `blindness.mjs`: called from inside visibility testing. */
let resolving = false;

/**
 * The tier a point is clamped to for this observer, or `null` if it is not in shadow.
 *
 * Clamp, not reduce: beyond a Dark bubble everything is Dark, not one step dimmer. Regions are
 * disjoint, but the darkest match is taken so an overlap bug errs dark.
 *
 * @param {{x: number, y: number}} point
 * @param {PointVisionSource|null} source
 * @returns {number|null} A {@link TIER} value, or null
 */
export function clampAt(point, source) {
  if (resolving) return null;
  resolving = true;
  try {
    const regions = regionsFor(source);
    if (!regions.length) return null;

    let clamp = null;
    for (const { bounds, polygons, clamp: tier } of regions) {
      if (clamp !== null && tier >= clamp) continue;
      if (point.x < bounds.minX || point.x > bounds.maxX) continue;
      if (point.y < bounds.minY || point.y > bounds.maxY) continue;
      if (!containsPoint(polygons, point)) continue;
      clamp = tier;
    }
    return clamp;
  } catch (error) {
    // Fail open: no shadow.
    console.error("PF1 Lighting | umbra clamp failed", error);
    return null;
  } finally {
    resolving = false;
  }
}

/** Drop every cached umbra. For settings changes and console pokes. */
export function invalidate() {
  cache = new WeakMap();
}

/**
 * Is the cache hitting? `stats().ms` cannot say: `all()` bypasses the cache on purpose. This runs
 * the real path cold, then warm, and reports the ratio (a hit is reference compares, a miss is a
 * sweep). Leaves the cache warm.
 */
export function cacheProbe({ budgetMs = 2, maxIterations = 100_000 } = {}) {
  const sources = [...(canvas?.effects?.visionSources ?? [])].filter((s) => s.active);
  if (!sources.length) return { observers: 0, note: "no active vision sources — god's eye" };

  invalidate();
  const t0 = performance.now();
  for (const source of sources) regionsFor(source);
  const cold = performance.now() - t0;

  // Double the batch until the time is measurable: fast enough for a hit, safe for a miss.
  const t1 = performance.now();
  let iterations = 0;
  let batch = 32;
  let elapsed = 0;
  while (elapsed < budgetMs && iterations < maxIterations) {
    for (let i = 0; i < batch; i++) for (const source of sources) regionsFor(source);
    iterations += batch;
    elapsed = performance.now() - t1;
    batch *= 2;
  }
  const warm = elapsed / iterations;

  return {
    observers: sources.length,
    coldMs: Math.round(cold * 1000) / 1000,
    // Per pass over every observer; a hit is sub-microsecond.
    warmMs: Math.round(warm * 1e6) / 1e6,
    iterations,
    speedup: warm > 0 ? Math.round(cold / warm) : Infinity,
    // Constant misses mean an identity assumed stable is not.
    hitting: warm * 10 < cold,
  };
}

/**
 * Umbra for every active observer, not unioned: §5.3 takes the max brightness over observers.
 *
 * @returns {{source: PointVisionSource, regions: {polygons: PIXI.Polygon[], clamp: number}[]}[]}
 */
export function all() {
  const out = [];
  for (const source of canvas?.effects?.visionSources ?? []) {
    if (!source.active) continue;
    const result = umbraFor(source);
    if (!result.regions.length) continue;
    out.push({ source, ...result });
  }
  return out;
}

/** Console readout. */
export function stats() {
  const t0 = performance.now();
  const results = all();
  const report = {
    // Geometry exists either way; this says whether it changes perception.
    affectsPerception: isUmbraPerceptionEnabled() && isPerceptionEnabled(),
    tiersPresent: umbraTiersPresent().map((rank) => TIER_NAME[tierOfRank(rank)]),
    // §9.9: `baseSweeps` > 0 means a limited-angle observer, or a fast-path failure.
    baseDirect: reachDirect,
    baseSweeps: reachSwept,
    edges: edgeStats(),
    observers: results.length,
    // Full rebuild cost; see `cacheProbe()` for the cache.
    rebuildMs: Math.round((performance.now() - t0) * 100) / 100,
    cache: cacheProbe(),
    perObserver: results.map((r) => ({
      id: r.source.sourceId,
      regions: r.regions.length,
      clamps: r.regions.map((region) => region.clamp),
      polygons: r.regions.reduce((n, region) => n + region.polygons.length, 0),
      points: r.regions.reduce(
        (n, region) => n + region.polygons.reduce((m, p) => m + p.points.length / 2, 0),
        0
      ),
    })),
  };
  console.error("PF1 Lighting | umbra", report);
  return report;
}

/* -------------------------------------------- */
/*  Debug overlay                               */
/* -------------------------------------------- */

let graphics = null;

/** Draw the umbra, colored by clamp tier. */
export function draw() {
  if (!canvas?.ready) return;
  clear();

  const results = all();
  if (!results.length) {
    ui.notifications.info(t("Notify.NoUmbra"));
    return;
  }

  graphics = new PIXI.Graphics();
  graphics.eventMode = "none";
  canvas.interface.addChild(graphics);

  const TIER_COLOUR = {
    [TIER.SUPERNATURAL_DARK]: 0x8822aa,
    [TIER.DARK]: 0xcc3366,
    [TIER.DIM]: 0xdd8844,
    [TIER.NORMAL]: 0xddcc44,
  };

  for (const { regions } of results) {
    for (const { polygons, clamp } of regions) {
      const colour = TIER_COLOUR[clamp] ?? 0xcc3366;

      // Holes are punched, not filled.
      const { outers, holes } = splitRings(polygons);

      graphics.lineStyle(2, colour, 0.9);
      graphics.beginFill(colour, 0.2);
      for (const polygon of outers) {
        if (polygon.points?.length) graphics.drawPolygon(polygon.points);
      }
      for (const polygon of holes) {
        if (!polygon.points?.length) continue;
        graphics.beginHole();
        graphics.drawPolygon(polygon.points);
        graphics.endHole();
      }
      graphics.endFill();
    }
  }

  stats();
}

/** Remove the overlay. */
export function clear() {
  if (!graphics) return;
  graphics.destroy();
  graphics = null;
}
