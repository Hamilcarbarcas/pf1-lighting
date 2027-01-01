/**
 * Sunken ground: areas whose floor lies below the ground around them, such as a pit. DESIGN.md §3.6.1.
 *
 * The field is planar. Inside a sunken area each light is worked out for the floor instead: the part
 * of it the light reaches through the opening, with radii shortened by the drop. The light's outline
 * is untouched, so it carries on past the area. Ambient light and darkness stay planar.
 */

import {
  CLIPPER_SCALE, containsPoint, difference, fromClipperPaths, intersection, shapeVersion, toClipperPath,
} from "../geometry.mjs";
import { normaliseEmission } from "./ramp.mjs";

const EPS = 1e-6;

/** Scale cap for a light level with the rim, whose rays reach the floor nowhere but straight below. */
const MAX_SCALE = 1000;

/** @type {Map<string, (scene: Scene) => {polygons: PIXI.Polygon[], bottom: number, top: number}[]|null>} */
const providers = new Map();
let generation = 0;
let areaCache = null;

/** Bumped whenever a provider's answer may have changed. */
export const version = () => generation;

/** A provider's answer changed: read it again and redraw the light. */
export function invalidate() {
  generation++;
  areaCache = null;
  if (canvas?.ready) canvas.perception.update({ refreshLighting: true, refreshVision: true });
}

/**
 * @param {string} id
 * @param {(scene: Scene) => object[]|null} provider  Areas on the viewed level: `polygons` (holes wound
 *   against their outer ring), `bottom` and `top` in scene units
 * @returns {() => void} Unregisters
 */
export function register(id, provider) {
  if (typeof provider !== "function") throw new Error("pf1-lighting | sunken.register needs a function");
  providers.set(id, provider);
  invalidate();
  return () => unregister(id);
}

export function unregister(id) {
  if (providers.delete(id)) invalidate();
}

/** Every sunken area on the viewed scene. */
export function areas() {
  if (areaCache) return areaCache;
  if (!providers.size || !canvas?.ready) return [];
  areaCache = [];
  for (const [id, provider] of providers) {
    try {
      for (const { polygons, bottom, top } of provider(canvas.scene) ?? []) {
        const rings = polygons.filter((p) => p?.points?.length >= 6);
        if (!rings.length || !(bottom < top)) continue;
        areaCache.push({ polygons: rings, bottom, top, paths: rings.map((p) => toClipperPath(p)) });
      }
    } catch (error) {
      console.error(`PF1 Lighting | sunken provider "${id}" failed; its ground stays level`, error);
    }
  }
  return areaCache;
}

/** The sunken area a point is down in, or null. A point at the rim or above is not; one with no elevation is. */
export function areaAt(point) {
  for (const area of areas()) {
    if (Number.isFinite(point.elevation) && (point.elevation >= area.top - EPS)) continue;
    if (containsPoint(area.polygons, point)) return area;
  }
  return null;
}

/** A radius on a plane `drop` below the light, or 0 where the light falls short of it. */
const radiusBelow = (r, drop) => (r > drop ? Math.sqrt((r * r) - (drop * drop)) : 0);

function discPath(x, y, radius, segments = 120) {
  const path = new Array(segments);
  for (let i = 0; i < segments; i++) {
    const t = (i / segments) * 2 * Math.PI;
    path[i] = {
      X: Math.round((x + (Math.cos(t) * radius)) * CLIPPER_SCALE),
      Y: Math.round((y + (Math.sin(t) * radius)) * CLIPPER_SCALE),
    };
  }
  return path;
}

/** The opening as its rays land on the floor: scaled about the light. */
const projected = (area, { x, y }, k) => area.polygons.map((polygon) => {
  const points = polygon.points.map((v, i) => ((i % 2) ? y + ((v - y) * k) : x + ((v - x) * k)));
  return toClipperPath({ points });
});

/** Vertical distance in pixels from the source to the floor. */
export const dropPixels = (source, area) =>
  ((source.elevation ?? 0) - area.bottom) * (canvas.dimensions.size / canvas.dimensions.distance);

function floorOf(source, path, area, emission) {
  const elevation = source.elevation ?? 0;
  const height = elevation - area.top;
  // Below the rim and outside: solid ground is in the way.
  if (height < -EPS) return null;
  const drop = dropPixels(source, area);
  const outer = radiusBelow(emission.outer, drop);
  if (!(outer > 0)) return null;
  const k = height > EPS ? Math.min((elevation - area.bottom) / height, MAX_SCALE) : MAX_SCALE;
  let lit = intersection([path], area.paths);
  if (lit.length) lit = intersection(lit, projected(area, source, k));
  if (lit.length) lit = intersection(lit, [discPath(source.x, source.y, outer)]);
  if (!lit.length) return null;
  return {
    area, paths: lit, polygons: fromClipperPaths(lit),
    emission: { ...emission, inner: radiusBelow(emission.inner, drop), outer },
  };
}

/** Per light source, on everything the answer depends on. */
const reaches = new WeakMap();

/**
 * What sunken ground does to one light, or null when none lies in its outline or it is down there itself.
 *
 * @param {object} entry  Registry emitter
 * @returns {{key: string, areas: object[], flat: object[][], floors: object[],
 *   clip: (paths: object[][]) => object[][]}|null} `flat` is the outline less every area; `floors` what
 *   it lights in them, each with its own emission. `clip` limits the spell's effect on darkness.
 */
export function reachOf(entry) {
  if (entry.isGlobal || !areas().length) return null;
  const { source, shape } = entry;
  if (!(shape?.points?.length >= 6)) return null;

  const emission = normaliseEmission(entry.emission);
  const cancelRadius = entry.kind === "magical" ? entry.cancelRadius : Infinity;
  const key = [generation, shapeVersion(source), source.x, source.y, source.elevation, cancelRadius, emission.inner, emission.outer,
    emission.tier, emission.steps, emission.cap].join("|");
  const hit = reaches.get(source);
  if (hit?.key === key) return hit.value;

  const path = toClipperPath(shape);
  const own = areas().filter((area) => {
    if (((source.elevation ?? 0) < area.top - EPS) && containsPoint(area.polygons, source)) return false;
    return intersection([path], area.paths).length > 0;
  });
  let value = null;
  if (own.length) {
    const removed = own.flatMap((area) => area.paths);
    const floors = own.map((area) => floorOf(source, path, area, emission)).filter(Boolean);
    // Low-light vision can extend the visible light beyond the spell's own reach.
    // Project the authored radius onto the same floor as the illumination.
    const lit = floors.flatMap((floor) => {
      if (cancelRadius >= emission.outer) return floor.paths;
      const r = radiusBelow(cancelRadius, dropPixels(source, floor.area));
      return r > 0 ? intersection(floor.paths, [discPath(source.x, source.y, r)]) : [];
    });
    value = {
      key, areas: own, floors,
      flat: difference([path], removed),
      clip: (paths) => [...difference(paths, removed), ...(lit.length ? intersection(paths, lit) : [])],
    };
  }
  reaches.set(source, { key, value });
  return value;
}

/**
 * One light's emission at a point down in an area, or null where it doesn't reach the floor.
 *
 * @param {object} entry
 * @param {{x: number, y: number}} point  Inside the light's outline
 * @param {object} area  From {@link areaAt}
 */
export function emissionAt(entry, point, area) {
  const reach = reachOf(entry);
  if (!reach?.areas.includes(area)) return entry.emission;
  const floor = reach.floors.find((f) => f.area === area);
  return floor && containsPoint(floor.polygons, point) ? floor.emission : null;
}

export function registerHooks() {
  const drop = () => {
    generation++;
    areaCache = null;
  };
  Hooks.on("canvasReady", drop);
  Hooks.on("canvasTearDown", drop);
}

/** Debug readout. */
export const stats = () => ({
  providers: [...providers.keys()],
  areas: areas().map(({ bottom, top, polygons }) => ({ bottom, top, rings: polygons.length })),
});
