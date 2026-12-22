/**
 * The geodesic spill probe. DESIGN.md §3.4.1.
 *
 * Draws `model/geodesic.mjs`'s distance field on the canvas, one rectangle per cell, with severed
 * links in red ({@link paintLinks}). A continuous red hatch along a wall is the wall sealed; a break
 * in it is a gap light passes through.
 *
 * Hooked to nothing: draws when called, clears when told, so it holds still for comparison.
 */

import { MODULE_ID } from "../constants.mjs";
import { TIER, TIER_NAME } from "../model/tiers.mjs";
import * as geodesic from "../model/geodesic.mjs";
import { SETTING_RADIUS, apertureInfo, isAperture } from "../model/spill.mjs";
import { ambientTier as sceneAmbientTier } from "../model/registry.mjs";

/**
 * Color per tier, warm to cool. Distinct from `cell-overlay`'s per-kind palette; red is reserved
 * for blocked links.
 */
const TIER_COLOUR = {
  [TIER.BRIGHT]: 0xffd94a,
  [TIER.NORMAL]: 0x9ee06a,
  [TIER.DIM]: 0x5aa9ff,
  [TIER.DARK]: 0x6a5acd,
};

const BLOCKED_COLOUR = 0xff3355;

/**
 * Speed at 90° off the window's normal. 1 means no cone: the shipped falloff is pure geodesic
 * distance. `coneSpeed` is kept as the only way to express direction; at 1 it is never called.
 * Compare with `game.pf1Lighting.geodesic.draw({ graze: 0.45 })`.
 */
const DEFAULT_GRAZE = 1;

let layer = null;

function ensure() {
  if (layer && !layer.destroyed) return layer;
  layer = new PIXI.Container();
  layer.eventMode = "none";
  canvas.interface.addChild(layer);
  return layer;
}

export function clear() {
  if (layer && !layer.destroyed) layer.destroy({ children: true });
  layer = null;
  return { cleared: true };
}

const read = (key, fallback) => {
  try {
    const value = game.settings.get(MODULE_ID, key);
    return value ?? fallback;
  } catch {
    return fallback;
  }
};

/** Band widths per tier, in feet (§3.4.1), with optional overrides by tier number or name. */
function widthTable(overrides = null) {
  const table = {};
  for (const tier of geodesic.SPILL_TIERS) table[tier] = Number(read(SETTING_RADIUS[tier], 0)) || 0;
  if (overrides) {
    for (const [key, value] of Object.entries(overrides)) {
      const tier = Number.isFinite(Number(key)) ? Number(key) : TIER[String(key).toUpperCase()];
      if (tier !== undefined) table[tier] = Number(value) || 0;
    }
  }
  return table;
}

/**
 * Draw the geodesic field for every window on the scene.
 *
 * @param {object} [options]
 * @param {number} [options.graze=1] - Speed at 90° off the normal. `1` is no cone (shipped);
 *   below 1 tapers the reach toward the wall face.
 * @param {number} [options.angle=105] - Cone angle in degrees. Used only when `graze < 1`.
 * @param {Record<string|number, number>} [options.widths] - Per-tier band widths in feet, e.g.
 *   `{bright: 40, normal: 20, dim: 10}`. Defaults to the three stored radii.
 * @param {"tier"|"distance"} [options.mode="tier"] - `tier` paints the ladder flat; `distance`
 *   paints the raw field as a continuous ramp, which is what the contour step cuts.
 * @param {boolean} [options.walls=true] - Paint the rasterized obstacles red.
 * @param {number} [options.alpha=0.5]
 */
export function draw({
  graze = DEFAULT_GRAZE,
  angle = null,
  widths = null,
  mode = "tier",
  walls = true,
  alpha = 0.5,
} = {}) {
  if (!canvas?.ready) return { drawn: false, reason: "canvas not ready" };

  clear();
  const root = ensure();

  const sceneTier = sceneAmbientTier();
  const table = widthTable(widths);
  const halfAngle = ((Number(angle ?? 105) / 2) * Math.PI) / 180;

  const report = {
    cell: geodesic.cellSize(),
    graze,
    angleDeg: Math.round(((halfAngle * 2) / Math.PI) * 180),
    widths: Object.fromEntries(
      geodesic.SPILL_TIERS.map((tier) => [TIER_NAME[tier], table[tier]])
    ),
    candidates: 0,
    windows: 0,
    apertures: [],
    ms: 0,
  };

  const t0 = performance.now();

  for (const edge of canvas.edges.values()) {
    if (!isAperture(edge)) continue;
    report.candidates++;

    const info = apertureInfo(edge, sceneTier);
    if (!info) continue;

    const steps = geodesic.ladder(info.spillTier, info.floor, table);
    if (!steps.length) continue;

    const result = geodesic.fill({
      a: edge.a,
      b: edge.b,
      normal: info.normal,
      steps,
      region: info.regionPolygons,
      halfAngle,
      graze,
      surfaceCap: info.surfaceCap,
    });
    if (!result) continue;

    const row = {
      edge: edge.id,
      spill: TIER_NAME[info.spillTier],
      room: TIER_NAME[info.interiorTier],
      floor: TIER_NAME[info.floor],
      reachFt: geodesic.reachOf(steps),
      seeds: result.seeds,
      visited: result.visited ?? 0,
      cells: result.grid.size,
      ms: result.ms,
    };

    if (!result.dist) {
      // Opening narrower than the wall raster's own erosion. Shown, not reported as zero.
      row.reason = result.reason;
      report.apertures.push(row);
      if (walls) paintLinks(root, result, alpha);
      continue;
    }

    report.windows++;
    row.byTier = paintField(root, result, { mode, alpha });
    row.cutLinks = { walls: result.wallLinks, region: result.boundaryLinks };
    if (walls) paintLinks(root, result, Math.min(1, alpha * 1.4));
    report.apertures.push(row);
  }

  report.ms = Math.round((performance.now() - t0) * 100) / 100;
  console.error(`${MODULE_ID} | geodesic probe`, report);
  return report;
}

/**
 * One `Graphics` per tier, rectangles batched inside it. Every `beginFill` starts a new batch, so
 * per-cell fills would cost one draw call per cell.
 */
function paintField(root, result, { mode, alpha }) {
  const { grid, dist, steps, feetToPixels } = result;
  const { cell } = grid;
  const byTier = {};

  if (mode === "distance") {
    // Raw field as a continuous ramp: a contour about to come out ragged shows here as noise.
    const g = new PIXI.Graphics();
    const reach = result.reach || 1;
    for (let i = 0; i < grid.size; i++) {
      const d = dist[i];
      if (!Number.isFinite(d)) continue;
      const t = Math.min(1, d / reach);
      const v = Math.round((1 - t) * 255);
      const p = geodesic.centerOf(grid, i);
      g.beginFill((v << 16) | (v << 8) | v, alpha);
      g.drawRect(p.x - cell / 2, p.y - cell / 2, cell, cell);
      g.endFill();
    }
    root.addChild(g);
    return { distance: true };
  }

  for (const step of steps) {
    const g = new PIXI.Graphics();
    g.beginFill(TIER_COLOUR[step.tier] ?? 0xffffff, alpha);
    let count = 0;
    for (let i = 0; i < grid.size; i++) {
      const d = dist[i];
      if (!Number.isFinite(d)) continue;
      const feet = d / feetToPixels;
      if (feet < step.from || feet >= step.until) continue;
      const p = geodesic.centerOf(grid, i);
      g.drawRect(p.x - cell / 2, p.y - cell / 2, cell, cell);
      count++;
    }
    g.endFill();
    if (count) root.addChild(g);
    else g.destroy();
    byTier[TIER_NAME[step.tier]] = count;
  }
  return byTier;
}

/**
 * The severed links: the marcher's input, not its output (§6.4.2). Drawn as strokes from cell
 * center to cell center, since a cut link costs no ground.
 */
function paintLinks(root, result, alpha) {
  const { grid, links } = result;
  const { cols, rows, cell } = grid;
  const g = new PIXI.Graphics();
  g.lineStyle({ width: Math.max(1, cell * 0.18), color: BLOCKED_COLOUR, alpha });
  let count = 0;

  for (let iy = 0; iy < rows; iy++) {
    for (let ix = 0; ix < cols; ix++) {
      const i = iy * cols + ix;
      const p = geodesic.centerOf(grid, i);
      if (ix < cols - 1 && links.h[i]) {
        g.moveTo(p.x, p.y);
        g.lineTo(p.x + cell, p.y);
        count++;
      }
      if (iy < rows - 1 && links.v[i]) {
        g.moveTo(p.x, p.y);
        g.lineTo(p.x, p.y + cell);
        count++;
      }
    }
  }

  if (count) root.addChild(g);
  else g.destroy();
  return count;
}

/** Draw the no-cone control (`graze: 1`) and return the cone draw to try next. */
export function compare(options = {}) {
  console.error(`${MODULE_ID} | geodesic — no cone (graze: 1), which is the shipped behaviour`);
  const plain = draw({ ...options, graze: 1 });
  return { plain, next: `game.pf1Lighting.geodesic.draw({ graze: 0.45 })` };
}
