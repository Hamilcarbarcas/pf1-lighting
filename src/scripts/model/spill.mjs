/**
 * Light spill through apertures: windows, open doors and skylights. DESIGN.md §3.4.
 *
 * A *Restrict Global Illumination* region (§10.7) darkens a room; an opening should still let the
 * outdoor light in, falling off with distance.
 *
 * Spill is ambient areas with computed polygons, not emitters: each band is an `AT_LEAST` area at
 * its own tier, folded by `areas.ambientTierAt` beside the drawn ones. So:
 *
 * - everything that reads the ambient (contest, `evaluate()`, umbra, perception, readout) sees it;
 * - `AT_LEAST` is §3.4's max-combine rule, so two windows on one floor compose;
 * - §7.0's shader lets the scene's own global light through wherever a band reads brighter than
 *   `globalLightCutoff`. Spill is rendered by global illumination.
 *
 * The shape is a geodesic distance field (§3.4.1, `model/geodesic.mjs`), contoured here at the
 * ladder's thresholds. This file decides which edges are openings and how bright
 * ({@link apertureInfo}).
 *
 * Skylights (§3.4.3): {@link regionApertures} offers the outline of any region with *Openings*
 * ticked. A hole in a darkened room's region is the one stretch of outline with no wall under it,
 * and it reads the sky's own tier, so it darkens at dusk unedited.
 *
 * Walls that pass light block nothing: `geodesic.blockingLinks`, {@link isAperture} and
 * `render/wall-mask.mjs` share `constants.passesLight`. A wall severs a cell link, so it eats no
 * floor and cannot leak.
 *
 * Spill folds after the drawn regions (`areas.registerProvider`): the modes do not commute.
 */

import { MODULE_ID, passesLight, spillStepsOver } from "../constants.mjs";
import { edgeBounds } from "../heights.mjs";
import {
  CLIPPER_SCALE,
  shapeVersion,
  containsPoint,
  fromClipperPaths,
  toClipperPath,
  union,
} from "../geometry.mjs";
import { TIER, TIER_NAME, resolveTier, tierCeiling, tierFromDarkness } from "./tiers.mjs";
import { contest, countsAsDaylight, daylightNegates, magicalDarkness, strongestBlocker } from "./contest.mjs";
import {
  ambientTier as sceneAmbientTier,
  activeEmitters,
  suppressors,
  emittersAt,
  suppressorsAt,
  version as registryVersion,
} from "./registry.mjs";
import * as areas from "./areas.mjs";
import * as geodesic from "./geodesic.mjs";
import * as sunken from "./sunken.mjs";

const SCALE = CLIPPER_SCALE;

export const SETTING_ENABLED = "spillEnabled";
export const SETTING_RADIUS = Object.freeze({
  [TIER.BRIGHT]: "spillRadiusBright",
  [TIER.NORMAL]: "spillRadiusNormal",
  [TIER.DIM]: "spillRadiusDim",
});

/**
 * How far off the wall the ambient is sampled, in grid squares: a tolerance for a hand-traced
 * region outline, small enough not to jump a narrow corridor.
 */
const PROBE_SQUARES = 0.5;

/* -------------------------------------------- */
/*  Settings                                    */
/* -------------------------------------------- */

function setting(key, fallback) {
  try {
    const value = game.settings.get(MODULE_ID, key);
    return value ?? fallback;
  } catch {
    return fallback;
  }
}

export const isEnabled = () => setting(SETTING_ENABLED, true) === true;

/**
 * How far this brightness carries before it steps down, in feet (§3.4.1). The width of this tier's
 * band; the key still says `spillRadius*`.
 */
const radiusFeet = (tier) => Number(setting(SETTING_RADIUS[tier], 0)) || 0;

/* -------------------------------------------- */
/*  State                                       */
/* -------------------------------------------- */

/** @type {{id: string, derived: true, mode: string, tier: number, paths: object[][], polygons: PIXI.Polygon[]}[]} */
let cache = [];

let generation = 0;
let lastStats = null;
let scheduled = false;
let dirty = true;

/** `epoch:registryVersion:sceneTier` of the last real rebuild; see {@link rebuild}. */
let lastSignature = null;

/** Bumped whenever geometry goes stale (walls, regions, settings); part of {@link rebuild}'s signature. */
let geometryEpoch = 0;

export const version = () => generation;

/** Every band currently in effect, as ambient areas. Pure cache read, never rebuilds. */
export function spillAreas() {
  return cache;
}

/**
 * Spill's contribution to `render/gradient.mjs`: empty since §3.4.1. Bands rely on §6.4.4's blur;
 * if they band visibly, contour at quarter-band spacing and hand the rings over with their
 * distances. Kept as a stub because `render/gradient.mjs` has other producers.
 *
 * @returns {object[]} Always empty
 */
export function ramps() {
  return [];
}

/* -------------------------------------------- */
/*  Eligibility                                 */
/* -------------------------------------------- */

/**
 * Could this edge be a window? Walls only: `Edge.light` defaults to `NONE`
 * (`geometry/edges/edge.mjs:41`), so this module's umbra edges would qualify. An open door's edge
 * has its restrictions zeroed (`placeables/wall.mjs:225`). Which restrictions read as open is
 * {@link passesLight}'s decision (§3.4.2).
 */
export function isAperture(edge) {
  if (edge?.type !== "wall") return false;
  return passesLight(edge);
}

/**
 * The two unit normals of an edge, and its midpoint.
 *
 * @returns {{mid: {x: number, y: number}, n: {x: number, y: number}, length: number}|null}
 */
function frame(edge) {
  const dx = edge.b.x - edge.a.x;
  const dy = edge.b.y - edge.a.y;
  const length = Math.hypot(dx, dy);
  if (!(length > 1)) return null;
  return {
    mid: { x: (edge.a.x + edge.b.x) / 2, y: (edge.a.y + edge.b.y) / 2 },
    n: { x: -dy / length, y: dx / length },
    length,
  };
}

const offsetPoint = (p, n, d) => ({ x: p.x + n.x * d, y: p.y + n.y * d });

/** Why candidates were turned away, for {@link stats}. Reset by {@link rebuild}. */
let rejects = {};
const reject = (why) => {
  rejects[why] = (rejects[why] ?? 0) + 1;
  return null;
};

/**
 * Is a light-blocking wall between these two points, other than `self`? A segment test over the
 * quadtree (§3.4.2), since `testCollision` lets a threshold window occlude itself. Applies the
 * sweep's two exclusions: an edge that passes light, and a one-way wall facing away
 * (`geometry/clockwise-sweep.mjs:250-254`). Bounds padded a pixel: a zero-height query rectangle is
 * not a reliable quadtree key.
 *
 * @param {Point} a
 * @param {Point} b
 * @param {Edge} self The aperture under test, which cannot occlude itself
 * @param {number} [surfaceCap] Raised surfaces no higher than this do not occlude (§3.4.4)
 */
function blockedBetween(a, b, self, surfaceCap = Infinity) {
  const collection = canvas?.edges;
  if (typeof collection?.getEdges !== "function") return false;

  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  const bounds = new PIXI.Rectangle(x - 1, y - 1, Math.abs(b.x - a.x) + 2, Math.abs(b.y - a.y) + 2);

  for (const edge of collection.getEdges(bounds, { includeOuterBounds: false })) {
    if (edge === self || !edge.a || !edge.b) continue;
    if (passesLight(edge)) continue;
    // §3.4.4: a table against the window does not shut it; a roof does.
    if (spillStepsOver(edge, surfaceCap)) continue;
    if (edge.direction && edge.orientPoint(a) === edge.direction) continue;
    if (foundry.utils.lineSegmentIntersects(a, b, edge.a, edge.b)) return true;
  }
  return false;
}

/** The ambient tier ignoring spill's own bands, so spill never feeds spill. */
const roomTier = (point, base) => areas.ambientTierAt(point, base, { derived: false });

/**
 * The spill tier just outside a window: the ambient emitter alone, run through the contest. Lights
 * already shine through the opening; global light is the only thing spill is for. The contest
 * applies a darkness over the window (floor, eligibility, daylight).
 */
function spillTierAt(point, sceneTier) {
  // The room reading, not `registry.ambientTier`, which folds last rebuild's bands.
  const tier = roomTier(point, sceneTier);

  // Flattened as `evaluate()` does, so the contest sees the config fields.
  const reaching = emittersAt(point).map(({ entry, ...rest }) => ({ ...entry, ...rest }));
  const ambientOnly = reaching.filter((e) => e.isGlobal).map((e) => ({ ...e, tier, B: tierCeiling(tier) }));

  if (!ambientOnly.length) return null;
  let darkness = suppressorsAt(point);
  if (darkness.length && daylightNegates(reaching, strongestBlocker(darkness))) {
    darkness = darkness.filter((s) => !magicalDarkness(s));
  }
  const { B, applied, winner } = contest(ambientOnly, darkness);
  return resolveTier(B, { suppressed: applied, floor: winner?.floor });
}


/** Top of the wall an opening is cut in; unbounded without heights. §3.4.4. */
function openingTop(edge) {
  return edgeBounds(edge).top;
}

/** Lowest finite top among the room's regions; a `null` top is unbounded. §3.4.4. */
function roomTop(enclosing) {
  let top = Infinity;
  for (const area of enclosing) {
    const raw = area.region?.elevation?.top;
    if (raw === null || raw === undefined) continue;
    const value = Number(raw);
    if (Number.isFinite(value) && value < top) top = value;
  }
  return top;
}

/* -------------------------------------------- */
/*  One window                                  */
/* -------------------------------------------- */

/**
 * Everything about a candidate that does not depend on how the falloff is drawn: is it an opening,
 * which way is inward, what tier spills through it, and what room it spills into.
 *
 * A candidate is `{a, b, edge}` (§3.4.3); `edge` is `null` for a region-outline segment. With no
 * edge there is no aperture to exclude from {@link blockedBetween}, so every wall between the probes
 * blocks.
 *
 * @param {{a: Point, b: Point, edge: Edge|null}|Edge} candidate
 * @param {number} sceneTier
 * @returns {object|null} `null` where the candidate is not a window, or has nothing to spill
 */
export function apertureInfo(candidate, sceneTier = sceneAmbientTier()) {
  // A bare `Edge` is also accepted (console probes). Detected by the key, since a region candidate
  // carries `edge: null`.
  const wrapped = candidate !== null && typeof candidate === "object" && "edge" in candidate;
  const edge = wrapped ? candidate.edge : candidate;
  const segment = wrapped ? { a: candidate.a, b: candidate.b } : candidate;

  // Only a wall has to prove it passes light; a region outline is a line on the ground.
  if (edge && !isAperture(edge)) return null;
  // A malformed candidate would throw in `frame`.
  if (!segment?.a || !segment?.b) return null;
  const f = frame(segment);
  if (!f) return null;

  const probe = (canvas?.dimensions?.size ?? 100) * PROBE_SQUARES;
  const plus = offsetPoint(f.mid, f.n, probe);
  const minus = offsetPoint(f.mid, f.n, -probe);

  const tierPlus = roomTier(plus, sceneTier);
  const tierMinus = roomTier(minus, sceneTier);

  // Same ambient on both sides: nothing to spill (also the nightfall case).
  if (tierPlus === tierMinus) return reject("sameAmbient");

  // Inward points at the darker side; the brighter side is where the light comes from.
  const inwardSign = tierPlus < tierMinus ? 1 : -1;
  const n = { x: f.n.x * inwardSign, y: f.n.y * inwardSign };
  const inside = inwardSign > 0 ? plus : minus;
  const outside = inwardSign > 0 ? minus : plus;
  const interiorTier = Math.min(tierPlus, tierMinus);

  // The regions that make this an interior; clipping to them keeps spill from leaking back out.
  const enclosing = areas.areas().filter((area) => !area.derived && areas.covers(area, inside));

  // Light must actually get from one probe to the other: a wall behind the aperture blocks it.
  // §3.4.4: raised surfaces up to the lower of the wall's and the room's top are stepped over.
  const surfaceCap = Math.min(openingTop(edge), roomTop(enclosing));
  if (blockedBetween(plus, minus, edge, surfaceCap)) return reject("occluded");

  const spillTier = spillTierAt(outside, sceneTier);
  if (spillTier === null) return reject("noAmbientEmitter");

  // §3.4's guard.
  if (spillTier <= interiorTier) return reject("notBrighterOutside");

  // Bands run down to one rung above the room, or Dim: global light cannot reach below Dim.
  const floor = Math.max(interiorTier + 1, TIER.DIM);
  if (spillTier < floor) return reject("belowDim");

  if (!enclosing.length) return reject("noEnclosingRegion");
  const regionPaths = union(enclosing.flatMap((area) => areas.pathsFor(area, SCALE)));
  if (!regionPaths.length) return reject("emptyRegion");

  // Sorted, so two openings in one room share a key in `roomsOf`.
  const regionIds = enclosing.map((area) => area.id ?? area.region?.id ?? "?").sort();

  return {
    edge,
    // The seeded segment (§3.4.3).
    a: segment.a,
    b: segment.b,
    // What produced this opening, for `stats()`.
    kind: edge ? "wall" : "region",
    frame: f,
    normal: n,
    inside,
    outside,
    interiorTier,
    spillTier,
    floor,
    surfaceCap,
    regionIds,
    regionPaths,
    regionPolygons: fromClipperPaths(regionPaths, SCALE),
  };
}

/* -------------------------------------------- */
/*  Candidates                                  */
/* -------------------------------------------- */

/**
 * How finely a region outline is chopped before probing, in grid squares. A wall is uniform along
 * its length; an outline is not. Not smaller: {@link PROBE_SQUARES} probes would overlap.
 */
const SEGMENT_SQUARES = 1;

/**
 * Aperture candidates from region outlines: DESIGN.md §3.4.3, the skylight.
 *
 * Outer rings and holes alike; {@link blockedBetween} decides, and every wall on a segment stops it.
 * A room region drawn along its walls produces nothing (`stats().rejected.occluded`); a hole cut in
 * the ceiling seeds. Derived areas are skipped: spill must not feed spill.
 */
function regionApertures(sceneTier) {
  const out = [];
  let candidates = 0;

  const step = (canvas?.dimensions?.size ?? 100) * SEGMENT_SQUARES;
  if (!(step > 0)) return { apertures: out, candidates };

  for (const area of areas.areas()) {
    if (area.derived || !area.spills) continue;

    for (const ring of areas.ringsOf(area)) {
      const pts = ring.points;
      for (let i = 0; i < pts.length; i += 2) {
        const j = (i + 2) % pts.length;
        const ax = pts[i];
        const ay = pts[i + 1];
        const bx = pts[j];
        const by = pts[j + 1];

        // Chopped so a long side is judged piece by piece.
        const length = Math.hypot(bx - ax, by - ay);
        if (!(length > 1)) continue;
        const pieces = Math.max(1, Math.ceil(length / step));

        for (let k = 0; k < pieces; k++) {
          const t0 = k / pieces;
          const t1 = (k + 1) / pieces;
          candidates++;
          const info = apertureInfo(
            {
              a: { x: ax + (bx - ax) * t0, y: ay + (by - ay) * t0 },
              b: { x: ax + (bx - ax) * t1, y: ay + (by - ay) * t1 },
              edge: null,
            },
            sceneTier
          );
          if (info) out.push(info);
        }
      }
    }
  }

  return { apertures: out, candidates };
}

/* -------------------------------------------- */
/*  One room                                    */
/* -------------------------------------------- */

/**
 * Band width per tier, in feet. Reach is the ladder's sum: 70 ft from Bright with 40 / 20 / 10.
 */
function widthsFeet() {
  const table = {};
  for (const tier of geodesic.SPILL_TIERS) table[tier] = radiusFeet(tier);
  return table;
}

/**
 * Group this scene's openings by the room they spill into: one march per room, so one set of
 * contours. Exact: tier is monotone in distance, so the max over openings is the tier of the min
 * distance, which a multi-source march computes. Keyed on the enclosing region set.
 */
function roomsOf(sceneTier) {
  const rooms = new Map();
  let candidates = 0;

  const admit = (info) => {
    // The enclosing region set, order-independent, so two windows in one room always hash alike.
    const key = info.regionIds.join("|");
    let room = rooms.get(key);
    if (!room) {
      room = { key, apertures: [], regionPolygons: info.regionPolygons, floor: info.floor, surfaceCap: -Infinity };
      rooms.set(key, room);
    }
    room.apertures.push(info);
    // §3.4.4: one march per room, so a surface any of its openings reaches is stepped over.
    if (info.surfaceCap > room.surfaceCap) room.surfaceCap = info.surfaceCap;
    // §3.4's floor: the highest any opening requires.
    if (info.floor > room.floor) room.floor = info.floor;
  };

  for (const edge of canvas.edges.values()) {
    if (!isAperture(edge)) continue;
    candidates++;

    const info = apertureInfo(edge, sceneTier);
    if (info) admit(info);
  }

  // §3.4.3: region openings fold into the same rooms, one field with both seed sets.
  const fromRegions = regionApertures(sceneTier);
  candidates += fromRegions.candidates;
  for (const info of fromRegions.apertures) admit(info);

  return { rooms: [...rooms.values()], candidates, regionCandidates: fromRegions.candidates };
}

/**
 * One room's spill, as nested ambient areas.
 *
 * Openings at different tiers share the march: a dimmer one seeds at a head start equal to the
 * cumulative width of the rungs above its tier. Contours are nested, not differenced; `AT_LEAST`
 * folds by `max`, so nesting gives the bands.
 *
 * @returns {{areas: object[], fill: object|null}}
 */
function spillFor(room) {
  const table = widthsFeet();
  const brightest = room.apertures.reduce((max, a) => Math.max(max, a.spillTier), TIER.DARK);
  const steps = geodesic.ladder(brightest, room.floor, table);
  if (!steps.length) return { areas: [], fill: null };

  const feetToPixels = canvas?.dimensions?.distancePixels ?? 1;

  // Cumulative width above a tier, in feet: a dimmer opening's head start.
  const offsetFor = (tier) => {
    let sum = 0;
    for (const step of steps) {
      if (step.tier === tier) return sum;
      sum = step.until;
    }
    return sum;
  };

  const seedGroups = room.apertures.map((info) => ({
    a: info.a,
    b: info.b,
    normal: info.normal,
    offset: offsetFor(info.spillTier) * feetToPixels,
    // How deep a seed may be pushed to land inside the region (`geodesic.seedAperture`).
    depth: Math.hypot(info.inside.x - info.frame.mid.x, info.inside.y - info.frame.mid.y),
  }));

  const fill = geodesic.fillRoom({
    seedGroups,
    steps,
    region: room.regionPolygons,
    surfaceCap: room.surfaceCap,
  });
  if (!fill?.dist) return { areas: [], fill };

  const out = [];
  for (const step of steps) {
    const rings = geodesic.contour(fill.grid, fill.dist, step.until * feetToPixels);
    if (!rings.length) continue;

    // `union` normalizes winding; `field.mjs` reads derived paths as they are.
    const paths = union(rings.map((ring) => toClipperPath(new PIXI.Polygon(ring.flatMap((p) => [p.x, p.y])), SCALE)));
    if (!paths.length) continue;

    out.push({
      id: `${MODULE_ID}.spill.${room.key}.${step.tier}`,
      derived: true,
      mode: areas.MODE.AT_LEAST,
      tier: step.tier,
      paths,
      polygons: fromClipperPaths(paths, SCALE),
    });
  }

  return { areas: out, fill };
}

/* -------------------------------------------- */
/*  Rebuild                                     */
/* -------------------------------------------- */

/** Are two band lists the same: ids, modes, tiers, and Clipper paths point for point? */
function sameAreas(a, b) {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    if ((x.id !== y.id) || (x.mode !== y.mode) || (x.tier !== y.tier) || (x.paths.length !== y.paths.length)) return false;
    for (let j = 0; j < x.paths.length; j++) {
      const p = x.paths[j];
      const q = y.paths[j];
      if (p.length !== q.length) return false;
      for (let k = 0; k < p.length; k++) if ((p[k].X !== q[k].X) || (p[k].Y !== q[k].Y)) return false;
    }
  }
  return true;
}

/**
 * Mark the bands stale. `geometry` also bumps {@link geometryEpoch}. Does not clear {@link cache}:
 * the last good bands stay until new ones replace them.
 */
export function invalidate({ geometry = false } = {}) {
  if (geometry) {
    geometryEpoch++;
  }
  dirty = true;
}

/**
 * Recompute every band on the scene. Publishes by invalidating `areas` (which `field()` keys on),
 * and only when the bands differ (§9.12).
 */
export function rebuild() {
  const t0 = performance.now();
  const next = [];
  let candidates = 0;
  let windows = 0;
  let marched = 0;
  let cells = 0;

  const publish = (stats) => {
    dirty = false;
    if (!sameAreas(cache, next)) {
      cache = next;
      generation++;
      areas.invalidate();
    }
    return (lastStats = stats);
  };

  if (!isEnabled() || !canvas?.ready || !canvas.edges) {
    return publish({ enabled: isEnabled(), candidates: 0, windows: 0, rooms: 0, bands: 0, ms: 0 });
  }

  // No point: the scene's own tier.
  const sceneTier = sceneAmbientTier();

  // Nothing this depends on has moved.
  const signature = `${geometryEpoch}:${registryVersion()}:${sceneTier}:${oppositionGeometry()}`;
  if (signature === lastSignature && cache.length) {
    dirty = false;
    return lastStats;
  }
  lastSignature = signature;

  rejects = {};
  const found = roomsOf(sceneTier);
  candidates = found.candidates;

  let skylights = 0;
  for (const room of found.rooms) {
    const { areas: produced, fill } = spillFor(room);
    if (!produced.length) continue;
    windows += room.apertures.length;
    skylights += room.apertures.filter((info) => info.kind === "region").length;
    marched++;
    cells += fill?.visited ?? 0;
    next.push(...produced);
  }

  return publish({
    enabled: true,
    candidates,
    // §3.4.3. 0 means no region has *Openings* ticked.
    regionCandidates: found.regionCandidates,
    windows,
    // Openings from region outlines; 0 with high `rejected.occluded` means walls on the ring.
    skylights,
    // One march per room, so `rooms` below `windows` is ordinary.
    rooms: marched,
    cells,
    // Why candidates were turned away (§6.4.2).
    rejected: { ...rejects },
    bands: next.length,
    rings: next.reduce((n, area) => n + area.paths.length, 0),
    vertices: next.reduce((n, area) => n + area.paths.reduce((m, p) => m + p.length, 0), 0),
    ms: Math.round((performance.now() - t0) * 100) / 100,
  });
}

/* -------------------------------------------- */
/*  The darkness animation                      */
/* -------------------------------------------- */

// Moving sources retain their registry entries. Compare shape contents so a
// renderer reinitialization with the same points cannot cause a repaint loop.
export function oppositionGeometry() {
  const dark = suppressors();
  if (!dark.length) return "";
  const parts = dark.map(s => shapeVersion(s.source));
  // An aperture probe may land on a pit floor even when no sweep changed.
  parts.push(sunken.version());
  // Lights change spill only through Daylight's negation, which another spell can block. With no
  // Daylight on the scene, a moving light need not force a rebuild.
  const emitters = activeEmitters();
  if (!emitters.some(countsAsDaylight)) return parts.join(",");
  for (const e of emitters) {
    if (e.kind === "magical") parts.push(shapeVersion(e.source), e.source.x, e.source.y, e.source.elevation ?? 0);
  }
  return parts.join(",");
}

let lastOpposition = "";
/** @type {(() => void)|null} Detach for the current canvas's darkness listener. */
let detachDarkness = null;

/**
 * Rebuild when an animated darkness change crosses a tier. `updateScene` fires once at the start
 * of the animation (see {@link registerHooks}); this event fires every frame, so it compares tiers.
 * Attached per canvas, since `canvas.environment` is rebuilt with the scene.
 */
function watchDarkness() {
  unwatchDarkness();
  const environment = canvas?.environment;
  if (typeof environment?.addEventListener !== "function") return;

  const onDarknessChange = (event) => {
    const data = event?.environmentData;
    if (!data) return;
    if (tierFromDarkness(data.darknessLevel) === tierFromDarkness(data.priorDarknessLevel)) return;
    schedule();
  };

  environment.addEventListener("darknessChange", onDarknessChange);
  detachDarkness = () => {
    try {
      environment.removeEventListener("darknessChange", onDarknessChange);
    } catch {
      // The canvas went away underneath; the listener went with it.
    }
    detachDarkness = null;
  };
}

function unwatchDarkness() {
  detachDarkness?.();
}

/**
 * Coalesce to one rebuild per frame. No walls-layer brake (`deactivateWallsLayer` is hooked if one
 * is needed). The perception update runs only when `generation` moved, so no-op rebuilds cost
 * nothing.
 */
export function schedule({ geometry = false } = {}) {
  invalidate({ geometry });
  if (scheduled) return;
  scheduled = true;
  requestAnimationFrame(() => {
    scheduled = false;
    if (!dirty) return;
    const before = generation;
    rebuild();
    if (generation !== before && canvas?.ready) {
      canvas.perception.update({ refreshLighting: true, refreshVision: true });
    }
  });
}

/* -------------------------------------------- */
/*  Registration                                */
/* -------------------------------------------- */

export function registerSettings() {
  const numeric = (key, name, hint, dflt, range) =>
    game.settings.register(MODULE_ID, key, {
      // English: `config: false`, edited in Configure Light Spill (§10.11).
      name,
      hint,
      scope: "world",
      config: false,
      type: Number,
      default: dflt,
      range,
      onChange: () => schedule({ geometry: true }),
    });

  game.settings.register(MODULE_ID, SETTING_ENABLED, {
    name: "Light spill through windows",
    hint:
      "Lets outdoor light in through windows and open doors on the border of an interior " +
      "region, falling off in bands. Requires Model global illumination.",
    scope: "world",
    config: false,
    type: Boolean,
    default: true,
    onChange: () => schedule({ geometry: true }),
  });

  // The whole falloff (§3.4.1).
  const band = (tier, label, dflt) =>
    numeric(SETTING_RADIUS[tier], `Spill band width — ${label}`, "Feet.", dflt, {
      min: 0,
      max: 200,
      step: 5,
    });
  band(TIER.BRIGHT, "Bright", 40);
  band(TIER.NORMAL, "Normal", 20);
  band(TIER.DIM, "Dim", 10);
}

/** Walls and regions move geometry; the registry and scene move tiers. */
export function registerHooks() {
  const geometry = () => schedule({ geometry: true });
  const tiers = () => schedule();

  for (const hook of ["initializeEdges", "canvasReady"]) Hooks.on(hook, geometry);
  for (const doc of ["Wall", "Region", "RegionBehavior"]) {
    for (const verb of ["create", "update", "delete"]) Hooks.on(`${verb}${doc}`, geometry);
  }

  // The hook a wall-editing brake would need; see `schedule`.
  Hooks.on("deactivateWallsLayer", () => {
    if (dirty) schedule();
  });

  // A darkness over a window changes what spills through it.
  Hooks.on("initializeLightSources", tiers);
  Hooks.on("lightingRefresh", () => {
    if (!canvas.ready || !isEnabled()) return;
    const next = oppositionGeometry();
    if (next === lastOpposition) return;
    lastOpposition = next;
    tiers();
  });
  Hooks.on("updateScene", (_doc, changed) => {
    if ("environment" in changed || "darkness" in changed || "grid" in changed) tiers();
  });

  // Scene darkness animates (`canvas.effects.animateDarkness`); `updateScene` fires only at the
  // start, so the bands would keep the old tier. {@link watchDarkness} follows the animation.
  Hooks.on("canvasReady", watchDarkness);

  Hooks.on("canvasTearDown", () => {
    unwatchDarkness();
    cache = [];
    lastSignature = null;
    lastOpposition = "";
    dirty = true;
  });

  // Appended last, so spill folds after the drawn regions.
  areas.registerProvider(spillAreas);
}

/* -------------------------------------------- */
/*  Diagnostics                                 */
/* -------------------------------------------- */

/**
 * What spill found. `candidates` above zero with `windows` at zero is ordinary at night;
 * `visible: false` means the map cannot show spill (§7.0's texture is off).
 */
export function stats() {
  const report = {
    ...(lastStats ?? rebuild()),
    visible: (() => {
      try {
        return game.settings.get(MODULE_ID, "ambientTakeover") === true;
      } catch {
        return false;
      }
    })(),
    registryVersion: registryVersion(),
    geometryEpoch,
    settings: {
      cell: geodesic.cellSize(),
      bandFeet: {
        Bright: radiusFeet(TIER.BRIGHT),
        Normal: radiusFeet(TIER.NORMAL),
        Dim: radiusFeet(TIER.DIM),
      },
    },
    areas: cache.map((area) => ({ tier: TIER_NAME[area.tier], rings: area.paths.length })),
  };
  console.error(`${MODULE_ID} | light spill`, report);
  return report;
}

/** Point query, for the console: bands covering a point, brightest first. Overlap is ordinary. */
export function at(point) {
  return cache
    .filter((area) => containsPoint(area.polygons, point))
    .sort((a, b) => b.tier - a.tier)
    .map((area) => ({ tier: TIER_NAME[area.tier], id: area.id }));
}
