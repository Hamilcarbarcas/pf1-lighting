/**
 * One gradient, everywhere. DESIGN.md §6.4.3.
 *
 * Every brightness boundary ramps over the same distance, centered on the boundary: one number, in
 * grid squares, at a region edge, a darkness rim, a light's zone boundary, and a window's spill. A
 * two-rung boundary is not widened. A zone narrower than its transitions never reaches its nominal
 * level.
 *
 * All three producers call {@link levelAtDistance} with zones in scene pixels:
 *
 * | Producer | Distance is |
 * | --- | --- |
 * | `render/halo.mjs` | outward across a ground cell's boundary |
 * | `model/spill.mjs` + `render/gradient.mjs` | out from the lit wedge |
 * | `render/light-ramps.mjs` | from the light's origin |
 */

import { MODULE_ID } from "../constants.mjs";
import { number } from "../settings-cache.mjs";

export const SETTING_WIDTH = "transitionWidth";

/** The distance one tier step fades over, in scene pixels; stored in grid squares. */
export function width() {
  // The setting is cached (`light-ramps.cacheKey` reads it per cell); the grid size is live.
  return Math.max(0, number(SETTING_WIDTH, 0.75)) * (canvas?.grid?.size ?? 100);
}

/** Hermite. A linear ramp between two plateaus shows its own two corners. */
export const smooth = (t) => t * t * (3 - 2 * t);
const clamp01 = (t) => (t < 0 ? 0 : t > 1 ? 1 : t);
const mix = (a, b, t) => a + (b - a) * t;

/**
 * How wide the transition between two levels is, in scene pixels: {@link width}, whatever the gap.
 * The arguments are kept so a rule that varies with the gap lands here.
 */
export function spanFor(from, to) {
  void from;
  void to;
  return width();
}

/**
 * The level at a distance, across a run of contiguous zones (`{r0, r1, level}` ascending, scene
 * pixels; the ends may be infinite). Each internal boundary gets a centered {@link spanFor}-wide
 * transition, clamped to half of either neighbor. `trailing`: a light's rim has no geometry past
 * it, so its last transition finishes at the rim, handing back the ground level there.
 *
 * @param {number} d - Distance, scene pixels
 * @param {{r0: number, r1: number, level: number}[]} zones
 * @param {object} [options]
 * @param {boolean} [options.trailing] - Finish the last transition at the boundary, not across it
 * @returns {number}
 */
export function levelAtDistance(d, zones, { trailing = false } = {}) {
  const last = zones.length - 1;
  if (last < 0) return 0;
  if (last === 0) return zones[0].level;

  let i = 0;
  while (i < last && d > zones[i].r1) i++;
  const z = zones[i];

  const halfOf = (a, b) => {
    const span = spanFor(a.level, b.level) / 2;
    const roomA = Number.isFinite(a.r1 - a.r0) ? (a.r1 - a.r0) / 2 : Infinity;
    const roomB = Number.isFinite(b.r1 - b.r0) ? (b.r1 - b.r0) / 2 : Infinity;
    return Math.max(1e-6, Math.min(span, roomA, roomB));
  };

  if (i > 0) {
    const prev = zones[i - 1];
    const h = halfOf(prev, z);
    if (d < z.r0 + h) return mix(prev.level, z.level, smooth(clamp01((d - z.r0 + h) / (2 * h))));
  }

  if (i < last) {
    const next = zones[i + 1];
    const h = halfOf(z, next);
    const from = trailing && i === last - 1 ? z.r1 - 2 * h : z.r1 - h;
    if (d > from) return mix(z.level, next.level, smooth(clamp01((d - from) / (2 * h))));
  }

  return z.level;
}

/* -------------------------------------------- */

export function registerSettings() {
  game.settings.register(MODULE_ID, SETTING_WIDTH, {
    name: "Brightness transition width",
    hint:
      "How far one step of brightness fades into the next, in grid squares — the same distance " +
      "everywhere it happens: the edge of a lit room, the rim of a darkness, a light's zones, and " +
      "a window's spill. 0 makes every brightness boundary a hard edge.",
    scope: "world",
    // Edited in Configure visuals (§10.6).
    config: false,
    type: Number,
    range: { min: 0, max: 4, step: 0.05 },
    default: 0.75,
    onChange: () => refresh(),
  });
}

/** Everything behind {@link width}, separated: the product alone is ambiguous. */
export function status() {
  let stored = null;
  let registered = false;
  try {
    stored = game.settings.get(MODULE_ID, SETTING_WIDTH);
    registered = true;
  } catch {
    /* not registered yet */
  }
  const grid = canvas?.grid?.size ?? null;
  return {
    registered,
    // Stored, in grid squares; `null` when unregistered (`width()` on its fallback).
    squares: stored,
    default: 0.75,
    grid,
    scenePixels: Math.round(width()),
    // On screen at the current zoom.
    screenPixels: Math.round(width() * (canvas?.stage?.scale?.x ?? 1)),
  };
}

/**
 * How to push a changed width onto what is already drawn. Injected, as `soften.setGroundRefresh`
 * is, so producers do not import each other.
 */
export function setRefresh(fn) {
  refresh = typeof fn === "function" ? fn : () => {};
}

let refresh = () => {};
