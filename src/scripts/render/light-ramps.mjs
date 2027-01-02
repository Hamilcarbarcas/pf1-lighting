/**
 * A light's brightness as a region in the darkness-level texture. DESIGN.md §7.0 step 6.
 *
 * A Foundry light is a radial falloff toward the background (`FALLOFF`, `SWITCH_COLOR`,
 * `FRAGMENT_END`; `base-lighting.mjs:347`, `illumination-lighting.mjs:13`), so it cannot hold a
 * fixed brightness per tier. This draws the model's two zones instead, in the texture.
 *
 * A `ClockwiseSweepPolygon` is star-shaped about its origin, so rings pulled toward the origin give
 * a radial grid of quad strips with no Clipper. The level per vertex is analytic (`|v − origin|`
 * through {@link levelAtRadius}). A light a suppressor bit into (`cell.clipped`) is cut to its cell.
 *
 * The light source still does color, animation, and revealing, handed zone tiers equal to its
 * ground (§6.2.9's `UNLIT` case). `canvas.visibility` reads the polygon, not the illumination mesh.
 */

import { MODULE_ID } from "../constants.mjs";
import {
  CLIPPER_SCALE,
  containsPoint,
  difference,
  fromClipperPaths,
  groupRings,
  intersection,
  shapeVersion,
  toClipperPath,
} from "../geometry.mjs";
import { flag } from "../settings-cache.mjs";
import { TIER, darknessTable, raiseTier } from "../model/tiers.mjs";
import { lowLightAmbient } from "../model/registry.mjs";
import { LIGHT_SORT } from "./darkness-shaders.mjs";
import * as fieldBlur from "./texture-blur.mjs";
import { levelAtDistance, width } from "./transition.mjs";

export const SETTING_LIGHT_TEXTURE = "lightsInTexture";

/** Radial subdivisions across a light's whole radius: several rings inside one transition width. */
const RADIAL_STEPS = 16;

export function isEnabled() {
  // Cached (`settings-cache.mjs`): read once per cell per pass.
  return flag(SETTING_LIGHT_TEXTURE) && flag("ambientTakeover");
}

/**
 * Are band overlaps drawn? `render/renderer.mjs` owns the setting; read by key, since that file
 * imports this one.
 */
function stacksEnabled() {
  // Owner: `SETTING_SHOW_STACKS` in `render/renderer.mjs`.
  return flag("showStackedOverlaps");
}

export function registerSettings() {
  game.settings.register(MODULE_ID, SETTING_LIGHT_TEXTURE, {
    name: "Draw lights as brightness regions",
    hint:
      "Paints each light's two zones into the same brightness map the ground uses, instead of " +
      "letting Foundry draw it as a radial falloff. A Normal-lit ring is then the same brightness " +
      "as ground at Normal, everywhere, with a controlled transition rather than a fade toward " +
      "whatever is underneath. Lights keep their colour and animation. Requires Model global " +
      "illumination.",
    scope: "world",
    // Console only.
    config: false,
    type: Boolean,
    default: true,
    onChange: () => {
      if (canvas?.ready) canvas.perception.update({ initializeLighting: true, refreshLighting: true });
    },
  });
}

/* -------------------------------------------- */
/*  The profile                                 */
/* -------------------------------------------- */

/**
 * The darkness level at a distance from the light's origin, through the shared profile (§6.4.3),
 * `trailing` so the outermost ramp finishes at the rim.
 *
 * @param {number} r - Distance from the origin, scene pixels
 * @param {{r0: number, r1: number, level: number}[]} zones
 */
export function levelAtRadius(r, zones) {
  return levelAtDistance(r, zones, { trailing: true });
}

/**
 * A light's two zones as radii and levels, plus the ground it hands back to. Radii from
 * `source.radius` and `source.ratio`, as the shader uses them. Never below the ground: a light may
 * not darken (§3.2.1). `own` takes the radii from the emission: sunken ground's are shorter (§3.6.1).
 */
function zonesFor(source, emission, base, physical, own = false) {
  const outer = own ? emission.outer : source.radius;
  if (!(outer > 0)) return null;
  const inner = own ? emission.inner : outer * (source.ratio ?? 0);

  const table = darknessTable();
  const level = (tier) => table[Math.max(tier, base)] ?? table[TIER.DARK];

  const bandTier = Math.max(
    base,
    raiseTier(physical, emission.steps ?? 1, emission.cap ?? emission.tier)
  );

  return [
    { r0: 0, r1: inner, level: level(emission.tier) },
    { r0: inner, r1: outer, level: level(bandTier) },
    // The ground the outermost ramp arrives at.
    { r0: outer, r1: Infinity, level: table[base] ?? table[TIER.DARK] },
  ];
}

/* -------------------------------------------- */
/*  Geometry                                    */
/* -------------------------------------------- */

/**
 * The light's boundary pulled in to an absolute radius, clamped per spoke: `min(m · step,
 * spokeLength)`, so every ring is a true circle where there is room. Collapsed quads rasterize to
 * nothing.
 */
function ringAt(points, origin, radius) {
  const n = points.length / 2;
  const out = new Array(n * 2);
  for (let i = 0; i < n; i++) {
    const dx = points[i * 2] - origin.x;
    const dy = points[i * 2 + 1] - origin.y;
    const r = Math.hypot(dx, dy) || 1;
    const t = Math.min(1, radius / r);
    out[i * 2] = origin.x + dx * t;
    out[i * 2 + 1] = origin.y + dy * t;
  }
  return out;
}

/**
 * Emit the radial grid of a star-shaped polygon directly as triangles.
 *
 * @remarks
 * The fast path: ring `m` is {@link ringAt} at `m · step`; a band is a quad strip, the innermost a fan.
 */
function emitStar(points, origin, out, levelAt, step) {
  const n = points.length / 2;
  if (n < 3) return;

  const base = out.vertices.length / 2;

  for (let m = 0; m <= RADIAL_STEPS; m++) {
    const ring = ringAt(points, origin, m * step);
    for (let i = 0; i < n; i++) {
      const x = ring[i * 2];
      const y = ring[i * 2 + 1];
      out.vertices.push(x, y);
      out.levels.push(levelAt(Math.hypot(x - origin.x, y - origin.y)));
    }
  }

  for (let m = 1; m <= RADIAL_STEPS; m++) {
    const inner = base + (m - 1) * n;
    const outer = base + m * n;
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n;
      out.indices.push(inner + i, outer + i, outer + j);
      out.indices.push(inner + i, outer + j, inner + j);
    }
  }
}

/**
 * The same grid, cut to a cell that is no longer star-shaped.
 *
 * @remarks
 * Only for `cell.clipped`, at `RADIAL_STEPS` boolean ops. The rings are annuli and are triangulated
 * as annuli (`groupRings`).
 */
function emitClipped(points, origin, cellPaths, out, levelAt, step) {
  const n = points.length / 2;
  if (n < 3) return;

  const clipperRing = (radius) => {
    const ring = ringAt(points, origin, radius);
    const path = new Array(n);
    for (let i = 0; i < n; i++) {
      path[i] = {
        X: Math.round(ring[i * 2] * CLIPPER_SCALE),
        Y: Math.round(ring[i * 2 + 1] * CLIPPER_SCALE),
      };
    }
    return path;
  };

  let previous = null;
  for (let m = 1; m <= RADIAL_STEPS; m++) {
    const ring = clipperRing(m * step);
    const band = previous ? difference([ring], [previous]) : [ring];
    previous = ring;
    if (!band.length) continue;

    const solution = intersection(band, cellPaths);
    if (!solution.length) continue;

    for (const group of groupRings(fromClipperPaths(solution, CLIPPER_SCALE))) {
      const ringPoly = group.outer;
      if (!(ringPoly?.points?.length >= 6)) continue;
      const flat = group.holes?.length ? Array.from(ringPoly.points) : ringPoly.points;
      const holeIndices = [];
      for (const hole of group.holes ?? []) {
        if (!(hole?.points?.length >= 6)) continue;
        holeIndices.push(flat.length / 2);
        for (const value of hole.points) flat.push(value);
      }

      const indices = PIXI.utils.earcut(flat, holeIndices.length ? holeIndices : null, 2);
      if (!indices.length) continue;

      const start = out.vertices.length / 2;
      for (let i = 0; i < flat.length; i += 2) {
        out.vertices.push(flat[i], flat[i + 1]);
        out.levels.push(levelAt(Math.hypot(flat[i] - origin.x, flat[i + 1] - origin.y)));
      }
      for (const index of indices) out.indices.push(start + index);
    }
  }
}

/**
 * The two zones as flat regions, the §6.4.4 path: the inner circle cut to what the light covers, and
 * the band the rest. `density: 120` decides whether the inner boundary reads as a circle.
 */
function emitFlat(cell, source, zones, out) {
  const region = [];
  const base = cell.clipped && cell.polygon ? cell.polygon : source.shape;
  const path = toClipperPath(base, CLIPPER_SCALE);
  if (path.length < 3) return;
  region.push(path);
  for (const hole of cell.clipped ? (cell.holes ?? []) : []) {
    const p = toClipperPath(hole, CLIPPER_SCALE);
    if (p.length >= 3) region.push(p);
  }

  const inner = zones[0].r1;
  const disc =
    inner > 0
      ? intersection(
          [toClipperPath(new PIXI.Circle(source.x, source.y, inner).toPolygon({ density: 120 }), CLIPPER_SCALE)],
          region
        )
      : [];

  // Cut rather than drawn underneath, so the blur sees one boundary at each radius.
  const band = disc.length ? difference(region, disc) : region;

  const add = (paths, level) => {
    for (const { outer, holes } of groupRings(fromClipperPaths(paths, CLIPPER_SCALE))) {
      if (!(outer?.points?.length >= 6)) continue;
      const points = holes?.length ? Array.from(outer.points) : outer.points;
      const holeIndices = [];
      for (const hole of holes ?? []) {
        if (!(hole?.points?.length >= 6)) continue;
        holeIndices.push(points.length / 2);
        for (const value of hole.points) points.push(value);
      }
      const tri = PIXI.utils.earcut(points, holeIndices.length ? holeIndices : null, 2);
      if (!tri.length) continue;
      const start = out.vertices.length / 2;
      for (let i = 0; i < points.length; i += 2) {
        out.vertices.push(points[i], points[i + 1]);
        out.levels.push(level);
      }
      for (const i of tri) out.indices.push(start + i);
    }
  };

  add(band, zones[1].level);
  if (disc.length) add(disc, zones[0].level);
}

/**
 * One light's brightness as a ramp payload, in `render/gradient.mjs`'s own shape, with final levels.
 *
 * @returns {object|null}
 */
export function rampFor(cell, base) {
  const source = cell.emitter?.source;
  const emission = cell.emission ?? cell.emitter?.emission;
  if (!source || !emission) return reject("no source or emission");

  const zones = zonesFor(source, emission, base, cell.base ?? base, cell.kind === "reduced");
  if (!zones) return reject("radius is zero");

  // Every zone resolved to the ground it stands on: a torch at noon.
  const ground = zones[zones.length - 1].level;
  if (zones.every((zone) => zone.level === ground)) {
    return reject(`no brighter than its ground (tier ${base})`);
  }

  // The source's own shape, which is star-shaped; cut to the cell only when they differ.
  const shape = source.shape;
  const points = shape?.points;
  if (!(points?.length >= 6)) return reject("source has no polygon");

  const origin = { x: source.x, y: source.y };
  const levelAt = (r) => levelAtRadius(r, zones);

  // One step of radius per ring, in scene pixels.
  const step = source.radius / RADIAL_STEPS;

  const out = { vertices: [], levels: [], indices: [] };

  // §6.4.4: with the field blur, two flat zones; the radial grid would facet on large lights.
  if (fieldBlur.isEnabled()) {
    emitFlat(cell, source, zones, out);
    if (out.indices.length < 3) return reject("triangulated to nothing");
  } else if (cell.clipped && cell.polygon) {
    const paths = [toClipperPath(cell.polygon, CLIPPER_SCALE)];
    for (const hole of cell.holes ?? []) {
      const path = toClipperPath(hole, CLIPPER_SCALE);
      if (path.length >= 3) paths.push(path);
    }
    emitClipped(points, origin, paths, out, levelAt, step);
    if (out.indices.length < 3) return reject("triangulated to nothing");
  } else {
    emitStar(points, origin, out, levelAt, step);
    if (out.indices.length < 3) return reject("triangulated to nothing");
  }

  const bounds = shape.getBounds?.() ?? shape.bounds;

  return {
    id: `${MODULE_ID}.light.${source.sourceId ?? source.object?.id ?? "?"}.${cell.index ?? 0}`,
    kind: "light",
    // `MIN` is brightest-wins per fragment: set levels contend (§3.2.1, §4.2). It cannot sum bands;
    // overlaps arrive as `stack` cells, drawn by {@link stackRampFor}.
    blendMode: "MIN_COLOR",
    sortLevel: LIGHT_SORT,
    // §6.2.12: the source's elevation, for core's roof test.
    elevation: source.elevation ?? 0,
    // What `getDarknessLevel` reports inside this light: the inner zone.
    nominal: zones[0].level,
    vertices: new Float32Array(out.vertices),
    levels: new Float32Array(out.levels),
    indices: new Uint32Array(out.indices),
    bounds: new PIXI.Rectangle(bounds.x, bounds.y, bounds.width, bounds.height),
    // Region queries must exclude the same cuts as the light mesh.
    outline: cell.clipped && cell.polygon ? [cell.polygon, ...(cell.holes ?? [])] : [shape],
    // For `ui/cell-overlay.levels` only.
    debug: {
      x: origin.x,
      y: origin.y,
      shape,
      inner: zones[0].r1,
      outer: zones[1].r1,
      base,
      // What the light covers: its sweep, or the cell if a suppressor bit into it.
      region: cell.clipped && cell.polygon ? cell.polygon : shape,
      innerTier: Math.max(emission.tier, base),
      bandTier: Math.max(
        base,
        raiseTier(cell.base ?? base, emission.steps ?? 1, emission.cap ?? emission.tier)
      ),
    },
    triangles: out.indices.length / 3,
    clipped: cell.clipped === true,
  };
}

/* -------------------------------------------- */
/*  Cache                                       */
/* -------------------------------------------- */

/** @type {Map<string, {key: string, ramp: object|null}>} */
const cache = new Map();
let builds = 0;
let reuses = 0;

/** Why lights produced no mesh, counted by reason (strings, so a reason can carry its value). */
let rejects = {};

function reject(reason) {
  rejects[reason] = (rejects[reason] ?? 0) + 1;
  return null;
}

/**
 * Everything a ramp's geometry and levels depend on, as one comparable key, so a token drag does not
 * rebuild every light. Shape and table by identity.
 */
function cacheKey(cell, base, shape) {
  const e = cell.emission ?? {};
  // Different positions, heights and bright zones can share a wall-limited outline.
  const { x, y, elevation, radius, ratio } = cell.emitter.source;
  return [
    base,
    cell.base,
    e.tier,
    e.steps,
    e.cap,
    e.inner,
    e.outer,
    x,
    y,
    elevation,
    radius,
    ratio,
    cell.clipped ? cell.polygon : null,
    shape,
    darknessTable(),
    width(),
    fieldBlur.isEnabled(),
  ]
    .map((part) => (typeof part === "object" && part !== null ? objectId(part) : String(part)))
    .join("|");
}

/** Stable per-object ids, so identity comparison survives being stringified into a key. */
const ids = new WeakMap();
let nextId = 1;
function objectId(object) {
  let id = ids.get(object);
  if (id === undefined) ids.set(object, (id = nextId++));
  return `#${id}`;
}

/** Minkowski offset in scene pixels; negative erodes. `jtMiter`, as `render/paint.mjs`'s. */
function offsetPaths(paths, delta) {
  if (!paths.length || !delta) return paths;
  const co = new ClipperLib.ClipperOffset(2, 0.25);
  co.AddPaths(paths, ClipperLib.JoinType.jtMiter, ClipperLib.EndType.etClosedPolygon);
  const out = new ClipperLib.Paths();
  co.Execute(out, delta * CLIPPER_SCALE);
  return out;
}

/**
 * A band overlap, as a region in the brightness field. §3.2.1's `Σn` half.
 *
 * @remarks
 * A flat fill, like {@link emitFlat}'s zones, so the blur softens its edge as theirs. With the blur
 * off it gets a `transition.width()` collar fading to 1.0, which `min` ignores (the mirror of
 * `render/paint.mjs`'s `clampRamps`).
 *
 * @param {object} cell - A `stack` cell: `polygon`, `tier`, `base`, `holes`
 * @param {number} base - The ground tier beneath it
 * @param {string} id
 * @param {number} elevation - Height of the lowest participating light
 * @returns {object|null}
 */
function stackRampFor(cell, base, id, elevation) {
  if (!(cell.polygon?.points?.length >= 6)) return reject("stack cell has no polygon");

  const table = darknessTable();
  const level = table[Math.max(cell.tier, base)] ?? table[TIER.DARK];
  const ground = table[base] ?? table[TIER.DARK];

  // No brighter than the ground it sits on: two torches at noon.
  if (!(level < ground)) return reject(`overlap no brighter than its ground (tier ${base})`);

  const region = [toClipperPath(cell.polygon, CLIPPER_SCALE)];
  if (region[0].length < 3) return reject("stack cell degenerate");
  for (const hole of cell.holes ?? []) {
    const path = toClipperPath(hole, CLIPPER_SCALE);
    if (path.length >= 3) region.push(path);
  }

  const half = fieldBlur.isEnabled() ? 0 : width();
  const core = half > 0 ? offsetPaths(region, -half) : region;
  const collar = half > 0 && core.length ? difference(region, core) : [];
  const coreRings = collar.length ? fromClipperPaths(core, CLIPPER_SCALE) : null;

  const out = { vertices: [], levels: [], indices: [] };

  const add = (paths, levelFor) => {
    for (const { outer, holes } of groupRings(fromClipperPaths(paths, CLIPPER_SCALE))) {
      if (!(outer?.points?.length >= 6)) continue;
      const points = holes?.length ? Array.from(outer.points) : outer.points;
      const holeIndices = [];
      for (const hole of holes ?? []) {
        if (!(hole?.points?.length >= 6)) continue;
        holeIndices.push(points.length / 2);
        for (const value of hole.points) points.push(value);
      }
      const tri = PIXI.utils.earcut(points, holeIndices.length ? holeIndices : null, 2);
      if (!tri.length) continue;
      const start = out.vertices.length / 2;
      for (let i = 0; i < points.length; i += 2) {
        out.vertices.push(points[i], points[i + 1]);
        out.levels.push(levelFor({ x: points[i], y: points[i + 1] }));
      }
      for (const i of tri) out.indices.push(start + i);
    }
  };

  add(core.length ? core : region, () => level);
  // A vertex still inside the eroded core is the inner end of the ramp, everything else the outer.
  if (collar.length) add(collar, (point) => (containsPoint(coreRings, point) ? level : 1));

  if (out.indices.length < 3) return reject("stack triangulated to nothing");

  // From the vertices: a cell's plain `PIXI.Polygon` has no `bounds`.
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < out.vertices.length; i += 2) {
    if (out.vertices[i] < minX) minX = out.vertices[i];
    if (out.vertices[i] > maxX) maxX = out.vertices[i];
    if (out.vertices[i + 1] < minY) minY = out.vertices[i + 1];
    if (out.vertices[i + 1] > maxY) maxY = out.vertices[i + 1];
  }
  const bounds = new PIXI.Rectangle(minX, minY, maxX - minX, maxY - minY);

  return {
    id,
    kind: "light",
    // As a light: the overlap is brighter than either band beneath, so it wins.
    blendMode: "MIN_COLOR",
    sortLevel: LIGHT_SORT,
    // §6.2.12. The lowest participant: the overlap reaches a roof only if every light making it does.
    // No emitters gives `Infinity`, which `elevationBand` reads as ground.
    elevation,
    nominal: level,
    vertices: new Float32Array(out.vertices),
    levels: new Float32Array(out.levels),
    indices: new Uint32Array(out.indices),
    bounds,
    // So `getDarknessLevel` answers from the overlap rather than from the lights under it.
    outline: [cell.polygon, ...(cell.holes ?? [])],
    debug: {
      x: bounds.x + bounds.width / 2,
      y: bounds.y + bounds.height / 2,
      region: cell.polygon,
      inner: 0,
      base,
      innerTier: cell.tier,
      bandTier: cell.tier,
      stack: true,
    },
    triangles: out.indices.length / 3,
  };
}

/* -------------------------------------------- */
/*  Stack cache                                 */
/* -------------------------------------------- */

/**
 * @type {WeakMap<PIXI.Polygon, {key: string, ramp: object|null}>}
 *
 * Band-overlap ramps, keyed on the cell's own polygon: `paint.repaint` reruns on every `los` change
 * while the field rarely changes. A polygon key has no ordinal to shift, and dropped cells are
 * collected with their polygons.
 */
let stackCache = new WeakMap();

/** Everything a stack ramp's geometry and levels depend on, beyond the polygon it is keyed on. */
function stackCacheKey(cell, base) {
  return [
    base,
    cell.tier,
    cell.holes?.length ?? 0,
    objectId(darknessTable()),
    width(),
    fieldBlur.isEnabled(),
  ].join("|");
}

/**
 * What this cell is being painted **on top of**, as the viewer sees it. DESIGN.md §4.4c.
 *
 * @remarks
 * Low-light vision paints ambient Dim as Normal (`field.pushAmbient`), so the picture's ground can
 * differ from `cell.base`. `baseAmbient === false` is a suppressor's ground, which §4.4c does not
 * lift (`registry.lowLightAmbient`).
 */
function groundUnder(cell, sceneTier) {
  const base = cell.base ?? sceneTier;
  return cell.baseAmbient === false ? base : lowLightAmbient(base);
}

/**
 * Every light-bearing cell in the field, as ramps.
 *
 * @param {object[]} cells
 * @param {number} sceneTier
 * @returns {object[]}
 */
export function rampsFrom(cells, sceneTier) {
  if (!isEnabled()) {
    cache.clear();
    return [];
  }
  rejects = {};

  const out = [];
  const live = new Set();
  let index = 0;
  let stackIndex = 0;
  stackCells = 0;
  stackRamps = 0;

  for (const cell of cells) {
    // Band overlaps (§3.2.1's `Σn`), cached on their polygon ({@link stackCache}).
    if (cell.kind === "stack") {
      stackCells++;
      if (!stacksEnabled()) {
        // Recorded, not skipped silently.
        reject("showStackedOverlaps is off");
        continue;
      }

      const base = groundUnder(cell, sceneTier);
      // A stationary polygon can survive a change in stack order or source elevation.
      const id = `${MODULE_ID}.stack.${stackIndex++}`;
      const elevation = Math.min(...(cell.emitters ?? []).map(e => e.source?.elevation ?? 0));
      const key = stackCacheKey(cell, base);
      const hit = cell.polygon ? stackCache.get(cell.polygon) : null;
      if (hit?.key === key) {
        // Its own counters, apart from the light cache's.
        stackReuses++;
        if (hit.ramp) {
          stackRamps++;
          const ramp = hit.ramp;
          out.push(ramp.id === id && ramp.elevation === elevation ? ramp : { ...ramp, id, elevation });
        }
        continue;
      }

      stackBuilds++;
      const ramp = stackRampFor(cell, base, id, elevation);
      // `null` is cached too.
      if (cell.polygon) stackCache.set(cell.polygon, { key, ramp });
      if (ramp) {
        stackRamps++;
        out.push(ramp);
      }
      continue;
    }

    if (cell.kind !== "clip" && cell.kind !== "reduced") continue;
    const source = cell.emitter?.source;
    if (!source) continue;

    const base = groundUnder(cell, sceneTier);
    const id = `${source.sourceId ?? source.object?.id ?? "?"}.${index++}`;
    live.add(id);

    // The shape's version, not the object: an identical re-sweep is the same ramp (DESIGN.md §9.13).
    const key = cacheKey(cell, base, shapeVersion(source));
    const hit = cache.get(id);
    if (hit?.key === key) {
      reuses++;
      if (hit.ramp) out.push(hit.ramp);
      continue;
    }

    builds++;
    const ramp = rampFor({ ...cell, index }, base);
    // `null` is cached too.
    cache.set(id, { key, ramp });
    if (ramp) out.push(ramp);
  }

  for (const id of [...cache.keys()]) if (!live.has(id)) cache.delete(id);
  return out;
}

/** Band-overlap cells seen in the last pass, and how many became ramps. */
let stackCells = 0;
let stackRamps = 0;
/** Cumulative, like `builds`/`reuses`, and deliberately not pooled with them. */
let stackBuilds = 0;
let stackReuses = 0;

/** Debug counters: `builds` should stay flat during a token drag. */
export function stats() {
  return {
    enabled: isEnabled(),
    cached: cache.size,
    builds,
    reuses,
    // `stackCells` above `stacks`: overlaps that did not become ramps; `rejected` says why (often
    // the switch, which older worlds have stored as `false`).
    stackCells,
    stacks: stackRamps,
    // Should stay flat during a token drag.
    stackBuilds,
    stackReuses,
    stacksEnabled: stacksEnabled(),
    radialSteps: RADIAL_STEPS,
    // Read when `lights` is 0; empty with a full cache means force a repaint first.
    rejected: { ...rejects },
  };
}

export function invalidate() {
  cache.clear();
  // A `WeakMap` has no `clear`.
  stackCache = new WeakMap();
}
