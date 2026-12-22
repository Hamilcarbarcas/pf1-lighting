/**
 * Pooled synthetic sources. DESIGN.md §9.5: source construction dominates the renderer's cost, so
 * sources are allocated once and re-initialized, never churned.
 *
 * Two pools: a Supernatural Dark fill is a darkness source, everything else a light source.
 */

import { MODULE_ID, SYNTHETIC_MARK } from "../constants.mjs";
import { DARK_FADE, HARD_EDGES, HIDDEN, RENDER_HOLES } from "../constants.mjs";
import { setColorTiers, setLevel } from "./clip.mjs";

/** Built lazily, to extend whatever `limits` and this module's own mixins installed. */
const classes = { light: null, darkness: null };

function syntheticClass(kind) {
  if (classes[kind]) return classes[kind];

  const Base = kind === "darkness" ? CONFIG.Canvas.darknessSourceClass : CONFIG.Canvas.lightSourceClass;

  classes[kind] = class extends Base {
    [SYNTHETIC_MARK] = true;

    /** Polygon supplied by the renderer, used instead of sweeping. */
    directPolygon = null;

    /** Off by default (§9.5): offsetting is the dominant remaining cost, and §6.2 wants fills sharp. */
    softEdges = false;

    /** @override */
    _initializeSoftEdges() {
      super._initializeSoftEdges();
      if (!this.softEdges) this._flags.renderSoftEdges = false;
    }

    /** @override */
    _createShapes() {
      if (!this.directPolygon) return super._createShapes();

      // The supplied polygon is derived from swept shapes, so occlusion is baked in; no sweep.
      this._deleteEdges?.();
      const config = this._getPolygonConfiguration();
      const PolygonClass = CONFIG.Canvas.polygonBackends[this.constructor.sourceType];

      const poly = new PolygonClass();
      poly.initialize(this.origin, config);
      poly.points = Array.from(this.directPolygon.points ?? this.directPolygon);
      poly.bounds = poly.getBounds();
      this.shape = poly;
    }
  };

  Object.defineProperty(classes[kind], "name", {
    value: kind === "darkness" ? "PF1LightingFillDarkness" : "PF1LightingFillLight",
  });
  return classes[kind];
}

/**
 * How a light looks, as opposed to where it reaches: the light-config fields a fill copies from the
 * light it stands in for, so a clone matches the piece the real source kept.
 */
const LOOK_KEYS = Object.freeze(["alpha", "coloration", "contrast", "luminosity", "saturation", "shadows", "priority"]);

/* -------------------------------------------- */

const pools = { light: [], darkness: [] };
const inUse = { light: 0, darkness: 0 };

/**
 * Take the next source from a pool, growing it if needed.
 *
 * @param {"light"|"darkness"} kind
 * @returns {object}
 */
function take(kind) {
  const pool = pools[kind];
  const index = inUse[kind]++;

  if (index < pool.length) return pool[index];

  const Cls = syntheticClass(kind);
  const source = new Cls({ sourceId: `${MODULE_ID}.fill.${kind}.${index}` });
  pool.push(source);
  return source;
}

/** Begin a rebuild. Everything handed out since the last call is free again. */
export function begin() {
  inUse.light = 0;
  inUse.darkness = 0;
}

/**
 * Configure one synthetic fill.
 *
 * @param {object} options
 * @param {"light"|"darkness"} options.kind
 * @param {PIXI.Polygon} options.polygon - Cell geometry; used instead of a wall sweep
 * @param {number} options.x - Origin, scene pixels
 * @param {number} options.y
 * @param {number} [options.elevation]
 * @param {object} [options.emission] - `{tier, inner, outer, steps, cap}` for a `reduced` cell
 *   that keeps its two zones (§3.2.1). Omit for a flat fill.
 * @param {number} [options.level] - Foundry lighting level for a flat fill (§6.2.3)
 * @param {number} [options.bandLevel] - Foundry lighting level for the outer band, when it differs
 *   from `level`. `dimLevelCorrection` and `brightLevelCorrection` are separate uniforms, so a
 *   light's two zones can carry two different tiers natively.
 * @param {{inner: number, band: number, base: number}} [options.colorTiers] - The zones the light's
 *   color follows (`clip.setColorTiers`). Default `tiers`.
 * @param {{inner: number, band: number, base: number}} [options.tiers] - The same two zones as
 *   tiers, plus the ground tier beneath them (§6.2.9). Alongside the levels, which Foundry's relative
 *   path uses with the takeover off.
 * @param {number} [options.color]
 * @param {number} [options.attenuation] - Override the falloff. The emitter's own value when this
 *   fill stands in for a real light, so the clone's edge lines up with the original's.
 * @param {boolean} [options.softEdges] - Feather the clip boundary (off by default, §9.5), for a
 *   fill that blends into a neighboring light.
 * @param {boolean} [options.hardEdges] - Force hard edges, for one piece of a split cell whose
 *   halves must abut exactly. Defaults to the inverse of `softEdges`.
 * @param {object} [options.animation] - The emitter's animation config, for a split cell's clones.
 * @param {number} [options.seed] - Keeps a clone in phase with the piece it was split from
 * @param {PIXI.Polygon[]} [options.holes] - Rings inside `polygon` not to draw (§6.2.1). Needs hard
 *   edges; the caller passes `hardEdges: true` with them.
 * @param {PIXI.Polygon[]|null} [options.fade] - For a darkness, the other drawn pieces: fades its edge
 *   except against them. See `clip.setFade`.
 * @param {object} [options.look] - The `data` of the light this fill stands in for; its
 *   {@link LOOK_KEYS} are copied. Omitted gives the class defaults.
 * @param {boolean} [options.hidden] - Withhold the mesh: the only thing that stops a darkness clone
 *   drawing (§6.2.3).
 * @returns {object} The configured source
 */
export function fill({
  kind,
  polygon,
  x,
  y,
  elevation = 0,
  emission,
  level,
  bandLevel,
  tiers,
  colorTiers = tiers,
  color,
  attenuation,
  softEdges = false,
  hardEdges = !softEdges,
  animation,
  seed,
  look,
  holes,
  fade = null,
  hidden = false,
}) {
  const source = take(kind);
  source.directPolygon = polygon;
  // Every per-source property is assigned on every fill: a pooled slot keeps the last tenant's.
  source[RENDER_HOLES] = holes?.length ? holes : null;
  source[DARK_FADE] = fade;

  source[HIDDEN] = hidden;

  // Edge flags before `initialize`, which reads them (`rendered-effect-source.mjs:243`).
  source.softEdges = softEdges;
  source[HARD_EDGES] = hardEdges;

  const bounds = polygon.getBounds?.() ?? null;
  // A flat fill: a radius covering the cell, `attenuation: 0` keeps it uniform.
  const span = bounds
    ? Math.hypot(Math.max(Math.abs(bounds.x - x), Math.abs(bounds.right - x)),
                 Math.max(Math.abs(bounds.y - y), Math.abs(bounds.bottom - y))) + 1
    : canvas.dimensions.maxR;

  // A flat fill is bright to the clip boundary; a `reduced` cell keeps the emitter's radii (§3.2.1).
  const useDim = emission ? (emission.outer ?? 0) : span;
  const useBright = emission ? (emission.inner ?? 0) : span;

  const data = {
    x,
    y,
    elevation,
    // The viewed level: core defaults it only when unset (`base-effect-source.mjs:251`).
    level: canvas.level?.id ?? null,
    radius: Math.max(useDim, useBright, emission ? 0 : span),
    dim: useDim,
    bright: useBright,
    attenuation: attenuation ?? (emission ? 0.5 : 0),
    // Every key unconditionally: `initialize` writes only the keys given, and an explicit `null`
    // resolves to the class default. An omitted key keeps the previous tenant's value.
    color: color ?? null,
    animation: animation ?? { type: null, speed: 5, intensity: 5, reverse: false },
    seed: seed ?? null,
  };
  // The same for the look.
  for (const key of LOOK_KEYS) data[key] = look?.[key] ?? null;

  // Pin the rendered tier (§6.2.3) before `initialize`, for the first uniform update.
  setLevel(source, level, bandLevel, tiers);
  // Every fill, like the flags above.
  setColorTiers(source, colorTiers);

  source.initialize(data);
  source.add();
  return source;
}

/** End a rebuild: park, not destroy, every source the rebuild didn't claim. */
export function finish() {
  for (const kind of ["light", "darkness"]) {
    const pool = pools[kind];
    // `remove()` detaches, which is what makes `active` false (`base-effect-source.mjs:162`).
    for (let i = inUse[kind]; i < pool.length; i++) pool[i].remove();
  }
}

/** Destroy every pooled source. Scene teardown only. */
export function dispose() {
  for (const kind of ["light", "darkness"]) {
    for (const source of pools[kind]) source.destroy();
    pools[kind] = [];
    inUse[kind] = 0;
  }
  classes.light = null;
  classes.darkness = null;
}

/** Debug readout. */
export function stats() {
  return {
    light: { pooled: pools.light.length, inUse: inUse.light },
    darkness: { pooled: pools.darkness.length, inUse: inUse.darkness },
  };
}
