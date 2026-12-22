/**
 * Geodesic distance on a grid, for light spill. DESIGN.md §3.4.1.
 *
 * Spill brightness is a function of the shortest path from the opening through open floor:
 * `tier = spillTier − steps(d)`. Corner bending, multiple bends and the region clip need no cases.
 *
 * {@link march} solves the eikonal equation |∇d| = 1/F by the fast marching method, not flood fill
 * or 8-neighbor Dijkstra: those are anisotropic (up to 7.6% long on diagonals) and a diagonal step
 * can squeeze through a wall corner. The update is 4-neighbor, upwind and second order. Measured
 * worst diagonal error is 2.47%, 1.7 ft over a 70 ft ladder (DESIGN.md Appendix D has the tables).
 *
 * Pure model arithmetic: no PIXI, no settings beyond the cell size, no knowledge of what an
 * aperture is (`model/spill.mjs` decides that).
 */

import { MODULE_ID, passesLight, spillStepsOver } from "../constants.mjs";
import { TIER } from "./tiers.mjs";

export const SETTING_CELL = "spillCellSize";

/**
 * Grid resolution in scene pixels. 25 px is a quarter grid square: a 10 ft band is eight cells and a
 * 5 ft doorway four. Walls are cut links ({@link cutLinks}), so resolution costs only contour
 * precision (half a cell), not floor. Halving it costs about five times as much.
 */
const DEFAULT_CELL = 25;

export function cellSize() {
  try {
    const value = Number(game.settings.get(MODULE_ID, SETTING_CELL));
    return Number.isFinite(value) && value > 0 ? value : DEFAULT_CELL;
  } catch {
    return DEFAULT_CELL;
  }
}

export function registerSettings() {
  game.settings.register(MODULE_ID, SETTING_CELL, {
    name: "Spill grid resolution",
    hint:
      "How finely the spill's distance field is sampled, in pixels. Smaller places the edges " +
      "between brightnesses more precisely and costs about five times as much for each halving. " +
      "The symptom of too coarse is a brightness edge that does not quite follow the wall it " +
      "should be running along.",
    scope: "world",
    config: false,
    type: Number,
    default: DEFAULT_CELL,
    range: { min: 5, max: 100, step: 5 },
    onChange: () => Hooks.callAll(`${MODULE_ID}.geodesicResolutionChanged`),
  });
}

/* -------------------------------------------- */
/*  The grid                                    */
/* -------------------------------------------- */

/**
 * A cell grid covering `rect`, snapped outward to cell multiples, so overlapping grids share a
 * lattice.
 *
 * @param {{x: number, y: number, width: number, height: number}} rect
 * @param {number} [cell]
 */
export function makeGrid(rect, cell = cellSize()) {
  const x0 = Math.floor(rect.x / cell) * cell;
  const y0 = Math.floor(rect.y / cell) * cell;
  const cols = Math.max(1, Math.ceil((rect.x + rect.width - x0) / cell));
  const rows = Math.max(1, Math.ceil((rect.y + rect.height - y0) / cell));
  return { x0, y0, cols, rows, cell, size: cols * rows };
}

/** Center of a cell, in scene pixels. */
export function centerOf(grid, index) {
  const ix = index % grid.cols;
  const iy = (index - ix) / grid.cols;
  return { x: grid.x0 + (ix + 0.5) * grid.cell, y: grid.y0 + (iy + 0.5) * grid.cell };
}

/** Cell containing a scene point, or `-1` if it is off the grid. */
export function indexAt(grid, x, y) {
  const ix = Math.floor((x - grid.x0) / grid.cell);
  const iy = Math.floor((y - grid.y0) / grid.cell);
  if (ix < 0 || iy < 0 || ix >= grid.cols || iy >= grid.rows) return -1;
  return iy * grid.cols + ix;
}

/* -------------------------------------------- */
/*  Rasterizing the obstacles                   */
/* -------------------------------------------- */

/**
 * Do two segments cross? `<= 0`, so touching or collinear counts: a spurious block costs a detour,
 * a missed one is light through a wall.
 */
function crosses(ax, ay, bx, by, cx, cy, dx, dy) {
  const abx = bx - ax;
  const aby = by - ay;
  const cdx = dx - cx;
  const cdy = dy - cy;
  const r1 = abx * (cy - ay) - aby * (cx - ax);
  const r2 = abx * (dy - ay) - aby * (dx - ax);
  const r3 = cdx * (ay - cy) - cdy * (ax - cx);
  const r4 = cdx * (by - cy) - cdy * (bx - cx);
  return r1 * r2 <= 0 && r3 * r4 <= 0;
}

/**
 * Visit every cell a segment passes through: Amanatides–Woo supercover traversal. Bresenham skips
 * cells at steep diagonals, which would be a hole in a wall.
 */
function walkCells(grid, ax, ay, bx, by, visit) {
  const { x0, y0, cols, rows, cell } = grid;

  const px = (ax - x0) / cell;
  const py = (ay - y0) / cell;
  const qx = (bx - x0) / cell;
  const qy = (by - y0) / cell;

  // Whole-segment rejection: most edges are nowhere near this grid.
  if (Math.max(px, qx) < 0 || Math.min(px, qx) > cols) return;
  if (Math.max(py, qy) < 0 || Math.min(py, qy) > rows) return;

  const dx = qx - px;
  const dy = qy - py;

  let ix = Math.floor(px);
  let iy = Math.floor(py);
  const ex = Math.floor(qx);
  const ey = Math.floor(qy);

  const stepX = dx > 0 ? 1 : dx < 0 ? -1 : 0;
  const stepY = dy > 0 ? 1 : dy < 0 ? -1 : 0;
  const tDeltaX = stepX ? Math.abs(1 / dx) : Infinity;
  const tDeltaY = stepY ? Math.abs(1 / dy) : Infinity;
  let tMaxX = stepX ? (stepX > 0 ? ix + 1 - px : px - ix) * tDeltaX : Infinity;
  let tMaxY = stepY ? (stepY > 0 ? iy + 1 - py : py - iy) * tDeltaY : Infinity;

  const at = () => {
    if (ix >= 0 && iy >= 0 && ix < cols && iy < rows) visit(ix, iy);
  };

  at();
  // Bounded by the Manhattan span plus slack, so a NaN cannot spin forever.
  const limit = Math.abs(ex - ix) + Math.abs(ey - iy) + 4;
  for (let n = 0; n < limit && (ix !== ex || iy !== ey); n++) {
    if (tMaxX < tMaxY) {
      ix += stepX;
      tMaxX += tDeltaX;
    } else {
      iy += stepY;
      tMaxY += tDeltaY;
    }
    at();
  }
}

/**
 * Cut every cell-to-cell link a segment crosses. A wall is a barrier between places, not a place:
 * every cell keeps a value, and `h[i]` (link `i` → `i+1`) or `v[i]` (`i` → `i+cols`) is cut.
 *
 * - No erosion: the discontinuity lands exactly on the wall (§6.4.7 keeps it sharp).
 * - No leak: any 4-connected path across a wall crosses one of its links, and all are cut.
 * - Narrow openings survive: a gap passes from two cells wide (2.5 ft at the default).
 *
 * All four links of each visited cell are tested, redundantly, so completeness is obvious.
 *
 * @returns {number} Links newly cut
 */
function cutLinks(grid, links, ax, ay, bx, by) {
  const { x0, y0, cols, rows, cell } = grid;
  const { h, v } = links;
  let cut = 0;

  walkCells(grid, ax, ay, bx, by, (ix, iy) => {
    const i = iy * cols + ix;
    const cx = x0 + (ix + 0.5) * cell;
    const cy = y0 + (iy + 0.5) * cell;

    if (ix < cols - 1 && !h[i] && crosses(ax, ay, bx, by, cx, cy, cx + cell, cy)) {
      h[i] = 1;
      cut++;
    }
    if (ix > 0 && !h[i - 1] && crosses(ax, ay, bx, by, cx - cell, cy, cx, cy)) {
      h[i - 1] = 1;
      cut++;
    }
    if (iy < rows - 1 && !v[i] && crosses(ax, ay, bx, by, cx, cy, cx, cy + cell)) {
      v[i] = 1;
      cut++;
    }
    if (iy > 0 && !v[i - cols] && crosses(ax, ay, bx, by, cx, cy - cell, cx, cy)) {
      v[i - cols] = 1;
      cut++;
    }
  });

  return cut;
}

/** An empty link set for a grid. */
export const emptyLinks = (grid) => ({
  h: new Uint8Array(grid.size),
  v: new Uint8Array(grid.size),
});

/**
 * Every light-blocking edge on the scene, cut into the link set. Uses {@link passesLight}, shared
 * with `spill.isAperture` and `render/wall-mask.mjs`, so an aperture never both seeds and blocks.
 * `surfaceCap`: raised surfaces no higher than this are stepped over (§3.4.4).
 */
export function blockingLinks(grid, { skip = null, links = emptyLinks(grid), surfaceCap = Infinity } = {}) {
  let edges = 0;
  let cut = 0;

  for (const edge of canvas?.edges?.values() ?? []) {
    if (passesLight(edge)) continue;
    // §3.4.4: a Solid tile low enough for the spill to reach is a surface, not a room boundary.
    if (spillStepsOver(edge, surfaceCap)) continue;
    if (!edge.a || !edge.b) continue;
    if (skip?.(edge)) continue;
    edges++;
    cut += cutLinks(grid, links, edge.a.x, edge.a.y, edge.b.x, edge.b.y);
  }
  return { links, edges, cut };
}

/**
 * Cut every link crossing a region outline, so the fill cannot leave the room. A barrier rather than
 * a boolean clip of the bands, which is what produced slivers.
 */
export function cutRegionBoundary(grid, links, polygons) {
  if (!polygons?.length) return 0;
  let cut = 0;
  for (const polygon of polygons) {
    const pts = polygon?.points ?? [];
    if (pts.length < 6) continue;
    for (let i = 0; i < pts.length; i += 2) {
      const j = (i + 2) % pts.length;
      cut += cutLinks(grid, links, pts[i], pts[i + 1], pts[j], pts[j + 1]);
    }
  }
  return cut;
}

/* -------------------------------------------- */
/*  The march                                   */
/* -------------------------------------------- */

/**
 * Binary min-heap over `(key, cell)`, with lazy deletion: an improved cell is pushed again and the
 * stale entry skipped on pop. Each cell is pushed about 1–2 times.
 */
class MinHeap {
  constructor(capacity = 1024) {
    this.keys = new Float64Array(capacity);
    this.vals = new Int32Array(capacity);
    this.n = 0;
  }

  #grow() {
    const keys = new Float64Array(this.keys.length * 2);
    const vals = new Int32Array(this.vals.length * 2);
    keys.set(this.keys);
    vals.set(this.vals);
    this.keys = keys;
    this.vals = vals;
  }

  push(key, val) {
    if (this.n === this.keys.length) this.#grow();
    let i = this.n++;
    this.keys[i] = key;
    this.vals[i] = val;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (this.keys[p] <= this.keys[i]) break;
      const k = this.keys[p];
      const v = this.vals[p];
      this.keys[p] = this.keys[i];
      this.vals[p] = this.vals[i];
      this.keys[i] = k;
      this.vals[i] = v;
      i = p;
    }
  }

  /** @returns {number} The cell, with its key in {@link topKey}; `-1` when empty. */
  pop() {
    if (!this.n) return -1;
    const val = this.vals[0];
    this.topKey = this.keys[0];
    this.n--;
    if (!this.n) return val;
    this.keys[0] = this.keys[this.n];
    this.vals[0] = this.vals[this.n];
    let i = 0;
    for (;;) {
      const l = 2 * i + 1;
      const r = l + 1;
      let m = i;
      if (l < this.n && this.keys[l] < this.keys[m]) m = l;
      if (r < this.n && this.keys[r] < this.keys[m]) m = r;
      if (m === i) break;
      const k = this.keys[m];
      const v = this.vals[m];
      this.keys[m] = this.keys[i];
      this.vals[m] = this.vals[i];
      this.keys[i] = k;
      this.vals[i] = v;
      i = m;
    }
    return val;
  }
}

const FROZEN = 2;

/**
 * Fast marching method: geodesic distance from a seed set, in scene pixels.
 *
 * For a cell with best frozen horizontal neighbor `a` and vertical `b`, and `h = cell / F`:
 *
 * ```
 * max(0, T − a)² + max(0, T − b)² = h²
 * ```
 *
 * When the neighbors differ by more than `h`, `T = min(a,b) + h`; otherwise the quadratic's larger
 * root, which interpolates the front's direction across both axes.
 *
 * A cut link is a missing neighbor, handled like the grid edge. The second-order term reads two
 * cells upwind, so it checks both links, or it takes a derivative through a wall.
 *
 * @param {object} options
 * @param {object} options.grid
 * @param {{h: Uint8Array, v: Uint8Array}} options.links - Cut links; see {@link cutLinks}
 * @param {{index: number, value: number}[]} options.seeds - `value` in scene pixels
 * @param {Float32Array|null} [options.speed] - 0..1 per cell; `null` means 1 everywhere
 * @param {number} [options.maxDistance] - Stop once the front passes this, in scene pixels
 * @returns {{dist: Float32Array, visited: number, pushes: number}}
 */
export function march({ grid, links, seeds, speed = null, maxDistance = Infinity }) {
  const { cols, rows, cell, size } = grid;
  const linkH = links.h;
  const linkV = links.v;
  const dist = new Float32Array(size).fill(Infinity);
  const state = new Uint8Array(size);
  const heap = new MinHeap(Math.min(size, 4096));

  let pushes = 0;
  for (const { index, value } of seeds) {
    if (index < 0 || index >= size) continue;
    if (value >= dist[index]) continue;
    dist[index] = value;
    // Push the stored (float32) value, so the stale-entry test on pop compares like with like.
    heap.push(dist[index], index);
    pushes++;
  }

  const solve = (j) => {
    const jx = j % cols;
    const jy = (j - jx) / cols;

    // Slowness, with speed clamped above zero so a caller's 0 cannot spread NaN.
    const h = cell / Math.max(1e-3, speed ? speed[j] : 1);

    // Per axis: the nearer neighbor, then one further along for the second-order term if it is
    // upwind (`x2 <= x1`). Each `t₂` test also checks its own link.
    let x1 = Infinity;
    let x2 = Infinity;
    if (jx > 0 && !linkH[j - 1] && state[j - 1] === FROZEN) {
      x1 = dist[j - 1];
      if (jx > 1 && !linkH[j - 2] && state[j - 2] === FROZEN && dist[j - 2] <= x1) x2 = dist[j - 2];
    }
    if (jx < cols - 1 && !linkH[j] && state[j + 1] === FROZEN && dist[j + 1] < x1) {
      x1 = dist[j + 1];
      x2 =
        jx < cols - 2 && !linkH[j + 1] && state[j + 2] === FROZEN && dist[j + 2] <= x1
          ? dist[j + 2]
          : Infinity;
    }

    let y1 = Infinity;
    let y2 = Infinity;
    if (jy > 0 && !linkV[j - cols] && state[j - cols] === FROZEN) {
      y1 = dist[j - cols];
      if (
        jy > 1 &&
        !linkV[j - 2 * cols] &&
        state[j - 2 * cols] === FROZEN &&
        dist[j - 2 * cols] <= y1
      ) {
        y2 = dist[j - 2 * cols];
      }
    }
    if (jy < rows - 1 && !linkV[j] && state[j + cols] === FROZEN && dist[j + cols] < y1) {
      y1 = dist[j + cols];
      y2 =
        jy < rows - 2 &&
        !linkV[j + cols] &&
        state[j + 2 * cols] === FROZEN &&
        dist[j + 2 * cols] <= y1
          ? dist[j + 2 * cols]
          : Infinity;
    }

    if (x1 === Infinity && y1 === Infinity) return Infinity;

    // ΣA(T − b)² = h², per axis. First order: `(T − t₁)²`. Second order: `(3T − 4t₁ + t₂)/2`,
    // contributing `(9/4)(T − b)²` with `b = (4t₁ − t₂)/3`.
    let A = 0;
    let B = 0;
    let C = -h * h;
    let bound = -Infinity;

    const add = (t1, t2) => {
      if (t1 === Infinity) return;
      if (t2 === Infinity) {
        A += 1;
        B -= 2 * t1;
        C += t1 * t1;
      } else {
        const b = (4 * t1 - t2) / 3;
        A += 2.25;
        B -= 4.5 * b;
        C += 2.25 * b * b;
      }
      // The solution must lie downwind of every neighbor it used, or fall back to one axis.
      if (t1 > bound) bound = t1;
    };

    add(x1, x2);
    add(y1, y2);

    const oneAxis = Math.min(x1, y1) + h;
    const disc = B * B - 4 * A * C;
    if (disc < 0) return oneAxis;
    const T = (-B + Math.sqrt(disc)) / (2 * A);
    return T < bound ? oneAxis : T;
  };

  let visited = 0;
  for (;;) {
    const i = heap.pop();
    if (i < 0) break;
    if (state[i] === FROZEN) continue;
    // Stale entry.
    if (heap.topKey > dist[i]) continue;
    if (heap.topKey > maxDistance) break;

    state[i] = FROZEN;
    visited++;

    const ix = i % cols;
    const iy = (i - ix) / cols;

    const relax = (j) => {
      if (state[j] === FROZEN) return;
      const t = solve(j);
      if (t < dist[j]) {
        dist[j] = t;
        // The stored value, as in the seeding loop.
        heap.push(dist[j], j);
        pushes++;
      }
    };

    if (ix > 0 && !linkH[i - 1]) relax(i - 1);
    if (ix < cols - 1 && !linkH[i]) relax(i + 1);
    if (iy > 0 && !linkV[i - cols]) relax(i - cols);
    if (iy < rows - 1 && !linkV[i]) relax(i + cols);
  }

  return { dist, visited, pushes };
}

/* -------------------------------------------- */
/*  Distance → tier                             */
/* -------------------------------------------- */

/**
 * The falloff ladder: how far each brightness carries before it steps down. Per-tier widths,
 * cumulative: 40 / 20 / 10 gives 70 ft from Bright and 30 ft from Normal. `floorTier` is
 * `max(interiorTier + 1, TIER.DIM)` at the call site.
 *
 * @param {number} spillTier
 * @param {number} floorTier
 * @param {Record<number, number>} widthsFeet - Keyed by {@link TIER}
 * @returns {{tier: number, from: number, until: number}[]} Cumulative, in **feet**
 */
export function ladder(spillTier, floorTier, widthsFeet) {
  const steps = [];
  let acc = 0;
  for (let tier = spillTier; tier >= floorTier; tier--) {
    const width = Number(widthsFeet?.[tier]) || 0;
    if (width <= 0) break;
    steps.push({ tier, from: acc, until: (acc += width) });
  }
  return steps;
}

/* -------------------------------------------- */
/*  Field → polygons                            */
/* -------------------------------------------- */

/**
 * Marching squares: the boundary of `dist < threshold`, as closed rings in scene pixels.
 *
 * Rings are nested discs, not annuli: `AT_LEAST` folds by `max`, so no differencing is needed.
 *
 * Vertices are keyed by lattice edge (`2·cell` horizontal, `+ 1` vertical), so two cells sharing
 * a crossing agree exactly and chaining needs no tolerance.
 *
 * Against an unreachable (`Infinity`) neighbor the crossing goes at the cell boundary, which is where
 * the wall is. Saddles resolve on the four-corner average; any `Infinity` counts the center as
 * outside, so a wall never joins two lobes.
 *
 * @param {object} grid
 * @param {Float32Array} dist
 * @param {number} threshold - Scene pixels
 * @returns {{x: number, y: number}[][]} Closed rings; holes wind against their outer
 */
export function contour(grid, dist, threshold) {
  const { cols, rows, cell, x0, y0 } = grid;
  if (!(threshold > 0)) return [];

  const vertex = new Map();
  const next = new Map();

  // Fraction along an edge at which the field crosses `threshold`.
  const cut = (da, db) => {
    if (!Number.isFinite(da) || !Number.isFinite(db)) return 0.5;
    const span = db - da;
    if (Math.abs(span) < 1e-9) return 0.5;
    const t = (threshold - da) / span;
    return t < 0 ? 0 : t > 1 ? 1 : t;
  };

  for (let iy = 0; iy < rows - 1; iy++) {
    for (let ix = 0; ix < cols - 1; ix++) {
      const i0 = iy * cols + ix; // top-left
      const i1 = i0 + 1; // top-right
      const i3 = i0 + cols; // bottom-left
      const i2 = i3 + 1; // bottom-right

      const d0 = dist[i0];
      const d1 = dist[i1];
      const d2 = dist[i2];
      const d3 = dist[i3];

      const b0 = d0 < threshold;
      const b1 = d1 < threshold;
      const b2 = d2 < threshold;
      const b3 = d3 < threshold;

      let code = (b0 ? 1 : 0) | (b1 ? 2 : 0) | (b2 ? 4 : 0) | (b3 ? 8 : 0);
      if (code === 0 || code === 15) continue;

      const left = x0 + (ix + 0.5) * cell;
      const top = y0 + (iy + 0.5) * cell;

      // Edge index → key, registering the crossing point on first use.
      const edge = (k) => {
        let key;
        let x;
        let y;
        if (k === 0) {
          key = 2 * i0;
          x = left + cut(d0, d1) * cell;
          y = top;
        } else if (k === 1) {
          key = 2 * i1 + 1;
          x = left + cell;
          y = top + cut(d1, d2) * cell;
        } else if (k === 2) {
          key = 2 * i3;
          x = left + cut(d3, d2) * cell;
          y = top + cell;
        } else {
          key = 2 * i0 + 1;
          x = left;
          y = top + cut(d0, d3) * cell;
        }
        if (!vertex.has(key)) vertex.set(key, { x, y });
        return key;
      };

      // Saddles: join the pair that agrees with the cell's own centre.
      if (code === 5 || code === 10) {
        const finite =
          Number.isFinite(d0) && Number.isFinite(d1) && Number.isFinite(d2) && Number.isFinite(d3);
        const middle = finite && (d0 + d1 + d2 + d3) / 4 < threshold;
        if (code === 5 && middle) code = -5;
        if (code === 10 && middle) code = -10;
      }

      const link = (from, to) => next.set(edge(from), edge(to));

      switch (code) {
        case 1: link(3, 0); break;
        case 2: link(0, 1); break;
        case 3: link(3, 1); break;
        case 4: link(1, 2); break;
        case 5: link(3, 0); link(1, 2); break;
        case -5: link(3, 2); link(1, 0); break;
        case 6: link(0, 2); break;
        case 7: link(3, 2); break;
        case 8: link(2, 3); break;
        case 9: link(2, 0); break;
        case 10: link(0, 1); link(2, 3); break;
        case -10: link(0, 3); link(2, 1); break;
        case 11: link(2, 1); break;
        case 12: link(1, 3); break;
        case 13: link(1, 0); break;
        case 14: link(0, 3); break;
        default: break;
      }
    }
  }

  // Each crossing has one outgoing and one incoming segment, so every walk closes.
  const rings = [];
  const seen = new Set();
  for (const start of next.keys()) {
    if (seen.has(start)) continue;
    const ring = [];
    let key = start;
    for (let guard = 0; guard <= next.size; guard++) {
      if (seen.has(key)) break;
      seen.add(key);
      ring.push(vertex.get(key));
      const step = next.get(key);
      if (step === undefined || step === start) break;
      key = step;
    }
    if (ring.length >= 3) rings.push(ring);
  }
  return rings;
}

/** Total reach of a ladder, in feet. */
export const reachOf = (steps) => (steps.length ? steps[steps.length - 1].until : 0);

/** Which tier a distance falls in, or `null` past the end of the ladder. */
export function tierAtDistance(steps, feet) {
  for (const step of steps) if (feet < step.until) return step.tier;
  return null;
}

/* -------------------------------------------- */
/*  The aperture's own shape                    */
/* -------------------------------------------- */

/**
 * Seed cells across an aperture, one cell inside the room.
 *
 * Pushed a full cell off the wall, so seeds are clearly inside the boundary
 * {@link cutRegionBoundary} cut. Sampled at half-cell spacing, de-duplicated. A cell seeds only if its
 * center projects onto the opening on the inward side (DESIGN.md §3.4, "Seeds past the opening's
 * end") and lies inside `region`; otherwise the push goes a cell deeper, up to `depth`, where
 * `apertureInfo` found the room (§3.4, "Seeds outside the room"). An opening too narrow to hold a
 * cell center keeps its midpoint's cell.
 *
 * @param {object} grid
 * @param {{a: Point, b: Point, normal: Point, depth?: number}} opening
 * @param {PIXI.Polygon[]|null} [region] The room; seeds outside it are dropped
 */
export function seedAperture(grid, { a, b, normal, depth = 0 }, region = null) {
  const length = Math.hypot(b.x - a.x, b.y - a.y);
  const count = Math.max(2, Math.ceil(length / (grid.cell * 0.5)) + 1);
  const ux = length > 0 ? (b.x - a.x) / length : 0;
  const uy = length > 0 ? (b.y - a.y) / length : 0;

  // Is this cell's center over the opening (projected within its ends) and on its inward side?
  const onOpening = (index) => {
    const cx = grid.x0 + (((index % grid.cols) + 0.5) * grid.cell);
    const cy = grid.y0 + ((Math.floor(index / grid.cols) + 0.5) * grid.cell);
    const along = ((cx - a.x) * ux) + ((cy - a.y) * uy);
    const across = ((cx - a.x) * normal.x) + ((cy - a.y) * normal.y);
    return (along >= 0) && (along <= length) && (across > 0);
  };

  // Is this cell's center inside the room? Even-odd, as `containsPoint`.
  const inRoom = (index) => {
    if (!region?.length) return true;
    const { x, y } = centerOf(grid, index);
    let crossings = 0;
    for (const polygon of region) if (polygon.contains(x, y)) crossings++;
    return crossings % 2 === 1;
  };

  // One push depth: cells on the opening and in the room, with the midpoint's cell as fallback.
  const across = (push) => {
    const seeds = [];
    const seen = new Set();
    let fallback = -1;
    for (let k = 0; k < count; k++) {
      const t = k / (count - 1);
      const x = a.x + (b.x - a.x) * t + normal.x * push;
      const y = a.y + (b.y - a.y) * t + normal.y * push;
      const index = indexAt(grid, x, y);
      if (index < 0 || seen.has(index)) continue;
      seen.add(index);
      if (!inRoom(index)) continue;
      if ((fallback < 0) && (k === Math.floor((count - 1) / 2))) fallback = index;
      if (!onOpening(index)) continue;
      seeds.push({ index, value: 0 });
    }
    if (!seeds.length && (fallback >= 0)) seeds.push({ index: fallback, value: 0 });
    return seeds;
  };

  // A cell in, then deeper until a seed lands, capped at `depth`.
  const last = Math.max(grid.cell, depth);
  for (let push = grid.cell; ; push = Math.min(push + grid.cell, last)) {
    const seeds = across(push);
    if (seeds.length || (push >= last)) return seeds;
  }
}

/**
 * A speed field expressing the spill cone as anisotropy, not as a boundary. Direction belongs to
 * travel, not seeds, so it is charged through `F`: `F = 1` within `halfAngle` of the inward
 * normal, falling to `graze` at 90°. At `graze = 0.45`, five feet sideways costs eleven.
 *
 * θ is measured from the aperture without regard to walls, so light bending round a corner is still
 * charged as grazing. A probe argument, not a setting: unused while `graze` is 1.
 */
export function coneSpeed(grid, { a, b, normal, halfAngle, graze }) {
  const speed = new Float32Array(grid.size).fill(1);
  if (!(graze < 1) || !(halfAngle < Math.PI / 2)) return speed;

  const abx = b.x - a.x;
  const aby = b.y - a.y;
  const len2 = abx * abx + aby * aby || 1;
  const span = Math.PI / 2 - halfAngle;

  for (let i = 0; i < grid.size; i++) {
    const p = centerOf(grid, i);
    // Nearest point on the aperture: an area source (§7.2).
    let t = ((p.x - a.x) * abx + (p.y - a.y) * aby) / len2;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    const vx = p.x - (a.x + abx * t);
    const vy = p.y - (a.y + aby * t);
    const r = Math.hypot(vx, vy);
    if (r < 1e-6) continue;

    const cos = (vx * normal.x + vy * normal.y) / r;
    const theta = Math.acos(cos < -1 ? -1 : cos > 1 ? 1 : cos);
    if (theta <= halfAngle) continue;

    const f = Math.min(1, (theta - halfAngle) / span);
    speed[i] = 1 + (graze - 1) * f;
  }
  return speed;
}

/* -------------------------------------------- */
/*  One aperture, end to end                    */
/* -------------------------------------------- */

/**
 * Everything above, for one window: grid, obstacles, seeds, speed, march. A console probe;
 * {@link fillRoom} ships. The grid is the aperture's box grown by the ladder's reach.
 *
 * @param {object} options
 * @param {{x: number, y: number}} options.a - Aperture endpoint
 * @param {{x: number, y: number}} options.b - Aperture endpoint
 * @param {{x: number, y: number}} options.normal - Unit inward normal, toward the dark room
 * @param {{tier: number, from: number, until: number}[]} options.steps - From {@link ladder}
 * @param {PIXI.Polygon[]} [options.region] - The enclosing interior; the fill will not leave it
 * @param {number} [options.halfAngle] - Radians; omit for no cone
 * @param {number} [options.graze] - Speed at 90° off the normal; 1 disables the cone
 * @param {number} [options.surfaceCap] - Highest raised surface the spill reaches (§3.4.4)
 */
export function fill({ a, b, normal, steps, region = null, halfAngle = null, graze = 1, surfaceCap = Infinity }) {
  const t0 = performance.now();
  const feetToPixels = canvas?.dimensions?.distancePixels ?? 1;
  const reach = reachOf(steps) * feetToPixels;
  if (!(reach > 0)) return null;

  const cell = cellSize();
  const rect = {
    x: Math.min(a.x, b.x) - reach - cell,
    y: Math.min(a.y, b.y) - reach - cell,
    width: Math.abs(b.x - a.x) + 2 * (reach + cell),
    height: Math.abs(b.y - a.y) + 2 * (reach + cell),
  };
  const grid = makeGrid(rect, cell);

  const { links, edges, cut } = blockingLinks(grid, { surfaceCap });
  // After the walls: links along a wall are already cut.
  const boundary = region ? cutRegionBoundary(grid, links, region) : 0;

  const seeds = seedAperture(grid, { a, b, normal }, region);
  if (!seeds.length) {
    return {
      grid,
      links,
      dist: null,
      steps,
      seeds: 0,
      reason: "the aperture lies off its own grid",
      ms: Math.round((performance.now() - t0) * 100) / 100,
    };
  }

  const speed =
    halfAngle !== null && graze < 1 ? coneSpeed(grid, { a, b, normal, halfAngle, graze }) : null;

  const { dist, visited, pushes } = march({ grid, links, seeds, speed, maxDistance: reach });

  return {
    grid,
    links,
    speed,
    dist,
    steps,
    reach,
    feetToPixels,
    seeds: seeds.length,
    edges,
    wallLinks: cut,
    boundaryLinks: boundary,
    visited,
    pushes,
    ms: Math.round((performance.now() - t0) * 100) / 100,
  };
}

/**
 * A whole room in one march, seeded from every one of its openings: one set of contours. Each seed
 * group's `offset` is its head start (see `spill.spillFor`).
 *
 * @param {object} options
 * @param {{a: object, b: object, normal: object, offset: number, depth?: number}[]} options.seedGroups
 * @param {{tier: number, from: number, until: number}[]} options.steps
 * @param {PIXI.Polygon[]} [options.region]
 * @param {number} [options.surfaceCap] - Highest raised surface the spill reaches (§3.4.4)
 */
export function fillRoom({ seedGroups, steps, region = null, surfaceCap = Infinity }) {
  const t0 = performance.now();
  if (!seedGroups?.length) return null;

  const feetToPixels = canvas?.dimensions?.distancePixels ?? 1;
  const reach = reachOf(steps) * feetToPixels;
  if (!(reach > 0)) return null;

  const cell = cellSize();
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const { a, b } of seedGroups) {
    minX = Math.min(minX, a.x, b.x);
    minY = Math.min(minY, a.y, b.y);
    maxX = Math.max(maxX, a.x, b.x);
    maxY = Math.max(maxY, a.y, b.y);
  }

  // An unreachable border, so every contour closes.
  const pad = reach + 2 * cell;
  const grid = makeGrid(
    { x: minX - pad, y: minY - pad, width: maxX - minX + 2 * pad, height: maxY - minY + 2 * pad },
    cell
  );

  const { links, edges, cut } = blockingLinks(grid, { surfaceCap });
  const boundary = region ? cutRegionBoundary(grid, links, region) : 0;

  const seeds = [];
  for (const group of seedGroups) {
    for (const seed of seedAperture(grid, group, region)) {
      seeds.push({ index: seed.index, value: seed.value + (group.offset || 0) });
    }
  }
  if (!seeds.length) {
    return { grid, links, dist: null, steps, seeds: 0, reason: "no aperture landed on the grid" };
  }

  const { dist, visited, pushes } = march({ grid, links, seeds, maxDistance: reach });

  return {
    grid,
    links,
    dist,
    steps,
    reach,
    feetToPixels,
    seeds: seeds.length,
    apertures: seedGroups.length,
    edges,
    wallLinks: cut,
    boundaryLinks: boundary,
    visited,
    pushes,
    ms: Math.round((performance.now() - t0) * 100) / 100,
  };
}

/** Tier at a scene point from a completed {@link fill}, or `null` outside its reach. */
export function tierAtPoint(result, point) {
  if (!result?.dist) return null;
  const index = indexAt(result.grid, point.x, point.y);
  if (index < 0) return null;
  const d = result.dist[index];
  if (!Number.isFinite(d)) return null;
  return tierAtDistance(result.steps, d / result.feetToPixels);
}

/** The tiers this file can produce, brightest first, for callers building width tables. */
export const SPILL_TIERS = Object.freeze([TIER.BRIGHT, TIER.NORMAL, TIER.DIM]);
