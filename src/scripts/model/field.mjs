/**
 * `field()`, the whole-scene resolution. DESIGN.md §6.1, §6.2, §9.6.
 *
 * `evaluate()` answers a point; this answers everywhere, as polygonal cells the renderer draws.
 *
 * Cells partition space by treatment (which suppressor applies). Within one treatment, cells for
 * different emitters may overlap (`MAX_COLOR`, §4.2); a full-strength cell never overlaps a
 * suppressed one, since suppression is positional (§6.1 step 1).
 *
 * | Kind | Geometry | Rendered as |
 * | --- | --- | --- |
 * | `clip` | `E \ (blocking regions + self-cancelled)` | the real source, clipped; keeps flicker and color |
 * | `dark` | the whole effective region | a mesh in the darkness-level texture, at the transformed ambient tier (§7.0) |
 * | `ambient` | the scene, less every region a suppressor governs | the same, at the scene's own tier |
 * | `stack` | where increases combine with other bands or fixed illumination | the same, at the summed tier (§3.2.1) |
 *
 * A blocked emitter produces no cell inside the region (§3.3). A surviving one produces its
 * ordinary `clip` cell, stamped with the ground it stands on ({@link groundDomains}). A `reduced` cell
 * is a light on sunken ground (§3.6.1), with its own shorter radii.
 *
 * Cost is Clipper op count (§9.6): the `tight` pre-filter exists to avoid calls.
 */

import {
  ambientBrightness,
  ambientTier,
  lowLightActive,
  lowLightAmbient,
  activeEmitters as registryEmitters,
  suppressors as registrySuppressors,
  version,
} from "./registry.mjs";
import { CLIPPER_SCALE, groupRings, shapeVersion, toClipperPath } from "../geometry.mjs";
import { applyTransform, compareBlockers, compareReductions, countsAsDaylight, eligibilityFn, magicalDarkness, mundaneDarkness, pierces } from "./contest.mjs";
import { normaliseEmission } from "./ramp.mjs";
import { TIER, raiseTier, resolveTier, tierCeiling, tierOf } from "./tiers.mjs";
import * as areas from "./areas.mjs";
import * as sunken from "./sunken.mjs";

/** Core's Clipper scale (`common/constants.mjs:2146`), shared with the umbra (§4.3). */
const SCALE = CLIPPER_SCALE;

/**
 * A lit piece narrower than this on average, in pixels, is a sliver: two darknesses' edges that nearly
 * meet leave one, a fraction of a pixel wide, where nothing is lit.
 */
const SLIVER_WIDTH = 1;

/** Recursion limit for annulus splitting; a shape needing this many cuts is pathological. */
const MAX_SPLIT_DEPTH = 8;

let opCount = 0;

/** Holes resolved by {@link splitAnnuli} during the current compute (a path-count delta reads zero). */
let holeCount = 0;

/** Holes the splitter gave up on during the current compute: each is an over-bright patch. */
let droppedHoles = 0;

/* -------------------------------------------- */
/*  Clipper                                     */
/* -------------------------------------------- */

function boolOp(subject, clip, clipType) {
  opCount++;
  const c = new ClipperLib.Clipper();
  c.AddPaths(subject, ClipperLib.PolyType.ptSubject, true);
  if (clip?.length) c.AddPaths(clip, ClipperLib.PolyType.ptClip, true);
  const solution = new ClipperLib.Paths();
  c.Execute(clipType, solution, ClipperLib.PolyFillType.pftNonZero, ClipperLib.PolyFillType.pftNonZero);
  return solution;
}

const difference = (a, b) => boolOp(a, b, ClipperLib.ClipType.ctDifference);
const intersection = (a, b) => boolOp(a, b, ClipperLib.ClipType.ctIntersection);

function union(paths) {
  if (paths.length === 0) return [];
  if (paths.length === 1) return [paths[0]];
  return boolOp(paths, null, ClipperLib.ClipType.ctUnion);
}

function boundsOf(path) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of path) {
    if (p.X < minX) minX = p.X;
    if (p.X > maxX) maxX = p.X;
    if (p.Y < minY) minY = p.Y;
    if (p.Y > maxY) maxY = p.Y;
  }
  return { minX, minY, maxX, maxY };
}

const boxesOverlap = (a, b) =>
  !(a.maxX < b.minX || b.maxX < a.minX || a.maxY < b.minY || b.maxY < a.minY);

const touchesAny = (box, list) => list.some((b) => boxesOverlap(box, b));

function boundsOfPaths(paths) {
  const boxes = paths.map(boundsOf);
  return {
    minX: Math.min(...boxes.map((b) => b.minX)),
    minY: Math.min(...boxes.map((b) => b.minY)),
    maxX: Math.max(...boxes.map((b) => b.maxX)),
    maxY: Math.max(...boxes.map((b) => b.maxY)),
  };
}

const rectPath = (minX, minY, maxX, maxY) => [
  { X: minX, Y: minY },
  { X: maxX, Y: minY },
  { X: maxX, Y: maxY },
  { X: minX, Y: maxY },
];

/* -------------------------------------------- */
/*  Annulus splitting (§6.2.1)                  */
/* -------------------------------------------- */

/**
 * {@link splitAnnuli}, keeping track of what was split: each hole-free piece, with the holed ring it
 * came from as `whole` (`{outer, holes}`), or `null`. `whole` is for the renderer, which draws a
 * light with holes rather than its pieces (§6.2.1, "Holes instead of cuts").
 *
 * @param {ClipperLib.IntPoint[][]} paths
 * @returns {{polygon: PIXI.Polygon, whole: {outer: PIXI.Polygon, holes: PIXI.Polygon[]}|null}[]}
 */
function sourcePieces(paths) {
  const out = [];
  for (const { outer, holes } of groupRings(toPolygons(paths))) {
    if (!holes.length) {
      out.push({ polygon: outer, whole: null });
      continue;
    }
    const whole = { outer, holes };
    const rings = [outer, ...holes].map((ring) => toClipperPath(ring, SCALE));
    for (const polygon of toPolygons(splitAnnuli(rings))) out.push({ polygon, whole });
  }
  return out;
}

/**
 * Split a Clipper solution into simple, hole-free rings. A source shape is one closed ring
 * (`polygon-mesher.mjs:23`), and `E \ S` with `S` inside `E` is an annulus.
 *
 * Cut by a horizontal half-plane through the hole's center, recursively; each pass removes at least
 * one hole, two ops per hole. Preferred over a keyhole bridge, whose zero-width slit the soft-edge
 * passes (§6.4) handle worst.
 *
 * @param {ClipperLib.IntPoint[][]} paths
 * @param {number} [depth]
 * @returns {ClipperLib.IntPoint[][]} Hole-free rings
 */
function splitAnnuli(paths, depth = 0) {
  if (paths.length <= 1) return paths;

  // The largest ring by area is the outer; anything wound the other way is a hole.
  let outer = paths[0];
  let outerArea = Math.abs(ClipperLib.Clipper.Area(paths[0]));
  for (const path of paths) {
    const area = Math.abs(ClipperLib.Clipper.Area(path));
    if (area > outerArea) {
      outer = path;
      outerArea = area;
    }
  }
  const outerSign = Math.sign(ClipperLib.Clipper.Area(outer));
  const holes = paths.filter((p) => Math.sign(ClipperLib.Clipper.Area(p)) !== outerSign);

  if (!holes.length) return paths;
  holeCount++;
  if (depth >= MAX_SPLIT_DEPTH) {
    // Give up on the holes rather than emit an unrenderable shape; counted for `field.stats()`.
    droppedHoles += holes.length;
    console.warn(
      `pf1-lighting | field: annulus split hit depth ${MAX_SPLIT_DEPTH}; ` +
        `${holes.length} hole(s) dropped from a cell.`
    );
    return paths.filter((p) => Math.sign(ClipperLib.Clipper.Area(p)) === outerSign);
  }

  const all = boundsOfPaths(paths);
  const hole = boundsOf(holes[0]);
  const cutY = Math.round((hole.minY + hole.maxY) / 2);

  // The halves abut exactly. Overlap would add in coloration; the renderer hard-edges split
  // pieces (`HARD_EDGES`), so the shared edge meets cleanly.
  const top = rectPath(all.minX - 1, all.minY - 1, all.maxX + 1, cutY);
  const bottom = rectPath(all.minX - 1, cutY, all.maxX + 1, all.maxY + 1);

  return [
    ...splitAnnuli(intersection(paths, [top]), depth + 1),
    ...splitAnnuli(intersection(paths, [bottom]), depth + 1),
  ];
}

/**
 * Paths with each sliver left out, by average width (twice the area over the perimeter). A hole left
 * out is filled, a piece left out is dropped.
 */
function withoutSlivers(paths) {
  return paths.filter((path) => {
    if (path.length < 3) return false;
    let perimeter = 0;
    for (let i = 0; i < path.length; i++) {
      const a = path[i];
      const b = path[(i + 1) % path.length];
      perimeter += Math.hypot(b.X - a.X, b.Y - a.Y);
    }
    return (2 * Math.abs(ClipperLib.Clipper.Area(path))) / perimeter >= SLIVER_WIDTH * SCALE;
  });
}

/** Clipper paths → PIXI polygons, dropping degenerate rings. */
function toPolygons(paths) {
  const out = [];
  for (const path of paths) {
    if (path.length < 3) continue;
    const points = new Array(path.length * 2);
    for (let i = 0, j = 0; i < path.length; i++, j += 2) {
      points[j] = path[i].X / SCALE;
      points[j + 1] = path[i].Y / SCALE;
    }
    out.push(new PIXI.Polygon(points));
  }
  return out;
}

/* -------------------------------------------- */
/*  Suppressor regions                          */
/* -------------------------------------------- */

/**
 * Carve disjoint regions in descending blocking priority. This determines which
 * lights survive. The actual reduction is decided separately for each ambient tier.
 *
 * @param {object[]} suppressors - Registry entries, strongest first
 * @returns {{suppressor: object, paths: ClipperLib.IntPoint[][], boxes: object[]}[]}
 */
function carveRegions(suppressors) {
  const regions = [];
  let claimed = [];

  for (const suppressor of suppressors) {
    const path = suppressor.path(SCALE);
    if (!path) continue;

    const paths = claimed.length ? difference([path], claimed) : [path];
    if (paths.length) {
      regions.push({ suppressor, paths, boxes: paths.map(boundsOf) });
    }
    claimed = claimed.length ? union([...claimed, path]) : [path];
  }

  return { regions, claimed };
}

/* -------------------------------------------- */
/*  Where a suppressor actually has force       */
/* -------------------------------------------- */

/** Daylight restores the ground only where no other spell penetrates at that point.
 * The authored radii limit both tests, independent of an observer's low-light vision. */
function resolveRegions(regions, emitters, suppressors) {
  const daylight = emitters.filter(countsAsDaylight);
  const reach = union(daylight.flatMap((e) => e.cancelPaths(SCALE)));
  for (const region of regions) {
    region.breakers = magicalDarkness(region.suppressor) ? daylight : [];
    region.effective = region.paths;
    region.cancelled = [];
    if (!region.breakers.length || !reach.length) continue;

    let cancelled = intersection(region.paths, reach);
    if (!cancelled.length) continue;
    const through = emitters.filter((e) => pierces(e, region.suppressor));
    if (through.length) {
      const lit = union(through.flatMap((e) => e.cancelPaths(SCALE)));
      if (lit.length) cancelled = difference(cancelled, lit);
    }
    if (!cancelled.length) continue;
    region.cancelled = cancelled;
    region.effective = difference(region.paths, cancelled);
  }
  // Cancelling a spell can uncover a mundane or custom region underneath it.
  if (reach.length && suppressors.some((s) => !magicalDarkness(s))) {
    const cancelled = regions.flatMap((r) => r.cancelled);
    if (cancelled.length) {
      const other = carveRegions(suppressors.filter((s) => !magicalDarkness(s)));
      for (const region of other.regions) {
        const paths = intersection(region.paths, cancelled);
        if (paths.length) regions.push({ ...region, paths, effective: paths, cancelled: [], breakers: [] });
      }
    }
  }
  return regions.filter((r) => r.effective.length);
}

/** Share ordinary clips across sources of the same type and level. Extended vision
 * needs a second cut at the individual spell's physical boundary. */
function classifyRegions(emitter, regions, cache) {
  const key = `${emitter.kind}:${emitter.level}:${emitter.cancelsDarkness ? 1 : 0}`;
  if (cache.has(key)) return cache.get(key);

  const blocked = [];
  const penetrating = [];
  for (const { suppressor, effective, cancelled } of regions) {
    if (eligibilityFn(suppressor.eligibility)(emitter, suppressor)) {
      blocked.push(...effective);
    } else if (magicalDarkness(suppressor) && emitter.kind === "magical") {
      penetrating.push(...effective);
    }
    // Negation returns ambient and mundane lighting only.
    if (emitter.kind === "magical") blocked.push(...cancelled);
  }
  const paths = union(blocked);
  const entry = { paths, boxes: paths.map(boundsOf), penetrating };
  cache.set(key, entry);
  return entry;
}

/* -------------------------------------------- */
/*  The field                                   */
/* -------------------------------------------- */

/**
 * @typedef {object} Cell
 * @property {"clip"|"dark"|"ambient"|"stack"} kind
 * @property {PIXI.Polygon} polygon - The outer ring. Read-only: with no suppressors it is the
 *   source's own `shape`, shared.
 * @property {PIXI.Polygon[]} [holes] - Holes in {@link polygon}. Only `ambient` cells have any
 *   (§6.2.1); every other kind is hole-free.
 * @property {object|null} emitter - Registry entry this cell's light comes from
 * @property {object|null} suppressor - Registry entry that modified it
 * @property {object|null} emission - The emitter's own emission, for a `clip` cell
 * @property {number|undefined} tier - For `dark`, the tier to fill at: ambient transformed by the
 *   suppressor, bounded by its floor
 */

/**
 * The area global illumination is entitled to cover, as a Clipper path: `sceneRect`, not
 * `ambient.shape`, so the field never reads back this module's own output (§6.6).
 *
 * @param {number} scale
 * @returns {{X: number, Y: number}[]|null}
 */
function ambientDomain(scale) {
  const rect = canvas?.dimensions?.sceneRect;
  if (!rect) return null;
  const pts = rect.toPolygon().points;
  const path = new Array(pts.length / 2);
  for (let i = 0, j = 0; i < pts.length; i += 2, j++) {
    path[j] = { X: Math.round(pts[i] * scale), Y: Math.round(pts[i + 1] * scale) };
  }
  return path;
}

/**
 * The scene rect split by ambient areas, one entry per resolved tier. DESIGN.md §10.7.
 *
 * `null` with no areas, so such a scene keeps its op count. Folds each area over the domains in
 * document order (`D ∩ A`, `D \ A`), as {@link areas.ambientTierAt} does, then collapses by tier.
 * `box` is the areas' extent, so most emitters skip the split.
 *
 * @param {number} scale
 * @param {number} base - The scene's own ambient tier
 * @returns {{list: {tier: number, paths: {X: number, Y: number}[][]}[], box: object}|null}
 */
function ambientDomains(scale, base) {
  const list = areas.areas();
  if (!list.length) return null;

  const rect = ambientDomain(scale);
  if (!rect) return null;

  let domains = [{ tier: base, paths: [rect], derived: false }];
  const areaPaths = [];

  for (const area of list) {
    const clip = areas.pathsFor(area, scale);
    if (!clip.length) continue;
    areaPaths.push(...clip);

    const next = [];
    for (const domain of domains) {
      const inside = intersection(domain.paths, clip);
      if (inside.length) {
        next.push({
          tier: areas.foldTier(domain.tier, area),
          paths: inside,
          // A §3.4 spill band's cells carry `spill`.
          derived: domain.derived || area.derived === true,
        });
      }

      const outside = difference(domain.paths, clip);
      if (outside.length) next.push({ tier: domain.tier, paths: outside, derived: domain.derived });
    }
    if (next.length) domains = next;
  }
  if (!areaPaths.length) return null;

  // Collapse by tier and softness. Parts are disjoint, so concatenation needs no union op.
  const byTier = new Map();
  for (const domain of domains) {
    const key = `${domain.tier}|${domain.derived ? 1 : 0}`;
    const merged = byTier.get(key);
    if (merged) merged.paths.push(...domain.paths);
    else byTier.set(key, { tier: domain.tier, derived: domain.derived, paths: [...domain.paths] });
  }
  return { list: [...byTier.values()], box: boundsOfPaths(areaPaths) };
}

/**
 * The domain list for {@link stampDomains}, with each darkness region folded in as ground of its
 * own. DESIGN.md §4.1.1a, §10.7.
 *
 * A surviving light applies over the level a darkness produced; `light-ramps.zonesFor` already
 * resolves a band from its ground, so a darkness region only needs to be a ground. The list
 * partitions the scene rect (open ground included), merged by tier. The stack pass does not read it:
 * it needs which suppressor produced a part. `box` covers only areas and regions.
 *
 * @param {object|null} domains - §10.7's ambient areas, or null
 * @param {{tier: number, paths: object[]}[]} regionParts - One per (region × domain), from the
 *   fill loop, which has already resolved the tier
 * @param {object[]} governed - Union of every region's effective area
 * @param {number} sceneTier
 * @returns {{list: {tier: number, paths: object[]}[], box: object}|null}
 */
function groundDomains(domains, regionParts, governed, sceneTier) {
  if (!regionParts.length) return domains;

  const byTier = new Map();
  // Keep equal ambient and suppressed tiers separate: only ambient Dim is liftable.
  const add = (tier, paths, ambient) => {
    const key = tier * 2 + Number(ambient);
    const hit = byTier.get(key);
    if (hit) hit.paths.push(...paths);
    else byTier.set(key, { tier, paths: [...paths], ambient });
  };

  for (const part of regionParts) add(part.tier, part.paths, false);

  // The open ground, disjoint from the regions.
  const open = domains?.list ?? [{ tier: sceneTier, paths: [ambientDomain(SCALE)].filter(Boolean) }];
  for (const domain of open) {
    if (!domain.paths.length) continue;
    const rest = governed.length ? difference(domain.paths, governed) : domain.paths;
    if (rest.length) add(domain.tier, rest, true);
  }

  const regionBox = boundsOfPaths(regionParts.flatMap((p) => p.paths));
  const box = domains
    ? {
        minX: Math.min(domains.box.minX, regionBox.minX),
        minY: Math.min(domains.box.minY, regionBox.minY),
        maxX: Math.max(domains.box.maxX, regionBox.maxX),
        maxY: Math.max(domains.box.maxY, regionBox.maxY),
      }
    : regionBox;

  return { list: [...byTier.values()], box };
}

/**
 * Give every emitter-drawn cell the ambient tier it stands on, splitting it where it crosses
 * domains. The renderer's `levelForTier(target, background)` needs the local background. `stack`
 * cells are stamped where made; `ambient` and `dark` need nothing.
 *
 * @param {object[]} cells
 * @param {object|null} domains
 * @param {number} sceneTier
 * @returns {object[]}
 */
function stampDomains(cells, domains, sceneTier) {
  if (!domains) return cells;

  const out = [];
  // Each holed ring's domain when the ring, holes and all, lies wholly inside one; else null.
  const net = (paths) => Math.abs(paths.reduce((sum, p) => sum + ClipperLib.Clipper.Area(p), 0));
  const homes = new Map();
  const homeOf = (whole) => {
    if (homes.has(whole)) return homes.get(whole);
    let home = null;
    const ring = [whole.outer, ...whole.holes].map((polygon) => toClipperPath(polygon, SCALE)).filter((p) => p?.length);
    const full = ring.length ? net(ring) : 0;
    if (full > 0) {
      for (const domain of domains.list) {
        const part = intersection(ring, domain.paths);
        if (!part.length) continue;
        if (Math.abs(full - net(part)) <= full * 1e-4) home = domain;
        break;
      }
    }
    homes.set(whole, home);
    return home;
  };

  for (const cell of cells) {
    if (cell.kind !== "clip" && cell.kind !== "reduced") {
      out.push(cell);
      continue;
    }

    // A piece of a holed ring wholly in one domain keeps its `whole`, tested on the whole ring.
    const home = cell.whole ? homeOf(cell.whole) : null;
    if (home) {
      out.push({ ...cell, base: home.tier, baseAmbient: home.ambient !== false, clipped: true });
      continue;
    }

    // §9.13: memoized, returning the same objects so `clip.assign` does not restage.
    const { ref, version } = stampKey(cell);
    const memo = ref ? stampMemo.get(ref) : null;
    if (memo && (memo.version === version) && (memo.domains === domains) && (memo.sceneTier === sceneTier)) {
      for (const part of memo.parts) out.push({ ...cell, ...part });
      continue;
    }
    const parts = [];

    const path = toClipperPath(cell.polygon, SCALE);
    // Nowhere near a region: the scene's own ambient, no Clipper.
    if (!path?.length || !boxesOverlap(boundsOf(path), domains.box)) {
      parts.push({ base: sceneTier, baseAmbient: true });
    } else {
      for (const domain of domains.list) {
        const part = intersection([path], domain.paths);
        if (!part.length) continue;
        // Source cells must be one ring (§6.2.1).
        for (const { polygon, whole } of sourcePieces(part)) {
          // §4.4c: ambient unless `groundDomains` says otherwise.
          parts.push({ polygon, whole, base: domain.tier, baseAmbient: domain.ambient !== false, clipped: true });
        }
      }
    }
    if (ref) stampMemo.set(ref, { version, domains, sceneTier, parts });
    for (const part of parts) out.push({ ...cell, ...part });
  }
  return out;
}

/**
 * Does a domain need a ground cell of its own? A lit tier, or any tier differing from the scene's:
 * the mesh is what tells §7.0's threshold to discard global light there.
 */
const domainNeedsCell = (tier, base) => tierCeiling(tier) > 0 || tier !== base;

/**
 * What the open ground is worth, whether or not a global light source exists. The tier comes from
 * the scene's darkness and its areas, not the source, so ground cells are emitted with global light
 * off too. The live `ambient.brightnessAt()` is preferred where the entry exists.
 */
const groundBrightness = (ambient) => (ambient ? ambient.brightnessAt() : ambientBrightness());

/** Everything outside a domain, as a clip for `emitStacks`. */
function outsideOf(domain, scale) {
  const hit = outsideMemo.get(domain);
  if (hit?.scale === scale) return hit.paths;
  const rect = ambientDomain(scale);
  const paths = rect ? difference([rect], domain.paths) : [];
  outsideMemo.set(domain, { scale, paths });
  return paths;
}

/* -------------------------------------------- */
/*  Memos across recomputes – DESIGN.md §9.13   */
/* -------------------------------------------- */

// Memos carried across recomputes, keyed on objects that change only with their input, so a
// recompute while one torch walks redoes that torch's share.

/** `outsideOf` per domain object. Domains are cached below, so this hits across recomputes. */
const outsideMemo = new WeakMap();

/** {@link ambientDomains}, on the areas' version, the scene tier, the scale, and the scene rect. */
let domainsMemo = null;
function ambientDomainsCached(scale, base) {
  const rect = canvas?.dimensions?.sceneRect;
  const key = `${areas.version()}|${base}|${scale}|${rect?.x},${rect?.y},${rect?.width},${rect?.height}`;
  if (domainsMemo?.key === key) return domainsMemo.value;
  const value = ambientDomains(scale, base);
  domainsMemo = { key, value };
  return value;
}

/**
 * {@link stampDomains}' split of one cell. Keyed on the source with its shape version when the cell
 * is the source's own shape (the no-suppressor path), on the polygon object otherwise.
 */
const stampMemo = new WeakMap();
const stampKey = (cell) => {
  const source = cell.emitter?.source;
  return (source && (cell.polygon === source.shape)) ? { ref: source, version: shapeVersion(source) } : { ref: cell.polygon, version: 0 };
};

/** {@link bandPaths} per source, on its shape version and the inputs beside the shape that it reads. */
const bandMemo = new WeakMap();
function zonesCached(emitter, emission) {
  const source = emitter.source;
  const key = `${shapeVersion(source)}|${emission.inner}|${source?.x}|${source?.y}|${sunken.reachOf(emitter)?.key ?? ""}`;
  const hit = source ? bandMemo.get(source) : null;
  if (hit?.key === key) return hit;
  const result = { key, paths: bandPaths(emitter, emission) };
  if (source) bandMemo.set(source, result);
  return result;
}

/** Two bands' overlap, per pair of cached band path arrays. Independent of the domain, so it also hits
 * across the once-per-domain `emitStacks` runs within one recompute. */
const pairMemo = new WeakMap();
// An uncut intersection is immutable and shared until a contributing footprint
// changes. Keep its rings and any bounds for further bands for that same lifetime.
const stackGeometry = new WeakMap();
function pairIntersection(a, b, trim = false) {
  let row = pairMemo.get(a);
  if (!row) pairMemo.set(a, (row = new WeakMap()));
  let inside = row.get(b);
  if (!inside) {
    const clip = trim ? trimToScanlines(b, boundsOfPaths(a)) : b;
    row.set(b, (inside = intersection(a, clip)));
  }
  return inside;
}

/**
 * What one recompute works from, shared by its phases.
 *
 * @typedef {object} ComputeContext
 * @property {Cell[]} cells  Filled in phase order
 * @property {boolean} filter  The `tight` bounds pre-filter (§9.6)
 * @property {object[]} emitters  Every light with a shape, global illumination excluded
 * @property {object|null} ambient  Global illumination's emitter
 * @property {number} sceneTier  The scene's ambient tier
 * @property {object|null} domains  Its split by §10.7 areas, `null` with none
 */

/** On `shape`, so the fast path never builds a Clipper path. */
const hasShape = (e) => e.shape?.points?.length > 0;

/**
 * Emit a ground fill with its holes intact, unsplit: an ambient cell is a mesh (§7.0), and earcut
 * takes holes natively. Splitting it left full-width cuts across the map. One cell per outer ring,
 * holes assigned by containment.
 *
 * @param {ComputeContext} ctx
 */
function pushAmbient(ctx, paths, emitter, tier, spill = false) {
  // §4.4c: an `ambient` cell is the ground itself. `tier` stays the base for bands and transforms.
  const seen = lowLightAmbient(tier);
  for (const { outer, holes } of groupRings(toPolygons(paths))) {
    ctx.cells.push({
      kind: "ambient",
      polygon: outer,
      holes,
      // For the painter: §3.4's bands get a wider feather than ordinary ground.
      spill,
      emitter,
      suppressor: null,
      emission: null,
      tier: seen,
    });
  }
}

/**
 * The ambient tier a light's zones stand on, for `levels.levelForTier`: one tier per emitter,
 * from its origin (§6.3). With the scene's tier inside an area, `levelForTier`'s `UNLIT`
 * shortcut stops firing and zones double-count.
 *
 * @param {ComputeContext} ctx
 * @param {object|null} emitter
 * @returns {number}
 */
function baseFor(ctx, emitter) {
  // No areas: `sceneTier` is right.
  if (!ctx.domains) return ctx.sceneTier;
  // The origin, as `registry.markOriginSuppression` reads it.
  const x = emitter?.source?.x;
  const y = emitter?.source?.y;
  if (!Number.isFinite(x) || !Number.isFinite(y)) return ctx.sceneTier;
  return areas.ambientTierAt({ x, y }, ctx.sceneTier);
}

/**
 * A light that nothing removes light from: its own outline, by identity, which tells `clip.assign`
 * this is not a clip.
 *
 * @param {ComputeContext} ctx
 */
function pushWholeLight(ctx, emitter) {
  ctx.cells.push({
    kind: "clip",
    polygon: emitter.shape,
    emitter,
    suppressor: null,
    emission: emitter.emission,
    clipped: false,
    base: baseFor(ctx, emitter),
  });
}

/** {@link sourcePieces} per path list. */
const pieceMemo = new WeakMap();

/**
 * A light no darkness touches: whole, or cut around sunken ground with a `reduced` cell for each floor
 * it reaches (§3.6.1).
 *
 * @param {ComputeContext} ctx
 */
function pushOpenLight(ctx, emitter) {
  const reach = sunken.reachOf(emitter);
  if (!reach) return pushWholeLight(ctx, emitter);
  pushPieces(ctx, "clip", reach.flat, emitter, null, emitter.emission, undefined, true);
  for (const floor of reach.floors) {
    pushPieces(ctx, "reduced", floor.paths, emitter, null, floor.emission, undefined, true);
  }
}

/**
 * One cell per source piece of `paths`.
 *
 * @param {ComputeContext} ctx
 */
function pushPieces(ctx, kind, paths, emitter, suppressor, emission, tier, clipped = false, bite = null) {
  const base = baseFor(ctx, emitter);
  // Memoized on the paths, so ground that didn't change keeps its polygons (§9.13).
  let pieces = pieceMemo.get(paths);
  if (!pieces) pieceMemo.set(paths, (pieces = sourcePieces(paths)));
  for (const { polygon, whole } of pieces) {
    ctx.cells.push({ kind, polygon, whole, emitter, suppressor, emission, tier, clipped, base, bite });
  }
}

/**
 * Compute the whole-scene cell decomposition.
 *
 * @param {object} [options]
 * @param {boolean} [options.filter=true] - Apply the `tight` bounds pre-filter (§9.6).
 *   Off is for measurement and debugging only; it produces identical cells.
 * @returns {{generation: number, cells: Cell[], shadowCells: Cell[], stats: object}}
 */
export function compute({ filter = true } = {}) {
  const t0 = performance.now();
  opCount = 0;
  holeCount = 0;
  droppedHoles = 0;

  // Global illumination stays out of the emitter loop but has a `shape` (the scene rect), so
  // `ambient.path()` works. `activeEmitters`: a light put out at its origin has no cells (§3.3.1).
  const all = registryEmitters();
  const emitters = all.filter((e) => !e.isGlobal && hasShape(e));
  const ambient = all.find((e) => e.isGlobal) ?? null;

  // Strongest first, for `carveRegions`.
  const suppressors = [...registrySuppressors()].filter(hasShape).sort(compareBlockers);

  const sceneTier = ambientTier();
  const domains = ambientDomainsCached(SCALE, sceneTier);

  /** @type {ComputeContext} */
  const ctx = { cells: [], filter, emitters, ambient, sceneTier, domains };

  if (!suppressors.length) return computeUnsuppressed(ctx, t0);

  const carved = carveRegions(suppressors);
  const regions = resolveRegions(carved.regions, emitters, suppressors);
  const clips = pushLightCells(ctx, carved.regions);

  // The whole effective region, nothing subtracted: blocked emitters contribute nothing, survivors
  // stand on it (§4.1).
  const ambientB = ambient ? ambient.brightnessAt() : 0;
  const regionParts = pushDarkCells(ctx, regions, ambientB, suppressors);

  // The complement of the effective regions, so a daylight-cancelled slice stays lit. Unioned once.
  const governed = union(regions.map((r) => r.effective).filter((p) => p.length).flat());

  // Darkness regions are grounds too (§4.1.1a), for stamping only. Same op count with no darkness.
  const ground = groundDomains(domains, regionParts, governed, sceneTier);

  pushOpenGround(ctx, governed);

  const stacks = stackCells(ctx, governed, clips, regionParts);
  for (const cell of stacks) ctx.cells.push(cell);

  const shadows = shadowCells(ctx, regionParts, stacks, clips);
  return finish(stampDomains(ctx.cells, ground, sceneTier), t0, {
    filtered: filter,
    emitters: emitters.length,
    suppressors: suppressors.length,
    regions: regions.length,
    stacks: stacks.length,
    domains: domains?.list.length ?? 0,
    // Distinct ground tiers, regions included.
    grounds: ground?.list.length ?? 0,
    ambientB: +ambientB.toFixed(3),
  }, shadows);
}

/**
 * {@link compute} with no suppressor: every emitter renders untouched, with no Clipper op and no
 * path built. The source's own polygon is the cell.
 *
 * @param {ComputeContext} ctx
 * @param {number} t0
 */
function computeUnsuppressed(ctx, t0) {
  const { cells, filter, emitters, ambient, sceneTier, domains } = ctx;

  for (const emitter of emitters) pushOpenLight(ctx, emitter);

  // Nothing governs any part of the scene: the ambient cell is the scene rect, no Clipper.
  if (!domains) {
    const B = groundBrightness(ambient);
    const rect = canvas?.dimensions?.sceneRect;
    // Painted even when fully dark (§7.0 step 6).
    if (rect) {
      cells.push({
        kind: "ambient",
        polygon: rect.toPolygon(),
        emitter: ambient,
        suppressor: null,
        emission: null,
        // §4.4c, as `pushAmbient` applies it; this branch builds its cell inline.
        tier: lowLightAmbient(tierOf(B)),
      });
    }
  } else {
    // Ambient areas (§10.7), each already its painted shape.
    for (const domain of domains.list) {
      if (!domainNeedsCell(domain.tier, sceneTier)) continue;
      pushAmbient(ctx, domain.paths, ambient, domain.tier, domain.derived);
    }
  }

  // Band overlaps (§3.2.1), once per domain since a band raises from its ground. Self-cancels
  // below two bands.
  const soloStacks = [];
  if (!domains) soloStacks.push(...emitStacks(emitters, sceneTier, []));
  else {
    for (const domain of domains.list) {
      soloStacks.push(...emitStacks(emitters, domain.tier, outsideOf(domain, SCALE)));
    }
  }
  for (const cell of soloStacks) cells.push(cell);

  return finish(stampDomains(cells, domains, sceneTier), t0, {
    filtered: filter,
    emitters: emitters.length,
    suppressors: 0,
    stacks: soloStacks.length,
    // Distinct ambient tiers; 0 means no §10.7 area.
    domains: domains?.list.length ?? 0,
    ambientB: ambient ? +ambient.brightnessAt().toFixed(3) : 0,
  });
}

/** Keep the actual surviving polygons for stacks as well as individual source rendering. */
function pushLightCells(ctx, regions) {
  const clips = new Map();
  const cache = new Map();
  for (const emitter of ctx.emitters) {
    const path = emitter.path(SCALE);
    const { paths, boxes, penetrating } = classifyRegions(emitter, regions, cache);
    let remove = ctx.filter && !touchesAny(boundsOf(path), boxes) ? [] : paths;
    if (penetrating.length && (emitter.source.radius ?? 0) > emitter.cancelRadius) {
      remove = [...remove, ...difference(penetrating, emitter.cancelPaths(SCALE))];
    }
    if (!remove.length) {
      pushOpenLight(ctx, emitter);
    } else {
      const reach = sunken.reachOf(emitter);
      const outline = reach?.flat ?? [path];
      const lit = withoutSlivers(difference(outline, remove));
      // What was taken, for the light's color to fade into (`render/cut-feather.mjs`); only here is a
      // darkness's cut distinguishable from an area seam.
      clips.set(emitter, reach ? lit.slice() : lit);
      const rings = lit.length ? toPolygons(difference(outline, lit)) : [];
      const bite = rings.length ? { rings, outline: emitter.shape } : null;
      pushPieces(ctx, "clip", lit, emitter, null, emitter.emission, undefined, true, bite);
      for (const floor of reach?.floors ?? []) {
        const left = withoutSlivers(difference(floor.paths, remove));
        clips.get(emitter).push(...left);
        pushPieces(ctx, "reduced", left, emitter, null, floor.emission, undefined, true);
      }
    }
  }

  return clips;
}

/** Within each blocking region a lower-level spell may cast a deeper shadow.
 * Consider every magical source, including those completely covered during the
 * first carve. Only split geometry for a genuinely stronger overlapping effect. */
function pushDarkCells(ctx, regions, ambientB, suppressors) {
  const bases = ctx.domains && ctx.ambient
    ? ctx.domains.list.map((d) => ({ paths: d.paths, B: tierCeiling(d.tier) }))
    : [{ paths: null, B: ambientB }];
  const parts = [];
  const spells = suppressors.filter(magicalDarkness);
  const rooms = suppressors.filter(mundaneDarkness);

  const paint = (source, area, blocker, B) => {
    if (!area.length) return;
    const tier = resolveTier(B, { floor: source.floor });
    pushPieces(ctx, "dark", area, null, source, null, tier, true);
    parts.push({ tier, paths: area, suppressor: source, blocker });
  };

  // Choose the darkest independent reduction at each point, including a
  // weaker-level source entirely inside the strongest blocker's outline.
  function partition(region, rest, ordered, accept) {
    for (const candidate of ordered) {
      if (!rest.length) return;
      if (candidate === region.suppressor) {
        accept(candidate, rest);
        return;
      }
      const outline = candidate.path(SCALE);
      if (!outline || !touchesAny(boundsOf(outline), region.boxes)) continue;
      const affected = intersection(rest, [outline]);
      if (!affected.length) continue;
      accept(candidate, affected);
      rest = difference(rest, [outline]);
    }
    if (rest.length) accept(null, rest);
  }

  for (const { paths, B } of bases) {
    rooms.sort((a, b) => compareReductions(a, b, B));
    let sortedAt;
    for (const region of regions) {
      const area = paths ? intersection(region.effective, paths) : region.effective;
      const blocker = region.suppressor;
      if (!magicalDarkness(blocker) && !mundaneDarkness(blocker)) {
        paint(blocker, area, blocker, applyTransform(B, blocker.transform, blocker.floor));
        continue;
      }
      partition(region, area, rooms, (room, piece) => {
        const ground = room ? applyTransform(B, room.transform, room.floor) : B;
        if (mundaneDarkness(blocker)) return paint(room, piece, blocker, ground);
        if (ground !== sortedAt) {
          spells.sort((a, b) => compareReductions(a, b, ground));
          sortedAt = ground;
        }
        partition(region, piece, spells, (spell, covered) => {
          const reduced = applyTransform(ground, spell.transform, spell.floor);
          if (room && reduced > ground) paint(room, covered, blocker, ground);
          else paint(spell, covered, blocker, reduced);
        });
      });
    }
  }
  return parts;
}

/**
 * `ambient` cells: everywhere a suppressor does not govern. DESIGN.md §7.0.
 *
 * @param {ComputeContext} ctx
 * @param {object[]} governed  The union of every region's effective paths
 */
function pushOpenGround(ctx, governed) {
  const { ambient, sceneTier, domains } = ctx;

  if (!domains) {
    // No `ambientB > 0` guard (§7.0 step 6): `MIN_COLOR` meshes need an opaque base.
    const rect = ambientDomain(SCALE);
    if (rect?.length) {
      const open = governed.length ? difference([rect], governed) : [rect];
      pushAmbient(ctx, open, ambient, tierOf(groundBrightness(ambient)));
    }
    return;
  }

  // The same complement, per domain (§10.7).
  for (const domain of domains.list) {
    if (!domainNeedsCell(domain.tier, sceneTier)) continue;
    const open = governed.length ? difference(domain.paths, governed) : domain.paths;
    // Hard unless the domain owes its tier to a computed area.
    if (open.length) pushAmbient(ctx, open, ambient, domain.tier, domain.derived);
  }
}

/** All stack passes use exactly the same clipped footprints as individual lights. */
function stackCells(ctx, governed, clips, regionParts) {
  const { emitters, sceneTier, domains } = ctx;
  const stacks = [];
  const stackPass = (tier, clip, ambient) => {
    stacks.push(...emitStacks(emitters, tier, clip, ambient, clips));
  };
  if (!domains) stackPass(sceneTier, governed, true);
  else for (const domain of domains.list) {
    stackPass(domain.tier, [...governed, ...outsideOf(domain, SCALE)], true);
  }
  for (const part of regionParts) {
    const blocks = eligibilityFn(part.blocker.eligibility);
    const survivors = emitters.filter((e) => !blocks(e, part.blocker));
    if (survivors.length < 2) continue;
    stacks.push(...emitStacks(survivors, part.tier, outsideOf(part, SCALE), false, clips));
  }

  return stacks;
}

/* -------------------------------------------- */
/*  Band stacking – §3.2.1                      */
/* -------------------------------------------- */

/**
 * One fixed seed plus at most three useful increases from Dark to Bright.
 */
const MAX_STACK_DEPTH = 4;

/** A band's bounding box, without Clipper, for the `O(n²)` pairwise rejection. */
function bandBox(emitter) {
  const bounds = emitter.shape?.getBounds?.();
  if (!bounds) return null;
  return {
    minX: Math.round(bounds.x * SCALE),
    minY: Math.round(bounds.y * SCALE),
    maxX: Math.round(bounds.right * SCALE),
    maxY: Math.round(bounds.bottom * SCALE),
  };
}

/** Use the very same surviving footprints in both stacks and shadow ranks. */
function zonePaths(emitter, emission, clips, inner) {
  let lit = clips?.get(emitter);
  if (lit && !lit.length) return [];
  const zones = zonesCached(emitter, emission);
  // Clipping recreates arrays even on an unchanged frame. Retain just the
  // last footprint per source so both zones can reuse their intersections.
  if (lit && lit !== zones.lit) {
    const old = zones.lit;
    if (old?.length === lit.length && lit.every((p, i) => sameRing(p, old[i]))) lit = old;
    else zones.lit = lit;
  }
  if (!inner) return zones.paths && lit ? pairIntersection(zones.paths, lit) : zones.paths ?? [];
  if (!zones.inner) {
    const reach = sunken.reachOf(emitter);
    const full = reach ? [...reach.flat, ...reach.floors.flatMap(f => f.paths)] : [emitter.path(SCALE)];
    zones.inner = zones.paths ? difference(full, zones.paths) : full;
  }
  return lit ? pairIntersection(zones.inner, lit) : zones.inner;
}

const sameRing = (a, b) => a.length === b.length && a.every((p, i) => p.X === b[i].X && p.Y === b[i].Y);

// A small shadow moving inside Daylight can otherwise force hundreds of
// stationary overlaps through Clipper again. Factor out only interior holes.
// If a contour changes at all, keep the normal surviving-path intersection.
function interiorCuts(emitter, emission, paths) {
  const zones = zonesCached(emitter, emission);
  if (paths.length <= zones.paths.length) return null;
  const holes = paths.slice();
  for (const ring of zones.paths) {
    const i = holes.findIndex(p => sameRing(p, ring));
    if (i < 0) return null;
    holes.splice(i, 1);
  }
  const old = zones.cut;
  if (old?.holes.length === holes.length && holes.every((p, i) => sameRing(p, old.holes[i]))) return old;
  zones.cut = { raw: zones.paths, holes, boxes: holes.map(boundsOf), results: new WeakMap() };
  // A new band has no reusable overlaps yet. If just the hole moves next,
  // keep the raw intersections and subtract the changing hole separately.
  if (!old && holes.length === 1) zones.cut.clear = clearAround(zones.paths, zones.cut.boxes[0]);
  return zones.cut;
}

// Keep a box around a single hole that no original band edge enters.
// Leave two integer units for rounding at the two clipping boundaries.
function clearAround(rings, hole) {
  const room = { minX: -Infinity, maxX: Infinity, minY: -Infinity, maxY: Infinity };
  for (const ring of rings) {
    let a = ring[ring.length - 1];
    for (const b of ring) {
      const left = hole.minX - Math.max(a.X, b.X);
      const right = Math.min(a.X, b.X) - hole.maxX;
      const top = hole.minY - Math.max(a.Y, b.Y);
      const bottom = Math.min(a.Y, b.Y) - hole.maxY;
      const side = Math.max(left, right, top, bottom);
      if (side <= 2) return null;
      const gap = side - 2;
      if (left === side) room.minX = Math.max(room.minX, hole.minX - gap);
      else if (right === side) room.maxX = Math.min(room.maxX, hole.maxX + gap);
      else if (top === side) room.minY = Math.max(room.minY, hole.minY - gap);
      else room.maxY = Math.min(room.maxY, hole.maxY + gap);
      a = b;
    }
  }
  return room;
}

// If one edge meets both boundaries, clipping twice can round differently.
function separateEdges(paths, hole, room) {
  for (const path of paths) {
    let a = path[path.length - 1];
    for (const b of path) {
      const minX = Math.min(a.X, b.X), maxX = Math.max(a.X, b.X);
      const minY = Math.min(a.Y, b.Y), maxY = Math.max(a.Y, b.Y);
      if (maxX >= hole.minX && minX <= hole.maxX && maxY >= hole.minY && minY <= hole.maxY &&
          (minX < room.minX || maxX > room.maxX || minY < room.minY || maxY > room.maxY)) return false;
      a = b;
    }
  }
  return true;
}

// Skip runs wholly above or below the overlap. Keep both endpoints
// of each crossing edge and every scanline within the overlap. Trimming
// horizontally too can change Clipper's rounding on those scanlines.
function trimToScanlines(paths, { minY, maxY }) {
  return paths.map(ring => {
    const kept = [];
    for (let i = 0; i < ring.length; i++) {
      const p = ring[i];
      if (i && i + 1 < ring.length) {
        const prev = ring[i - 1].Y;
        const next = ring[i + 1].Y;
        if (Math.max(prev, p.Y, next) < minY - 1 || Math.min(prev, p.Y, next) > maxY + 1) continue;
      }
      kept.push(p);
    }
    return kept.length >= 3 ? kept : ring;
  });
}

function stackIntersection(paths, band) {
  if (!band.cut) return pairIntersection(paths, band.paths, band.clipped);
  const { raw, holes, boxes, results, clear } = band.cut;
  if (clear && separateEdges(paths, boxes[0], clear)) return pairIntersection(paths, band.paths, true);
  const inside = pairIntersection(paths, raw);
  if (!inside.length) return inside;
  let result = results.get(inside);
  if (!result) {
    result = touchesAny(boundsOfPaths(inside), boxes) ? difference(inside, holes) : inside;
    results.set(inside, result);
  }
  return result;
}

/** A penetrating light stands on the reduced ground but changes the shadow that
 * area casts. Split only affected darkness, brightest surviving contribution first.
 * Keep the original ground intact for the texture, ramps and later additions. */
function shadowCells(ctx, parts, stacks, clips) {
  if (!parts.length) return [];
  const shadows = { cells: [], sceneTier: ctx.sceneTier };
  for (const part of parts) {
    const lit = new Map();
    const add = (tier, paths) => {
      if (tier <= part.tier || !paths.length) return;
      if (!lit.has(tier)) lit.set(tier, []);
      lit.get(tier).push(...paths);
    };
    const bounds = boundsOfPaths(part.paths);
    const blocks = eligibilityFn(part.blocker.eligibility);
    for (const e of ctx.emitters) {
      if (blocks(e, part.blocker) || clips.get(e)?.length === 0) continue;
      const box = bandBox(e);
      if (box && !boxesOverlap(box, bounds)) continue;
      const light = e.emission;
      if (light.inner > 0 && light.tier > part.tier) {
        add(light.tier, zonePaths(e, light, clips, true));
      }
      const band = raiseTier(part.tier, light.steps, light.cap);
      if (band > part.tier && light.outer > light.inner) {
        add(band, zonePaths(e, light, clips, false));
      }
    }
    for (const cell of stacks) {
      if (cell.baseAmbient || cell.base !== part.tier) continue;
      add(cell.tier, [cell.polygon, ...cell.holes].map((p) => toClipperPath(p, SCALE)));
    }
    let rest = part.paths;
    for (let tier = TIER.BRIGHT; tier > part.tier && rest.length; tier--) {
      if (!lit.has(tier)) continue;
      const inside = intersection(rest, lit.get(tier));
      if (!inside.length) continue;
      pushPieces(shadows, "dark", inside, null, part.suppressor, null, tier, true);
      rest = difference(rest, inside);
    }
    if (rest.length) pushPieces(shadows, "dark", rest, null, part.suppressor, null, part.tier, true);
  }
  return shadows.cells;
}

/**
 * The annulus a light raises the level across: its swept shape (occlusion inherited) less its inner
 * disc, which the source draws natively.
 */
function bandPaths(emitter, emission) {
  const path = emitter.path(SCALE);
  if (!path?.length) return null;
  const band = (outline, inner) => {
    if (!(inner > 0) || !outline.length) return outline;
    // Foundry's density heuristic (`circle-extension.mjs:138`).
    const core = new PIXI.Circle(emitter.source.x, emitter.source.y, inner).toPolygon({
      density: PIXI.Circle.approximateVertexDensity(inner),
    });
    return difference(outline, [toClipperPath(core, SCALE)]);
  };
  // §3.6.1: sunken ground has a band of its own.
  const reach = sunken.reachOf(emitter);
  const paths = [...band(reach?.flat ?? [path], emission.inner)];
  if (reach) paths.push(...reach.floors.flatMap((floor) => band(floor.paths, floor.emission.inner)));
  return paths.length ? paths : null;
}

/**
 * Cells where relative increases combine with other increases or fixed light. The illumination layer blends
 * `MAX_COLOR` (`base-light-source.mjs:72`), so a sum cannot show on its own; the shader floors
 * zones at the background, so painting the overlap into the darkness-level texture at the summed
 * tier gives the right pixel.
 *
 * Combinations, not a coverage count (`steps` and `cap` are per source), bounded cheapest first:
 *
 *   1. Fewer than two sources or no eligible band: nothing.
 *   2. Bounding boxes before any Clipper call.
 *   3. Bounding boxes per combination as the search deepens.
 *   4. Depth, at {@link MAX_STACK_DEPTH}.
 *
 * Emitted nested, not disjoint: the darkness-level container sorts so the brighter overlap wins
 * (`illumination-effects.mjs:106-110`).
 *
 * @param {object[]} emitters
 * @param {number} base - The ambient tier these bands raise from
 * @param {object[]} governed - Suppressor regions, as Clipper paths. Where a darkness governs, the
 *   `dark` cells have already said what the ground is.
 * @returns {object[]} Cells of kind `stack`
 */
function emitStacks(emitters, base, governed, baseAmbient = true, clips = null) {
  if (emitters.length < 2) return [];

  // A fixed inner zone can supply a brighter starting tier to another light's
  // outer band. At most one such seed is useful, since fixed tiers combine by max.
  const candidates = [];
  let maxCap = base;
  for (const emitter of emitters) {
    if (clips?.get(emitter)?.length === 0) continue;
    const emission = normaliseEmission(emitter.emission);
    const band = emission.steps > 0 && emission.outer > emission.inner && emission.cap > base;
    if (!band && !(emission.inner > 0 && emission.tier > base)) continue;
    const box = bandBox(emitter);
    if (!box) continue;
    candidates.push({ emitter, emission, box, band });
    if (band) maxCap = Math.max(maxCap, Math.min(TIER.BRIGHT, emission.cap));
  }
  if (maxCap <= base || candidates.length < 2) return [];

  const bands = [];
  const seeds = [];
  for (const c of candidates) {
    const { emitter, emission, box } = c;
    const seed = emission.inner > 0 && emission.tier > base && emission.tier < maxCap;
    if (!c.band && !seed) continue;
    if (!candidates.some((other) => other !== c && boxesOverlap(box, other.box))) continue;
    if (c.band) {
      const paths = zonePaths(emitter, emission, clips, false);
      if (paths.length) {
        const clipped = clips?.has(emitter);
        const cut = clipped ? interiorCuts(emitter, emission, paths) : null;
        bands.push({ ...c, paths, cut, clipped });
      }
    }
    if (seed && candidates.some((other) => other !== c && other.band &&
        other.emission.cap > emission.tier && boxesOverlap(box, other.box))) {
      const paths = zonePaths(emitter, emission, clips, true);
      if (paths.length) seeds.push({ ...c, paths });
    }
  }
  if (!bands.length) return [];
  bands.sort((a, b) => a.emission.cap - b.emission.cap);
  // After reaching Normal, jump over the remaining Normal-capped bands.
  const firstHigher = [];
  for (let tier = TIER.DARK; tier < maxCap; tier++) {
    const first = bands.findIndex(b => b.emission.cap > tier);
    firstHigher[tier] = first < 0 ? bands.length : first;
  }

  const cells = [];
  // Each nested intersection must improve its starting tier. The renderer
  // already takes the brightest of the individual contributions and stacks.
  const extend = (start, paths, box, tier, contributors, steps) => {
    if (tier >= maxCap || contributors.length >= MAX_STACK_DEPTH) return;
    for (let j = Math.max(start, firstHigher[tier] ?? 0); j < bands.length; j++) {
      const next = bands[j];
      const light = next.emission;
      if (light.cap <= tier || contributors[0] === next.emitter || !boxesOverlap(box, next.box)) continue;
      const raised = raiseTier(tier, light.steps, light.cap);
      // If this band reaches the same tier alone its own branch covers all extensions.
      if (raised <= raiseTier(base, light.steps, light.cap)) continue;
      const inside = stackIntersection(paths, next);
      if (!inside.length) continue;
      const open = governed.length ? difference(inside, governed) : inside;
      if (!open.length) continue;
      const sources = [...contributors, next.emitter];
      const sum = steps + light.steps;
      let geometry = stackGeometry.get(open);
      if (!geometry) {
        geometry = { rings: groupRings(toPolygons(open)) };
        if (open === inside) stackGeometry.set(open, geometry);
      }
      for (const { outer, holes } of geometry.rings) {
        cells.push({
          kind: "stack", polygon: outer, holes,
          emitter: null, suppressor: null, emission: null,
          tier: raised, base, baseAmbient, emitters: sources, bands: sources.length, steps: sum,
        });
      }
      if (raised < maxCap && j + 1 < bands.length) {
        geometry.bounds ??= boundsOfPaths(inside);
        extend(j + 1, inside, geometry.bounds, raised, sources, sum);
      }
    }
  };

  for (let i = 0; i < bands.length - 1; i++) {
    const { paths, box, emission, emitter } = bands[i];
    const tier = raiseTier(base, emission.steps, emission.cap);
    extend(i + 1, paths, box, tier, [emitter], emission.steps);
  }
  for (const { paths, box, emission, emitter } of seeds) {
    extend(0, paths, box, emission.tier, [emitter], 0);
  }
  return cells;
}

function finish(cells, t0, extra, shadowCells = []) {
  return {
    generation: version(),
    cells,
    shadowCells,
    stats: {
      cells: cells.length,
      byKind: cells.reduce((acc, c) => ((acc[c.kind] = (acc[c.kind] ?? 0) + 1), acc), {}),
      annuli: holeCount,
      // Nonzero: a cell is over-bright (`splitAnnuli` dropped holes).
      droppedHoles,
      ops: opCount,
      ms: +(performance.now() - t0).toFixed(2),
      ...extra,
    },
  };
}

/* -------------------------------------------- */
/*  Cache                                       */
/* -------------------------------------------- */

let cached = null;
let signature = null;

/**
 * A cheap fingerprint of everything the field's geometry depends on. The registry generation is not
 * enough: a walking torch changes the field but not the registry. Shape references and source coordinates
 * cover both new sweeps and changes in spell reach within them. Ambient brightness and §4.4c ride along: they
 * change ground cells without geometry.
 */
function currentSignature() {
  // `areas.version()`: region geometry has no per-frame object to compare.
  const parts = [version(), ambientBrightness(), areas.version(), lowLightActive(), sunken.version()];
  for (const entry of registryEmitters()) {
    // The global source is excluded: its domain is fixed and its brightness is above.
    if (entry.isGlobal) continue;
    // A fixed wall outline can hide movement, including a change of height over a pit.
    const { x, y, elevation } = entry.source;
    parts.push(entry.shape, x, y, elevation);
  }
  for (const entry of registrySuppressors()) parts.push(entry.shape);
  return parts;
}

function signatureMatches(next) {
  if (!signature || signature.length !== next.length) return false;
  for (let i = 0; i < next.length; i++) if (signature[i] !== next[i]) return false;
  return true;
}

/** JSON replacer: the animation object's `time`, and nothing else. `this` is the object holding `key`. */
function dropClock(key, value) {
  if ((key === "time") && this && ("type" in this) && ("speed" in this)) return undefined;
  return value;
}

/**
 * What the field was computed from, by value: the second check, run only when
 * {@link signatureMatches} fails (§9.12). A re-initialized light gets a new `shape` and bumps
 * `version()` whatever changed, and selecting a token re-initializes every light three times.
 * Per entry: the source object, its polygon's points, and the rest as JSON.
 */
function currentContent() {
  const entries = [];
  const add = (entry) => {
    const { source, ...rest } = entry;
    let data = null;
    try {
      // Ignores the animation clock (`data.animation.time`).
      data = JSON.stringify([rest, source?.x, source?.y, source?.elevation, source?.radius, source?.data], dropClock);
    } catch {
      // Unserializable: never equal, so the field recomputes as before.
      data = Symbol("unserializable");
    }
    entries.push({ source, points: entry.shape?.points ?? null, data });
  };
  // The global source has no local shape, but its presence changes the ground under darkness.
  let globalLight = false;
  for (const entry of registryEmitters()) {
    if (entry.isGlobal) globalLight = true;
    else add(entry);
  }
  for (const entry of registrySuppressors()) add(entry);
  return { scalars: [ambientBrightness(), areas.version(), lowLightActive(), sunken.version(), globalLight], entries };
}

function samePoints(a, b) {
  if (a === b) return true;
  if (!a || !b || (a.length !== b.length)) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** First difference between two contents, or null when equal. For {@link cacheStats}. */
function contentDiff(a, b) {
  if (!a || !b) return { reason: "no previous content" };
  if (a.entries.length !== b.entries.length) return { reason: "entry count", was: a.entries.length, now: b.entries.length };
  for (let i = 0; i < a.scalars.length; i++) {
    if (a.scalars[i] !== b.scalars[i]) return { reason: ["ambient", "areas", "lowLight", "sunken", "global light"][i], was: a.scalars[i], now: b.scalars[i] };
  }
  for (let i = 0; i < a.entries.length; i++) {
    const x = a.entries[i];
    const y = b.entries[i];
    const id = y.source?.sourceId ?? i;
    if (x.source !== y.source) return { reason: "source replaced", id };
    if (!samePoints(x.points, y.points)) {
      return { reason: "points", id, was: x.points?.length ?? null, now: y.points?.length ?? null };
    }
    if (x.data !== y.data) {
      // The first differing character, with some context either side.
      let k = 0;
      while ((k < x.data.length) && (x.data[k] === y.data?.[k])) k++;
      return { reason: "data", id, was: String(x.data).slice(Math.max(0, k - 60), k + 60), now: String(y.data).slice(Math.max(0, k - 60), k + 60) };
    }
  }
  return null;
}


/** The content the cached field was computed from; see {@link currentContent}. */
let content = null;

/** Recomputes avoided by the content check, for the console. */
const contentStats = { identityMisses: 0, contentHits: 0, recomputes: 0, mismatches: [] };

/**
 * The current field, recomputed only when something it depends on has changed. A whole-field cache
 * (§8.3).
 *
 * @returns {{generation: number, cells: Cell[], shadowCells: Cell[], stats: object}}
 */
export function get() {
  const next = currentSignature();
  if (cached && signatureMatches(next)) return cached;
  signature = next;
  // §9.12: a re-initialization that changed nothing keeps the field.
  const now = currentContent();
  if (cached) {
    contentStats.identityMisses++;
    const diff = contentDiff(content, now);
    if (!diff) {
      contentStats.contentHits++;
      return cached;
    }
    contentStats.mismatches = [...contentStats.mismatches, diff].slice(-5);
  }
  content = now;
  contentStats.recomputes++;
  return (cached = compute());
}

/** How often the field was recomputed, and how often the content check saved one. */
export const cacheStats = () => ({ ...contentStats });

/**
 * Adopt the current geometry as the baseline without recomputing the field. Re-initializing a
 * source to apply a clip allocates a new `shape`, which would invalidate the field that asked for
 * it, forever. Only suppresses a recompute this module's own re-mesh caused.
 */
export function resync() {
  signature = currentSignature();
}

/** Drop the cached field. Rarely needed: {@link get} detects its own staleness. */
export function invalidate() {
  cached = null;
  signature = null;
  content = null;
}

/** Debug readout: compute fresh and report only the statistics. */
export function stats(options) {
  return compute(options).stats;
}

/**
 * Why did a region come out the shape it did? The inputs to `resolveRegions` and the emitter
 * classification side by side, which cell counts cannot separate.
 *
 * @returns {object}
 */
export function explain() {
  const hasShape = (e) => e.shape?.points?.length > 0;
  const emitters = registryEmitters().filter((e) => !e.isGlobal && hasShape(e));
  const suppressors = [...registrySuppressors()].filter(hasShape).sort(compareBlockers);

  // Area, not path count: a bitten circle is still one path.
  const areaOf = (paths) =>
    paths.reduce((sum, p) => sum + Math.abs(ClipperLib.Clipper.Area(p)), 0) / (SCALE * SCALE);
  const pct = (a, b) => (b > 0 ? +((1 - a / b) * 100).toFixed(1) : 0);

  opCount = 0;
  holeCount = 0;
  droppedHoles = 0;
  const carved = carveRegions(suppressors);
  const live = resolveRegions(carved.regions, emitters, suppressors);

  // How much of each light survived into `clip` cells.
  const { cells } = compute();
  const clipArea = new Map();
  for (const cell of cells) {
    if (cell.kind !== "clip" || !cell.emitter) continue;
    const a = Math.abs(cell.polygon.signedArea?.() ?? 0);
    clipArea.set(cell.emitter, (clipArea.get(cell.emitter) ?? 0) + a);
  }

  return {
    ambientB: +(registryEmitters().find((e) => e.isGlobal)?.brightnessAt() ?? 0).toFixed(3),
    liveRegions: live.length,

    emitters: emitters.map((e) => {
      const full = areaOf([e.path(SCALE)]);
      const kept = clipArea.get(e) ?? 0;
      return {
        id: e.id,
        kind: e.kind,
        level: e.level,
        cancelsDarkness: countsAsDaylight(e),
        // Canceller only: `reach` after low-light vision, `cancelRadius` as authored (§4.4a).
        ...(countsAsDaylight(e)
          ? {
              reach: +(e.source.radius ?? 0).toFixed(0),
              cancelRadius: +e.cancelRadius.toFixed(0),
            }
          : {}),
        fullArea: +full.toFixed(0),
        clipArea: +kept.toFixed(0),
        removedPct: pct(kept, full),
      };
    }),

    suppressors: suppressors.map((s) => ({
      id: s.id,
      level: s.level,
      floor: s.floor,
      eligibility: s.eligibility,
    })),

    regions: carved.regions.map((r) => {
      const before = areaOf(r.paths);
      const after = areaOf(r.effective ?? []);
      return {
        suppressor: r.suppressor.id,
        breakers: [...(r.breakers ?? [])].map((e) => e.id),
        carvedArea: +before.toFixed(0),
        effectiveArea: +after.toFixed(0),
        removedPct: pct(after, before),
      };
    }),

    // Every breaker/region pair, measured. A darkness draws at `radius + padding`
    // (`point-darkness-source.mjs:132-135`), wider than the `shape` the model measures.
    overlaps: carved.regions.flatMap((r) =>
      [...(r.breakers ?? [])].map((e) => {
        const inter = intersection(r.paths, [e.path(SCALE)]);
        const dx = e.source.x - r.suppressor.source.x;
        const dy = e.source.y - r.suppressor.source.y;
        return {
          emitter: e.id,
          suppressor: r.suppressor.id,
          distance: +Math.hypot(dx, dy).toFixed(0),
          emitterRadius: +Math.sqrt(areaOf([e.path(SCALE)]) / Math.PI).toFixed(0),
          suppressorRadius: +Math.sqrt(areaOf(r.paths) / Math.PI).toFixed(0),
          // What the darkness actually draws, padding included.
          suppressorDrawnRadius: +(
            (r.suppressor.source.radius ?? 0) + (r.suppressor.source._padding ?? 0)
          ).toFixed(0),
          intersectionArea: +areaOf(inter).toFixed(0),
        };
      })
    ),
  };
}
