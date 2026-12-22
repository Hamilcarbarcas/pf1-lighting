/**
 * Where the brightness field's blur must stop. DESIGN.md §6.4.7, §6.4.7b.
 *
 * A convolution does not know what a wall is, so §6.4.4's blur makes a room glow through its own
 * walls. `canvas.edges` already holds every light-blocking segment, drawn into one screen-sized
 * texture in a single `Graphics` pass, rebuilt only when the edges change. The texture is a
 * barrier: `render/texture-blur.mjs`'s taps stop at the first line they reach (§6.4.7b).
 *
 * A wall-height wall is drawn only while some light's own sweep keeps it (§6.4.7a).
 */

import { MODULE_ID, isSynthetic, passesLight } from "../constants.mjs";
import { edgeBounds, sceneHeightsOn } from "../heights.mjs";

/**
 * Line width the barrier is redrawn at, as a multiple of what the blur asked for (a tap must not step
 * over it). Redrawn when zoom takes it under the requirement or past {@link SLACK_MAX}.
 */
const SLACK_DRAW = 1.5;
const SLACK_MAX = 3;

/** The requirement before the blur has first run, in screen pixels. */
const DEFAULT_BARRIER = 4;

let container = null;
let graphics = null;
let dirty = true;
/** Drawn line width, in world units. */
let lineWidth = null;
/** What the blur last asked for, in screen pixels. */
let required = DEFAULT_BARRIER;
let segments = 0;

/** Ids of light-blocking edges with a finite wall-height range, from the last edge pass. */
let bounded = new Set();
/** Signature of the bounded edges some light currently keeps. */
let keptSignature = "";
let kept = new Set();

/**
 * The mask container, built on first use: a `CachedContainer` in `canvas.masks`, like
 * `DarknessLevelContainer`, so world coordinates rasterize at screen UVs. `RED`, `LINEAR` against
 * a 0.5 threshold.
 */
function ensure() {
  if (container && !container.destroyed) return container;
  if (!canvas?.masks) return null;

  const Base = foundry.canvas.containers.CachedContainer;

  container = new (class WallMaskContainer extends Base {
    static textureConfiguration = {
      scaleMode: PIXI.SCALE_MODES.LINEAR,
      format: PIXI.FORMATS.RED,
      multisample: PIXI.MSAA_QUALITY.NONE,
      mipmap: PIXI.MIPMAP_MODES.OFF,
    };
  })();

  container.autoRender = true;
  container.renderDirty = true;
  graphics = new PIXI.Graphics();
  container.addChild(graphics);
  canvas.masks.addChild(container);
  dirty = true;
  return container;
}

/**
 * Which edges block light, and therefore must not be blurred across: {@link passesLight}, shared
 * with `spill.isAperture` so a band is not masked at its own window. Scene-bound edges pass light
 * (`geometry/edges/edges.mjs:148`).
 */
function* blocking() {
  const edges = canvas?.edges;
  if (!edges) return;
  for (const edge of edges.values()) {
    if (passesLight(edge)) continue;
    if (!edge.a || !edge.b) continue;
    if (bounded.has(edge.id) && !kept.has(edge.id)) continue;
    yield edge;
  }
}

/**
 * The light-blocking edges that could touch a rectangle, for a mesh that has to stay sharp along them
 * as the blur does (`render/cut-feather.mjs`).
 *
 * @param {PIXI.Rectangle} rect
 * @returns {{a: {x: number, y: number}, b: {x: number, y: number}}[]}
 */
export function wallsNear(rect) {
  const out = [];
  for (const { a, b } of blocking()) {
    if ((Math.max(a.x, b.x) < rect.x - 1) || (Math.min(a.x, b.x) > rect.x + rect.width + 1)) continue;
    if ((Math.max(a.y, b.y) < rect.y - 1) || (Math.min(a.y, b.y) > rect.y + rect.height + 1)) continue;
    out.push({ a, b });
  }
  return out;
}

/**
 * Does this edge have a finite height range, so some sources pass over or under it? Unbounded walls
 * are always masked. Nothing is bounded without a height provider (pf1-cover-and-sight).
 */
function heightBounded(edge) {
  if (!sceneHeightsOn(canvas.scene)) return false;
  if (edge.type !== "wall" || !edge.object) return false;
  const { top, bottom } = edgeBounds(edge);
  return Number.isFinite(top) || Number.isFinite(bottom);
}

/**
 * The bounded edges at least one light or darkness actually stops at, from each sweep's own `edges`
 * set (`clockwise-sweep.mjs:213`). Synthetic clones are skipped.
 */
function keptBounded() {
  const ids = new Set();
  if (!bounded.size) return ids;
  for (const group of [canvas.effects?.lightSources, canvas.effects?.darknessSources]) {
    for (const source of group ?? []) {
      if (!source.active || isSynthetic(source)) continue;
      const edges = source.shape?.edges;
      if (!edges) continue;
      for (const edge of edges) if (bounded.has(edge.id)) ids.add(edge.id);
    }
  }
  return ids;
}

/** Re-read which bounded walls are kept; marks the mask dirty only when the answer moved. */
function refreshKept() {
  const next = keptBounded();
  const signature = [...next].sort().join(",");
  if (signature === keptSignature) return false;
  kept = next;
  keptSignature = signature;
  dirty = true;
  return true;
}

/** Collect the bounded edge ids. Runs on an edge pass only. */
function collectBounded() {
  bounded = new Set();
  for (const edge of canvas?.edges?.values() ?? []) {
    if (passesLight(edge)) continue;
    if (heightBounded(edge)) bounded.add(edge.id);
  }
}

/** World units per screen pixel at the current zoom. */
function worldPerPixel() {
  return 1 / (canvas?.stage?.scale?.x || 1);
}

/** Is the drawn line still at least as thick as required, and not absurdly thicker? */
function widthHolds() {
  if (lineWidth == null) return false;
  const onScreen = lineWidth / worldPerPixel();
  return onScreen >= required && onScreen <= required * SLACK_MAX;
}

/**
 * Tell the mask how thick, in screen pixels, a barrier must be for the blur not to step over it.
 * Called by the blur on every application.
 *
 * @param {number} pixels
 */
export function requireWidth(pixels) {
  if (!(pixels > 0)) return;
  required = pixels;
  if (!widthHolds()) sync();
}

/**
 * Redraw the lines if anything they depend on has moved: the edge set, which bounded walls some
 * light keeps, or the width the blur needs at this zoom.
 *
 * @remarks
 * Round caps and joins so a corner between two walls leaves no gap for a tap to pass through.
 */
export function sync({ force = false } = {}) {
  const target = ensure();
  if (!target) return null;

  if (dirty || force) collectBounded();
  refreshKept();
  if (!force && !dirty && widthHolds()) return { segments, lineWidth };

  dirty = false;
  lineWidth = required * SLACK_DRAW * worldPerPixel();

  graphics.clear();
  graphics.lineStyle({
    width: lineWidth,
    color: 0xff0000,
    alpha: 1,
    cap: PIXI.LINE_CAP.ROUND,
    join: PIXI.LINE_JOIN.ROUND,
  });
  segments = 0;
  for (const edge of blocking()) {
    graphics.moveTo(edge.a.x, edge.a.y);
    graphics.lineTo(edge.b.x, edge.b.y);
    segments++;
  }

  target.renderDirty = true;
  return { segments, lineWidth };
}

/** The texture a filter samples, or `null` before the first sync. */
export function texture() {
  return container && !container.destroyed ? container.renderTexture : null;
}

/** Mark the segments stale: the edges moved. */
export function invalidate() {
  dirty = true;
}

export function registerHooks() {
  // `initializeEdges`: a whole-collection rebuild no wall hook reports (`documents/scene.mjs:960-966`).
  Hooks.on("canvasReady", () => {
    container = null;
    graphics = null;
    invalidate();
    sync({ force: true });
  });
  for (const hook of ["createWall", "updateWall", "deleteWall", "initializeEdges"]) {
    Hooks.on(hook, () => {
      invalidate();
      sync();
    });
  }
  // Kept bounded walls depend on the lights, which move without the edges.
  Hooks.on("lightingRefresh", () => {
    if (!container || container.destroyed || !bounded.size) return;
    if (refreshKept()) sync();
  });
}

/** Scene teardown. The container goes with `canvas.masks`; this only drops the local references. */
export function dispose() {
  container = null;
  graphics = null;
  dirty = true;
  lineWidth = null;
  required = DEFAULT_BARRIER;
  bounded = new Set();
  kept = new Set();
  keptSignature = "";
}

/**
 * Debug readout. `segments: 0` with walls means every edge passes light. Only `heightKept` of the
 * `heightBounded` walls are drawn.
 */
export function status() {
  const report = {
    segments,
    edges: canvas?.edges?.size ?? null,
    heightBounded: bounded.size,
    heightKept: kept.size,
    // On-screen line width; below `required`, taps can step over a wall.
    drawn: lineWidth == null ? null : +(lineWidth / worldPerPixel()).toFixed(2),
    required: +required.toFixed(2),
    attached: !!container && !container.destroyed,
    dirty,
  };
  console.error(`${MODULE_ID} | wall mask`, report);
  return report;
}
