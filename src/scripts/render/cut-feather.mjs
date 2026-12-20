/**
 * Fades built into a source's mesh: a light's coloration across the edge where a darkness cut it
 * ({@link cutBands}), and a deeper darkness's violet inside its own edge ({@link fadedRegion}).
 * DESIGN.md §6.2.4.
 *
 * @remarks
 * The brightness field blurs across a darkness's edge, but the light's coloration is a mesh clipped
 * to its cell and stopped dead there, so a coloured light drew a hard rim along the darkness
 * (2026-12-19; invisible at colour intensity 0, which is how it was found). The light shaders fade by
 * `smoothstep(0, 1, vDepth)` (`FRAGMENT_BEGIN`, `base-lighting.mjs`), so a band of triangles with
 * depth 1 at the cut and 0 a feather further into the darkness fades the colour out as the blur fades
 * the light. The band is measured as the violet's fade is (`fadeRings`), turned round: full at the cut,
 * nothing a feather into the bite.
 *
 * Built from the **bite**: the ground the darkness took from this light, as the field computed it
 * (`field.compute`), never from the holes in the drawn shape. A hole is also what an ambient area or
 * a darkness the light overcomes leaves, and there another piece of the same light draws inside it,
 * so a band would add its colour a second time as a bright ring.
 *
 * A bite's boundary is of two kinds. The *cut* is the darkness's edge, with the drawn light on the
 * far side: that is what fades. The rest is the light's own outline, its radius or a wall: nothing is
 * drawn beyond it, so no band starts there, and the bands are clipped to the bite so none crosses it.
 */

import { CLIPPER_SCALE, difference, fromClipperPaths, groupRings, intersection, toClipperPath } from "../geometry.mjs";

/** How near the light's outline an edge's midpoint is to count as part of it, in pixels. Clipper rounds to 0.01. */
const ON_OUTLINE = 0.1;

/** The same for a wall, whose ends a sweep meets less exactly. */
const ON_WALL = 0.5;

/** How far a rounded end may stray from a true circle, in pixels. */
const ARC_TOLERANCE = 1;

/** Where an edge is looked past from, in pixels: kept in from its ends, and stepped out of the region. */
const EDGE_IN = 2;
const EDGE_OUT = 0.25;

/** How near a light's origin an edge's line must pass to be a shadow's edge, in pixels. */
const ON_RAY = 0.5;

/** How fast the violet goes solid behind a wall's end, per pixel off the line that grazes it. */
const PENUMBRA = 2;

/** How far a fade's drawn depth may stray from the true one before its triangle is split, 0..1. */
const SPLIT_ERROR = 0.04;

/** How many times one triangle may be halved: each level is four times the triangles. */
const MAX_SPLITS = 4;

/** Squared distance from a point to a segment. */
function distance2(px, py, ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  const length2 = dx * dx + dy * dy;
  const t = length2 > 0 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / length2)) : 0;
  return (ax + t * dx - px) ** 2 + (ay + t * dy - py) ** 2;
}

/** Is a point on a ring's boundary, given the ring's flat points? */
function onOutline(points, px, py) {
  const n = points.length;
  for (let i = 0; i < n; i += 2) {
    const j = (i + 2) % n;
    if (distance2(px, py, points[i], points[i + 1], points[j], points[j + 1]) < ON_OUTLINE * ON_OUTLINE) return true;
  }
  return false;
}

/** A polygon's vertices, without a closing repeat of the first or any zero-length edge. */
function ringVertices(polygon) {
  const p = polygon?.points ?? [];
  const out = [];
  const same = (a, b) => (Math.abs(a.x - b.x) < 1e-6) && (Math.abs(a.y - b.y) < 1e-6);
  for (let i = 0; i + 1 < p.length; i += 2) {
    const v = { x: p[i], y: p[i + 1] };
    if (!out.length || !same(out.at(-1), v)) out.push(v);
  }
  while (out.length > 1 && same(out[0], out.at(-1))) out.pop();
  return out;
}

/** Twice a ring's signed area. */
const area2 = (ring) => ring.reduce((sum, a, i) => {
  const b = ring[(i + 1) % ring.length];
  return sum + a.x * b.y - b.x * a.y;
}, 0);

/**
 * The runs of consecutive cut edges round a ring, each as vertex indices. One closed run when the
 * whole ring is cut (a darkness wholly inside the light).
 */
function cutRuns(cut) {
  const n = cut.length;
  if (cut.every(Boolean)) return [{ closed: true, at: cut.map((_, i) => i) }];
  const runs = [];
  for (let s = 0; s < n; s++) {
    if (!cut[s] || cut[(s - 1 + n) % n]) continue;
    const at = [s];
    for (let e = s; cut[e % n]; e++) at.push((e + 1) % n);
    runs.push({ closed: false, at });
  }
  return runs;
}

/**
 * The fade bands for one light.
 *
 * @remarks
 * 2026-12-19, second form. The first pushed each cut edge a feather into the bite, and where a cut
 * met the light's outline it laid the band's end along the outline. Where the outline carried on
 * nearly straight from the cut (a darkness's wall shadow running on past the wall's end), that end
 * stayed on the cut's own line, and the band narrowed to nothing along the whole edge: the colour
 * stopped dead and the dark ground showed between it and the violet. Measured as a distance, the end
 * of a cut is no special case.
 *
 * @param {{rings: PIXI.Polygon[], outline: PIXI.Polygon}|null} bite - What darkness took from the
 *   light, and the light's own swept shape
 * @param {number} feather - The fade's length in pixels
 * @param {{a: object, b: object}[]} [blockers] - Walls the ground's blur does not cross
 * @param {number} [start] - The depth at the cut, which the light's body meets there
 * @returns {{points: number[], depth: number[], indices: number[]}} Scene coordinates; `indices` from 0
 */
export function cutBands(bite, feather, blockers = [], start = 1) {
  const out = { points: [], depth: [], indices: [] };
  if (!bite?.rings?.length || !(feather > 0)) return out;
  const outline = bite.outline?.points ?? [];
  const origin = bite.outline?.origin ?? null;
  const cut = (a, b) => !onOutline(outline, (a.x + b.x) / 2, (a.y + b.y) / 2);
  // Where the bite's edge is one of the light's own wall shadows the band would end there in a
  // sharp edge against the shadow, which no band carries on from. It fades out toward it instead.
  const shadows = [];
  for (const ring of bite.rings.map(ringVertices)) {
    ring.forEach((a, i) => {
      const b = ring[(i + 1) % ring.length];
      if (!cut(a, b) && onRay(a, b, origin)) shadows.push({ a, b });
    });
  }
  const reach = feather / 2;
  const ease = shadows.length
    ? (x, y, depth) => {
      let near = Infinity;
      for (const { a, b } of shadows) near = Math.min(near, Math.sqrt(distance2(x, y, a.x, a.y, b.x, b.y)));
      return 1 - (1 - depth) * Math.min(1, near / reach);
    }
    : null;
  // Faded inside the bite from its cut, then turned round: the light's colour full at the cut and
  // gone a feather in.
  return fadeOutward(bite.rings, cut, blockers, feather, start, ease);
}

/**
 * A whole region's mesh, solid in the middle and fading to nothing at its edge, except along the
 * segments and neighbors given, where it stays solid.
 *
 * @remarks
 * For a deeper darkness's violet (2026-12-19). Its mesh is clipped to the region the darkness governs,
 * which cuts off the padded rim core fades it over, so it ended in a step on ground the field blur had
 * softened: a stencil laid on the map, on v13 as much as v14. It fades inward, so the spell never looks
 * wider than it is, and what shows through the fade is the region's own ground, already painted Dark.
 *
 * Sharp at a wall, where the blur is too, and against another drawn piece, where the violet goes on.
 *
 * @param {PIXI.Polygon} polygon - One ring, no holes
 * @param {object} options
 * @param {{a: object, b: object}[]} options.walls - Sharp edges: walls and the map's edge
 * @param {{a: object, b: object}[]} [options.blockers] - The walls among them, which the ground's
 *   blur does not cross. Default all of `walls`.
 * @param {PIXI.Polygon[]} options.neighbors
 * @param {number} feather - The fade's length in pixels
 * @returns {{points: number[], depth: number[], indices: number[]}|null} Null where nothing fades
 */
export function fadedRegion(polygon, { walls, neighbors, blockers = walls }, feather) {
  // An edge can run past the end of a wall or a neighbor, which its midpoint alone cannot tell, so
  // each is cut where one ends on it.
  const ring = splitAt(ringVertices(polygon), [
    ...walls.flatMap(({ a, b }) => [a, b]),
    ...neighbors.flatMap(ringVertices),
  ]);
  if (ring.length < 3 || !(feather > 0)) return null;

  const sharp = (x, y) =>
    walls.some(({ a, b }) => distance2(x, y, a.x, a.y, b.x, b.y) < ON_WALL * ON_WALL) ||
    neighbors.some((other) => onOutline(other.points, x, y));
  return fadeRings([ring], (a, b) => !sharp((a.x + b.x) / 2, (a.y + b.y) / 2), blockers, feather);
}

/**
 * The fade bands past a light's wall shadows: its colour carried on into the shadow, from full at the
 * shadow's edge to nothing a feather out.
 *
 * @remarks
 * 2026-12-20. A light's colour now follows the ground's brightness (`clip.patchColoration`), which
 * the field blur fades across a shadow's edge, centred on it. The mesh only has to reach far enough
 * for that fade to show: solid up to the edge and on past it. The first form faded the mesh inward
 * from the edge, which with the brightness scaling on top put the colour's fade wholly inside the
 * light, so the shadow seemed to creep into it.
 *
 * A shadow's edge is a ray from the light: an edge of the outer ring whose line runs through the
 * origin and does not lie along a wall. The band is everything within the feather of those edges and
 * outside the drawn shape; behind a wall, where the field is dark, the brightness scaling hides it.
 *
 * @param {PIXI.Polygon} ring - The shape drawn
 * @param {PIXI.Polygon[]} holes - Rings inside it not drawn
 * @param {object} options
 * @param {{x: number, y: number}} options.origin
 * @param {{a: object, b: object}[]} options.walls - Walls and the map's edge
 * @param {{a: object, b: object}[]} options.blockers - The walls among them
 * @param {number} feather
 * @returns {{points: number[], depth: number[], indices: number[]}} Scene coordinates; `indices` from 0
 */
export function shadowBands(ring, holes, { origin, walls, blockers }, feather) {
  const empty = { points: [], depth: [], indices: [] };
  const outer = ringVertices(ring);
  if ((outer.length < 3) || !(feather > 0) || !origin) return empty;
  const onWall = (x, y) => walls.some(({ a, b }) => distance2(x, y, a.x, a.y, b.x, b.y) < ON_WALL * ON_WALL);
  const rays = [];
  outer.forEach((a, i) => {
    const b = outer[(i + 1) % outer.length];
    if (onRay(a, b, origin) && !onWall((a.x + b.x) / 2, (a.y + b.y) / 2)) rays.push({ a, b });
  });
  if (!rays.length) return empty;

  // Square ends, then a disc round the end of the wall that casts each shadow (2026-12-20). The field
  // blur's corner pass wraps the light round a wall's end, so the colour has to reach round it too:
  // a strip with a square end stopped short there and showed as a line straight out from the end.
  // Not a round end on the strip itself, which would also bulge past the light's rim at its far end.
  // The lit side of the disc is cut away below with the rest of the lit shape.
  const offset = new ClipperLib.ClipperOffset(2, ARC_TOLERANCE * CLIPPER_SCALE);
  for (const { a, b } of rays) {
    offset.AddPath(
      toClipperPath({ points: [a.x, a.y, b.x, b.y] }),
      ClipperLib.JoinType.jtSquare,
      ClipperLib.EndType.etOpenButt
    );
  }
  const strips = new ClipperLib.Paths();
  offset.Execute(strips, feather * CLIPPER_SCALE);
  for (const { a, b } of rays) {
    const near = distance2(a.x, a.y, origin.x, origin.y, origin.x, origin.y) <= distance2(b.x, b.y, origin.x, origin.y, origin.x, origin.y) ? a : b;
    if (onWall(near.x, near.y)) strips.push(disc(near, feather));
  }
  // The drawn shape, holes wound against it for non-zero fill.
  const lit = [ring, ...holes].map((polygon, k) => {
    const path = toClipperPath(polygon);
    return (k > 0) && (Math.sign(area2(ringVertices(polygon))) === Math.sign(area2(outer))) ? path.reverse() : path;
  });
  const region = fromClipperPaths(difference(strips, lit));
  const fades = (a, b) => {
    const x = (a.x + b.x) / 2;
    const y = (a.y + b.y) / 2;
    return rays.some((ray) => distance2(x, y, ray.a.x, ray.a.y, ray.b.x, ray.b.y) < ON_WALL * ON_WALL);
  };
  // A point on a wall's back face can see along it to the wall's end, so that wall does not block
  // it. Without this every vertex the disc leaves on the back face read as looking through the wall,
  // and the triangles between them and the shadow's edge faded the colour too early.
  return fadeOutward(region, fades, blockers, feather, 1, null, ON_WALL);
}

/** A circle as a Clipper path, wound the way `ClipperOffset` winds its output. */
function disc(center, radius) {
  const steps = Math.max(12, Math.ceil((2 * Math.PI * radius) / 6));
  const points = [];
  for (let i = 0; i < steps; i++) {
    const angle = (i / steps) * 2 * Math.PI;
    points.push(center.x + radius * Math.cos(angle), center.y + radius * Math.sin(angle));
  }
  const path = toClipperPath({ points });
  return ClipperLib.Clipper.Orientation(path) ? path : path.reverse();
}

/**
 * Bands inside a region, from full along the edges `fades` picks to nothing a feather in: a light's
 * colour carried on past its own edge. The region's middle, past the feather, is left out.
 *
 * @param {PIXI.Polygon[]} region - Its rings, outer and holes, as Clipper gives them
 * @param {(a: object, b: object) => boolean} fades
 * @param {{a: object, b: object}[]} blockers
 * @param {number} feather
 * @param {number} start - The depth at the edge
 * @param {((x: number, y: number, depth: number) => number)|null} ease - See `fadeRings`
 */
function fadeOutward(region, fades, blockers, feather, start, ease, touch = 0) {
  const out = { points: [], depth: [], indices: [] };
  for (const { outer, holes } of groupRings(region)) {
    const rings = [outer, ...holes].map(ringVertices).filter((r) => r.length >= 3);
    if (!rings.length) continue;
    const mesh = fadeRings(rings, fades, blockers, feather, { solid: false, ease, touch });
    if (!mesh) continue;
    const first = out.depth.length;
    for (const value of mesh.points) out.points.push(value);
    for (const depth of mesh.depth) out.depth.push(start * (1 - depth));
    for (const i of mesh.indices) out.indices.push(first + i);
  }
  return out;
}

/**
 * Is an edge part of a ray from a light's origin: its line through the origin, and the origin before
 * its start or past its end, whichever way the ring runs, never between.
 */
function onRay(a, b, origin) {
  const length = Math.hypot(b.x - a.x, b.y - a.y);
  if (!(length > 1) || !origin) return false;
  const off = Math.abs((b.x - a.x) * (origin.y - a.y) - (b.y - a.y) * (origin.x - a.x)) / length;
  const t = ((origin.x - a.x) * (b.x - a.x) + (origin.y - a.y) * (b.y - a.y)) / (length * length);
  return (off < ON_RAY) && ((t * length < ON_RAY) || ((t - 1) * length > -ON_RAY));
}

/**
 * A region's mesh, solid in the middle and fading to nothing along the edges `fades` picks.
 *
 * @param {{x: number, y: number}[][]} rings - The outer ring, then its holes
 * @param {(a: object, b: object, ring: object[]) => boolean|number} fades - Asked of each edge: false
 *   keeps it sharp, true fades to nothing at it, a number fades to that depth at it
 * @param {{a: object, b: object}[]} blockers - Walls the ground's blur does not cross
 * @param {number} feather
 * @param {object} [options]
 * @param {boolean} [options.solid] - Also mesh the region's middle, past the fade, at depth 1
 * @param {(x: number, y: number, depth: number) => number} [options.ease] - Reshapes the depth at a
 *   point, before the mesh is refined against it
 * @returns {{points: number[], depth: number[], indices: number[]}|null}
 */
function fadeRings(rings, fades, blockers, feather, { solid = true, ease = null, touch = 0 } = {}) {
  if (!(feather > 0)) return null;
  // Out of the region: away from the outer ring's inside, into each hole.
  const out = (ring, k) => (k === 0 ? 1 : -1) * (Math.sign(area2(ring)) || 1);

  const runs = [];
  const segments = [];
  let length = 0;
  rings.forEach((ring, k) => {
    const sign = out(ring, k);
    const picked = ring.map((a, i) => fades(a, ring[(i + 1) % ring.length], ring));
    if (!picked.some(Boolean)) return;
    for (const { closed, at } of cutRuns(picked)) {
      const points = at.map((i) => ring[i]);
      const run = { closed, points };
      runs.push(run);
      for (let j = 0; j < (closed ? points.length : points.length - 1); j++) {
        const a = points[j];
        const b = points[(j + 1) % points.length];
        const span = Math.hypot(b.x - a.x, b.y - a.y);
        if (!(span > 0)) continue;
        // What `fades` answered for this edge: true fades it to nothing, a number to that depth.
        const pick = picked[at[j]];
        const floor = typeof pick === "number" ? pick : 0;
        segments.push({ a, b, span, floor, nx: ((b.y - a.y) / span) * sign, ny: (-(b.x - a.x) / span) * sign });
        length += span;
      }
    }
  });
  if (!segments.length) return null;

  // No longer than half the region is deep, so a small one keeps a solid core. A band with no core
  // drawn (`solid` false) has none to keep, and is the full feather.
  const area = Math.max(0, Math.abs(area2(rings[0])) - rings.slice(1).reduce((sum, r) => sum + Math.abs(area2(r)), 0)) / 2;
  const d = solid ? Math.min(feather, area / Math.max(length, 1)) : feather;
  if (!(d > 0.5)) return null;

  // Depth is the distance to the nearest fading edge, over the fade's length (2026-12-19). The first
  // version pushed each edge in by a fixed amount, and where a fading edge met a wall at a shallow
  // angle that band pinched to nothing and the fade showed as a line. Measured, a wall near a faded
  // corner fades a little at its end, and no corner is a special case.
  //
  // Measured only to an edge the point can see past without a wall in the way. The ground under the
  // mesh is blurred by a blur that stops at walls, so just behind a wall's end it stays as it was.
  // Measured straight round the end, the mesh faded there anyway and that ground showed through it
  // as a disc. A point that has to look through a wall is pushed away by how far it is from seeing
  // past the wall's end, which is nothing on the line that just grazes it, so the two sides meet
  // without a seam, the way the blur's own penumbra does.
  const depthAt = (x, y) => {
    let best = 1;
    const at = (floor, distance) => floor + (1 - floor) * Math.min(1, distance / d);
    for (const { a, b, span, floor, nx, ny } of segments) {
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const t = Math.max(0, Math.min(1, ((x - a.x) * dx + (y - a.y) * dy) / (span * span)));
      let distance = Math.hypot(a.x + t * dx - x, a.y + t * dy - y);
      if (at(floor, distance) >= best) continue;
      // Just outside the edge, and kept in from its ends so a corner's other side is not mistaken
      // for this one's.
      const inset = Math.min(EDGE_IN, span / 2) / span;
      const u = Math.max(inset, Math.min(1 - inset, t));
      const ox = a.x + u * dx + nx * EDGE_OUT;
      const oy = a.y + u * dy + ny * EDGE_OUT;
      const end = blockedAt(x, y, ox, oy, blockers, touch);
      if (end) distance += PENUMBRA * lineDistance(x, y, ox, oy, end.x, end.y);
      best = Math.min(best, at(floor, distance));
    }
    return ease ? ease(x, y, best) : best;
  };

  // The band is everything within `d` of a fading edge: those edges grown by `d` with round ends,
  // which Clipper does for open lines, cut to the region.
  const offset = new ClipperLib.ClipperOffset(2, ARC_TOLERANCE * CLIPPER_SCALE);
  for (const { closed, points } of runs) {
    offset.AddPath(
      toClipperPath({ points: points.flatMap((p) => [p.x, p.y]) }),
      ClipperLib.JoinType.jtRound,
      closed ? ClipperLib.EndType.etClosedLine : ClipperLib.EndType.etOpenRound
    );
  }
  const strips = new ClipperLib.Paths();
  offset.Execute(strips, d * CLIPPER_SCALE);
  // Holes wound against the outer ring, as non-zero fill needs.
  const region = rings.map((ring, k) => {
    const path = toClipperPath({ points: ring.flatMap((p) => [p.x, p.y]) });
    return (k > 0) && (Math.sign(area2(ring)) === Math.sign(area2(rings[0]))) ? path.reverse() : path;
  });

  const mesh = { points: [], depth: [], indices: [] };
  // One vertex per point, so a split edge is split the same way from both sides.
  const index = new Map();
  const vertex = (x, y, depth) => {
    const key = `${Math.round(x * CLIPPER_SCALE)},${Math.round(y * CLIPPER_SCALE)}`;
    let i = index.get(key);
    if (i === undefined) {
      i = mesh.depth.length;
      mesh.points.push(x, y);
      mesh.depth.push(depth ?? depthAt(x, y));
      index.set(key, i);
    }
    return i;
  };
  const at = (i) => ({ x: mesh.points[2 * i], y: mesh.points[2 * i + 1] });
  const off = (p, q) => {
    const a = at(p);
    const b = at(q);
    return Math.abs(depthAt((a.x + b.x) / 2, (a.y + b.y) / 2) - (mesh.depth[p] + mesh.depth[q]) / 2) > SPLIT_ERROR;
  };
  // The shader interpolates depth straight across a triangle, and the distance is not straight: across
  // a curve, the triangulation spans chords whose corners all lie on the edge, depth 0 throughout
  // while the middle should be partly faded. Halved until every edge's midpoint is close enough.
  const refine = (a, b, c, level) => {
    if ((level < MAX_SPLITS) && (off(a, b) || off(b, c) || off(c, a))) {
      const mid = (p, q) => {
        const u = at(p);
        const v = at(q);
        return vertex((u.x + v.x) / 2, (u.y + v.y) / 2);
      };
      const ab = mid(a, b);
      const bc = mid(b, c);
      const ca = mid(c, a);
      refine(a, ab, ca, level + 1);
      refine(ab, b, bc, level + 1);
      refine(ca, bc, c, level + 1);
      refine(ab, bc, ca, level + 1);
      return;
    }
    mesh.indices.push(a, b, c);
  };
  const triangulate = (paths, solid) => {
    for (const { outer, holes } of groupRings(fromClipperPaths(paths))) {
      const points = Array.from(outer.points);
      const starts = [];
      for (const hole of holes) {
        starts.push(points.length / 2);
        for (const value of hole.points) points.push(value);
      }
      const ids = [];
      for (let k = 0; k < points.length; k += 2) ids.push(vertex(points[k], points[k + 1], solid ? 1 : undefined));
      const triangles = PIXI.utils.earcut(points, starts, 2);
      for (let k = 0; k < triangles.length; k += 3) {
        const [a, b, c] = [ids[triangles[k]], ids[triangles[k + 1]], ids[triangles[k + 2]]];
        if (solid) mesh.indices.push(a, b, c);
        else refine(a, b, c, 0);
      }
    }
  };
  triangulate(intersection(region, strips), false);
  if (solid) triangulate(difference(region, strips), true);
  return mesh.indices.length ? mesh : null;
}

/**
 * The end of the first wall the segment from (px, py) to (qx, qy) crosses, the end the crossing is
 * nearer, or null when none crosses. Touching a wall's end is not crossing it.
 */
function blockedAt(px, py, qx, qy, walls, touch = 0) {
  const cross = (ax, ay, bx, by, cx, cy) => (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
  for (const { a, b } of walls) {
    const d1 = cross(a.x, a.y, b.x, b.y, px, py);
    // Starting on the wall itself, within `touch`, is not looking through it.
    if ((touch > 0) && (Math.abs(d1) <= touch * Math.hypot(b.x - a.x, b.y - a.y))) continue;
    const d2 = cross(a.x, a.y, b.x, b.y, qx, qy);
    if ((d1 > 1e-9 && d2 > 1e-9) || (d1 < -1e-9 && d2 < -1e-9)) continue;
    const d3 = cross(px, py, qx, qy, a.x, a.y);
    const d4 = cross(px, py, qx, qy, b.x, b.y);
    if (!((d3 > 1e-9 && d4 < -1e-9) || (d3 < -1e-9 && d4 > 1e-9))) continue;
    // How far along the wall it crosses, 0 at `a`.
    return Math.abs(d3) < Math.abs(d4) ? a : b;
  }
  return null;
}

/** Distance from (px, py) to the infinite line through (ax, ay) and (bx, by). */
function lineDistance(px, py, ax, ay, bx, by) {
  const length = Math.hypot(bx - ax, by - ay);
  if (!(length > 0)) return Math.hypot(px - ax, py - ay);
  return Math.abs((bx - ax) * (py - ay) - (by - ay) * (px - ax)) / length;
}

/** A ring with a vertex added wherever one of `points` lies within an edge. */
function splitAt(ring, points) {
  const out = [];
  ring.forEach((a, i) => {
    const b = ring[(i + 1) % ring.length];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const length2 = dx * dx + dy * dy;
    const margin = 1 / Math.sqrt(length2);
    const cuts = [];
    for (const p of points) {
      const t = ((p.x - a.x) * dx + (p.y - a.y) * dy) / length2;
      if ((t <= margin) || (t >= 1 - margin)) continue;
      if (distance2(p.x, p.y, a.x, a.y, b.x, b.y) < ON_WALL * ON_WALL) cuts.push(t);
    }
    out.push(a);
    cuts.sort((s, t) => s - t);
    cuts.forEach((t, k) => {
      if (k && ((t - cuts[k - 1]) < margin)) return;
      out.push({
        x: Math.round((a.x + dx * t) * CLIPPER_SCALE) / CLIPPER_SCALE,
        y: Math.round((a.y + dy * t) * CLIPPER_SCALE) / CLIPPER_SCALE,
      });
    });
  });
  return out;
}
