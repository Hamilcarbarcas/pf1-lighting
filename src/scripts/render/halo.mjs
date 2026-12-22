/**
 * Ground boundaries as real ramps instead of a blur. DESIGN.md §6.4.3.
 *
 * The ground cells partition the scene, so every boundary is a step. A halo is the collar outside a
 * cell, inner edge at the cell's level and outer edge at whatever cell lies there, painted
 * `MIN_COLOR`: the brighter cell's halo is the visible transition, and the darker cell's is min'd
 * away. Both cells emit one and no coordination is needed.
 *
 * Cost: two offsets, one difference and one triangulation per merged region, plus a containment
 * test per outer vertex.
 */

import { MODULE_ID } from "../constants.mjs";
import {
  CLIPPER_SCALE,
  containsPoint,
  difference,
  fromClipperPaths,
  groupRings,
  toClipperPath,
} from "../geometry.mjs";
import { HALO_SORT } from "./darkness-shaders.mjs";
import { darknessFor } from "./levels.mjs";
import * as fieldBlur from "./texture-blur.mjs";
import { levelAtDistance, width } from "./transition.mjs";

/**
 * Minkowski offset in scene pixels; negative erodes. `jtMiter`: one point per input vertex, so
 * corners stay corners and circles keep their resolution. The limit squares off sharp reflex
 * corners.
 */
function offsetPaths(paths, delta) {
  if (!paths.length || !delta) return paths;
  const co = new ClipperLib.ClipperOffset(2, 0.25);
  co.AddPaths(paths, ClipperLib.JoinType.jtMiter, ClipperLib.EndType.etClosedPolygon);
  const out = new ClipperLib.Paths();
  co.Execute(out, delta * CLIPPER_SCALE);
  return out;
}

function cellPaths(cell) {
  const paths = [toClipperPath(cell.polygon, CLIPPER_SCALE)];
  for (const hole of cell.holes ?? []) {
    const path = toClipperPath(hole, CLIPPER_SCALE);
    if (path.length >= 3) paths.push(path);
  }
  return paths;
}

/**
 * The level of whichever cell covers a point, or `null` where none does. Linear over the few
 * cells; even-odd, so a hole belongs to what fills it.
 */
function levelAtPoint(point, cells) {
  for (const cell of cells) {
    if (!cell.bounds.contains(point.x, point.y)) continue;
    if (containsPoint(cell.rings, point)) return cell.level;
  }
  return null;
}

/**
 * Rings across the transition, outermost last. Two give a straight ramp that scallops along a
 * curve's chords; four carry a smoothstep and cut chord error by its square.
 */
const RINGS = 4;

/**
 * One halo per ground region, outward from the boundary, so every vertex needing a neighbor is
 * outside where the lookup is exact. The transition sits on the darker side of a boundary.
 *
 * @param {object[]} cells - `{polygon, holes, tier}`, the same list the painter is given
 * @returns {object[]} Ramp payloads in `render/gradient.mjs`'s shape
 */
export function halosFrom(cells) {
  // §6.4.4: the blur and the halo are alternatives.
  if (fieldBlur.isEnabled()) return [];

  const reach = width();
  if (!(reach > 0) || !cells.length) return [];

  const prepared = [];
  for (const cell of cells) {
    if (!(cell?.polygon?.points?.length >= 6) || cell.tier === undefined) continue;
    const rings = cell.holes?.length ? [cell.polygon, ...cell.holes] : [cell.polygon];
    prepared.push({
      cell,
      rings,
      bounds: cell.polygon.getBounds(),
      level: darknessFor(cell.tier).level,
    });
  }
  if (!prepared.length) return [];

  const out = [];
  let index = 0;

  for (const entry of prepared) {
    const paths = cellPaths(entry.cell);
    if (!paths.length) continue;

    const vertices = [];
    const levels = [];
    const indices = [];

    let previous = paths;
    for (let k = 1; k <= RINGS; k++) {
      const distance = (reach * k) / RINGS;
      const grown = offsetPaths(paths, distance);
      if (!grown.length) break;

      const band = difference(grown, previous);
      // Once per band, not per vertex.
      const innerPolygons = fromClipperPaths(previous, CLIPPER_SCALE);
      previous = grown;
      if (!band.length) continue;

      // The band spans `[(k-1)/RINGS, k/RINGS]` of the transition, all outside the cell.
      const near = ((k - 1) * reach) / RINGS;
      const far = distance;

      for (const group of groupRings(fromClipperPaths(band, CLIPPER_SCALE))) {
        const ring = group.outer;
        if (!(ring?.points?.length >= 6)) continue;
        const points = group.holes?.length ? Array.from(ring.points) : ring.points;
        const holeIndices = [];
        for (const hole of group.holes ?? []) {
          if (!(hole?.points?.length >= 6)) continue;
          holeIndices.push(points.length / 2);
          for (const value of hole.points) points.push(value);
        }

        const tri = PIXI.utils.earcut(points, holeIndices.length ? holeIndices : null, 2);
        if (!tri.length) continue;

        const base = vertices.length / 2;
        for (let i = 0; i < points.length; i += 2) {
          const point = { x: points[i], y: points[i + 1] };
          vertices.push(point.x, point.y);

          // Which end of the band this vertex is on: inner vertices lie inside the previous ring.
          const inner = near > 0 && containsPoint(innerPolygons, point);
          const d = inner || containsPoint(entry.rings, point) ? near : far;

          const neighbour = levelAtPoint(point, prepared) ?? entry.level;
          levels.push(
            levelAtDistance(d, [
              { r0: -Infinity, r1: 0, level: entry.level },
              { r0: 0, r1: reach, level: neighbour },
              { r0: reach, r1: Infinity, level: neighbour },
            ])
          );
        }
        for (const i of tri) indices.push(base + i);
      }
    }

    if (indices.length < 3) continue;

    out.push({
      id: `${MODULE_ID}.halo.${index++}`,
      kind: "halo",
      blendMode: "MIN_COLOR",
      sortLevel: HALO_SORT,
      nominal: entry.level,
      vertices: new Float32Array(vertices),
      levels: new Float32Array(levels),
      indices: new Uint32Array(indices),
      bounds: entry.bounds.clone().pad(reach),
      // No outline: a halo straddles two cells.
      outline: [],
      triangles: indices.length / 3,
    });
  }

  return out;
}
