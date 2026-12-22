/**
 * Field-cell debug overlay (§8.2 step 3). Draws `field()` cells and the painter's tier regions on
 * the canvas. Development aid, not a play feature.
 */

import { MODULE_ID } from "../constants.mjs";
import { t } from "../i18n.mjs";
import {
  CLIPPER_SCALE,
  difference,
  fromClipperPaths,
  groupRings,
  intersection,
  toClipperPath,
  union,
} from "../geometry.mjs";
import * as field from "../model/field.mjs";
import * as spill from "../model/spill.mjs";
import * as lightRamps from "../render/light-ramps.mjs";
import * as tierPaint from "../render/paint.mjs";
import { status as transitionStatus } from "../render/transition.mjs";

export const SETTING_OVERLAY = "cellOverlay";

/** Fill and line color per cell kind. */
const STYLE = {
  // Faint: an ambient cell covers most of the scene.
  ambient: { fill: 0x88dd99, line: 0x449966, alpha: 0.06 },
  clip: { fill: 0x66ccff, line: 0x2288cc, alpha: 0.12 },
  reduced: { fill: 0xffaa33, line: 0xcc7700, alpha: 0.18 },
  dark: { fill: 0x9d6bd8, line: 0x6a3ba8, alpha: 0.25 },
  // Overlapping relative bands (§3.2.1). Drawn last and strongest.
  stack: { fill: 0xffe066, line: 0xd4a017, alpha: 0.3 },
};

let graphics = null;

/** The field object last painted; an unchanged field skips the redraw. */
let lastDrawn = null;

const active = () => {
  try {
    return game.settings.get(MODULE_ID, SETTING_OVERLAY) === true;
  } catch {
    return false;
  }
};

/**
 * Draw the current field, ground kinds first, then the light on them.
 *
 * `dark` draws under `clip`: a dark cell is the whole region and overlaps the lights inside it
 * (§4.1.1a).
 */
export function draw({ force = false, log = false } = {}) {
  if (!canvas?.ready) return { drawn: false, reason: "canvas not ready" };

  if (!active()) {
    clear();
    // A reason rather than undefined, so a console call does not look broken.
    return { drawn: false, reason: `${SETTING_OVERLAY} is off — use game.pf1Lighting.overlay.draw()` };
  }

  // `field.get()` returns the same object while nothing changed, so token-refresh redraws are cheap.
  const current = field.get();
  if (!force && graphics && current === lastDrawn) return { drawn: false, reason: "unchanged" };
  lastDrawn = current;

  if (!graphics) {
    graphics = new PIXI.Graphics();
    graphics.eventMode = "none";
    // Above the lighting layer, so cells stay legible.
    canvas.interface.addChild(graphics);
  }

  graphics.clear();

  const { cells, stats } = current;
  const order = ["ambient", "dark", "clip", "reduced", "stack"];

  for (const kind of order) {
    const style = STYLE[kind];
    for (const cell of cells) {
      if (cell.kind !== kind) continue;
      const points = cell.polygon?.points;
      if (!points?.length) continue;
      graphics.lineStyle(2, style.line, 0.9);
      graphics.beginFill(style.fill, style.alpha);
      graphics.drawPolygon(points);
      // Holes are punched, not filled: ambient does not apply inside them.
      for (const hole of cell.holes ?? []) {
        if (!hole.points?.length) continue;
        graphics.beginHole();
        graphics.drawPolygon(hole.points);
        graphics.endHole();
      }
      graphics.endFill();
    }
  }

  // Only on request; automatic redraws run on every token refresh.
  if (log) {
    console.error(
      `PF1 Lighting | cell overlay — ${stats.cells} cells ` +
        `(${Object.entries(stats.byKind).map(([k, n]) => `${n} ${k}`).join(", ")}), ` +
        `${stats.annuli} annuli, ${stats.ops} ops, ${stats.ms} ms, ambient ${stats.ambientB ?? "—"}`
    );
  }

  return { drawn: true, ...stats };
}

/**
 * Console entry point for the cell overlay, same signature as {@link levels}: `show()` toggles,
 * `show(true)` turns it on, `show(false)` turns it off.
 *
 * Enabling lives here rather than in {@link draw}, which also runs from the token-refresh hook.
 *
 * @param {boolean} [on] - Omit to toggle
 */
export function show(on) {
  const wanted = on === undefined ? !active() : !!on;
  try {
    if (wanted !== active()) game.settings.set(MODULE_ID, SETTING_OVERLAY, wanted);
  } catch {
    /* Setting unavailable; `draw` reports it. */
  }
  if (!wanted) {
    clear();
    return { drawn: false, reason: "turned off" };
  }
  return draw({ force: true, log: true });
}

/* -------------------------------------------- */
/*  The brightness map                          */
/* -------------------------------------------- */

/** @type {PIXI.Container|null} */
let levelLayer = null;
let levelsOn = false;

/** One color per tier, brightest to darkest. Hue, not greyscale, so it reads over the lighting. */
const TIER_STYLE = {
  4: { fill: 0xfff1a8, name: "Bright" },
  3: { fill: 0x9adcff, name: "Normal" },
  2: { fill: 0x7f7fe0, name: "Dim" },
  1: { fill: 0xc0508a, name: "Dark" },
  0: { fill: 0x6a1040, name: "Supernatural Dark" },
};

/**
 * Draw the tier regions the painter was given (`render/paint.mjs`), after umbra and unseen clamps.
 * Every line drawn is a real model boundary; a transition on screen with no line here came from
 * the renderer.
 *
 * @param {boolean} [on] - Omit to toggle
 * @returns {object|null} What was drawn, by tier
 */
export function levels(on) {
  if (!canvas?.ready) return null;

  const wanted = on === undefined ? !levelsOn : !!on;
  levelsOn = wanted;
  if (!wanted) {
    levelLayer?.destroy({ children: true });
    levelLayer = null;
    return null;
  }
  return drawLevels({ log: true });
}

/** Redraw if showing. Wired to `paint.PAINTED_HOOK`. */
export function refreshLevels() {
  if (levelsOn) drawLevels({ log: false });
}

/**
 * Resolve every claim on the ground into one region per tier, with no overlaps.
 *
 * Brightest wins, as in the texture (§7.0 step 6): tiers are taken brightest first, each less
 * everything already claimed. Computed independently of the renderer's meshes, so a disagreement
 * between the two points to a fault in one of them.
 */
function resolvedPartition(cells, ramps) {
  const claims = new Map();
  const claim = (tier, paths) => {
    if (tier === undefined || !paths?.length) return;
    if (!claims.has(tier)) claims.set(tier, []);
    claims.get(tier).push(...paths);
  };

  const pathsOf = (polygon) => {
    const path = toClipperPath(polygon, CLIPPER_SCALE);
    return path.length >= 3 ? [path] : [];
  };

  for (const cell of cells) {
    if (!(cell?.polygon?.points?.length >= 6)) continue;
    const paths = pathsOf(cell.polygon);
    for (const hole of cell.holes ?? []) paths.push(...pathsOf(hole));
    claim(cell.tier, paths);
  }

  for (const ramp of ramps) {
    if (ramp.kind !== "light" || !ramp.debug) continue;
    const d = ramp.debug;
    const region = pathsOf(d.region);
    if (!region.length) continue;

    // Band covers the region; inner zone is a circle cut to it. The resolution below sorts them out.
    claim(d.bandTier, region);
    if (d.inner > 0) {
      const circle = new PIXI.Circle(d.x, d.y, d.inner).toPolygon({ density: 60 });
      const inner = intersection(pathsOf(circle), region);
      claim(d.innerTier, inner);
    }
  }

  // Brightest first (TIER ascends with brightness), each less everything already taken.
  const out = [];
  let taken = [];
  for (const tier of [...claims.keys()].sort((a, b) => b - a)) {
    let paths = union(claims.get(tier));
    if (taken.length) paths = difference(paths, taken);
    if (!paths.length) continue;
    out.push({ tier, paths });
    taken = taken.length ? union([...taken, ...paths]) : paths;
  }
  return out;
}

function drawLevels({ log = false } = {}) {
  const cells = tierPaint.lastCells();
  if (!cells) {
    if (log) ui.notifications?.warn(t("Notify.NothingPainted"));
    return null;
  }

  levelLayer?.destroy({ children: true });
  levelLayer = new PIXI.Container();
  levelLayer.eventMode = "none";
  canvas.interface.addChild(levelLayer);

  const graphics = new PIXI.Graphics();
  levelLayer.addChild(graphics);

  const ramps = tierPaint.lastRamps();
  const regions = resolvedPartition(cells, ramps);
  const counts = {};

  for (const { tier, paths } of regions) {
    const style = TIER_STYLE[tier];
    if (!style) continue;

    for (const { outer, holes } of groupRings(fromClipperPaths(paths, CLIPPER_SCALE))) {
      if (!(outer?.points?.length >= 6)) continue;
      counts[style.name] = (counts[style.name] ?? 0) + 1;

      graphics.lineStyle(2, style.fill, 0.9);
      graphics.beginFill(style.fill, 0.3);
      graphics.drawPolygon(outer.points);
      for (const hole of holes ?? []) {
        if (!hole?.points?.length) continue;
        graphics.beginHole();
        graphics.drawPolygon(hole.points);
        graphics.endHole();
      }
      graphics.endFill();

      // Label at the first vertex: a centroid can fall outside a C-shaped region.
      const text = new PIXI.Text(style.name, {
        fontSize: 15,
        fill: style.fill,
        stroke: 0x000000,
        strokeThickness: 4,
      });
      text.position.set(outer.points[0] + 4, outer.points[1] + 4);
      levelLayer.addChild(text);
    }
  }

  // A dot per light, so each region's shape can be traced to its source.
  graphics.lineStyle(0);
  for (const ramp of ramps) {
    if (ramp.kind !== "light" || !ramp.debug) continue;
    graphics.beginFill(0xffffff, 0.9);
    graphics.drawCircle(ramp.debug.x, ramp.debug.y, 4);
    graphics.endFill();
  }

  const report = {
    // Distinct pieces of ground, not painted meshes (that is `render.texture().painted`).
    regions: regions.reduce((n, r) => n + r.paths.length, 0),
    byTier: counts,
    lights: ramps.filter((r) => r.kind === "light").length,
    halos: ramps.filter((r) => r.kind === "halo").length,
    clamps: ramps.filter((r) => r.kind === "clamp").length,
    lightsRejected: lightRamps.stats().rejected,
    spillBands: spill.spillAreas().length,
    // First check when gradients look absent: single-digit `screenPixels` is a hard edge.
    transition: transitionStatus(),
  };
  if (log) console.error(`${MODULE_ID} | brightness map`, report);
  return report;
}

/** Remove the overlay. */
export function clear() {
  lastDrawn = null;
  if (!graphics) return;
  graphics.destroy();
  graphics = null;
}

/** Toggle and redraw. */
export function toggle() {
  const next = !active();
  game.settings.set(MODULE_ID, SETTING_OVERLAY, next);
  return next;
}

export function registerSettings() {
  game.settings.register(MODULE_ID, SETTING_OVERLAY, {
    name: "Show field cell overlay (debug)",
    hint:
      "Draws the lighting model's computed cells over the canvas: violet for the ground a darkness " +
      "produced, blue for the light standing on it. Development aid, not a play feature.",
    scope: "client",
    // Hidden; driven from `game.pf1Lighting.overlay.toggle()`.
    config: false,
    type: Boolean,
    default: false,
    onChange: () => draw({ force: true, log: true }),
  });
}

export function registerHooks() {
  // The brightness map follows the painter: umbra and vision clamps move with every observer step.
  Hooks.on(tierPaint.PAINTED_HOOK, () => refreshLevels());

  // `initializeLightSources` does not fire for a light-bearing token moving
  // (`placeables/token.mjs:792-798`), so `refreshToken` is hooked too. Coalesced to one redraw per
  // frame; these fire well above frame rate.
  let scheduled = false;
  const schedule = () => {
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(() => {
      scheduled = false;
      draw();
    });
  };

  Hooks.on("initializeLightSources", schedule);
  Hooks.on("refreshToken", schedule);
  Hooks.on("refreshAmbientLight", schedule);
  // Scene ambience changes every cell's tier and fires none of the above.
  Hooks.on("initializeCanvasEnvironment", schedule);
  // A deleted token fires no `refreshToken`.
  Hooks.on("deleteToken", schedule);

  Hooks.on("canvasReady", () => {
    graphics = null;
    lastDrawn = null;
    if (active()) draw({ log: true });
  });

  Hooks.on("canvasTearDown", () => {
    graphics = null;
    lastDrawn = null;
  });
}
