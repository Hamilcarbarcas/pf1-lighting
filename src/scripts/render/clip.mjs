/**
 * Clipping real light sources to their assigned cell. DESIGN.md §6.1, §6.2.4.
 *
 * Clip, don't replace: a torch inside a partially-overlapping darkness stays the torch (same
 * flicker, color, and falloff) with a bite taken out of it.
 *
 * The clip must never touch `shape`, which has three consumers and only one of them draws:
 *
 * | Consumer | Reads | Effect of clipping it |
 * | --- | --- | --- |
 * | `testPoint` | `base-effect-source.mjs:343-345` | the model forgets where its own lights reach |
 * | visibility mask | `groups/visibility.mjs:562` | holes in what tokens can see: black discs blocking darkvision |
 * | `_updateGeometry` | `point-effect-source.mjs:173-189` | the wanted one |
 *
 * So the clipped polygon lives in `RENDER_SHAPE` and is swapped in only around `_updateGeometry`.
 * `applyConstraint` clones and preserves `config` and `bounds` (`source-polygon.mjs:222`), which the
 * mesher needs; a bare `PIXI.Polygon` would lose both.
 */

import {
  CLIP,
  CLIP_BITE,
  CLIP_HOLES,
  HARD_EDGES,
  HIDDEN,
  LEVEL,
  BAND_LEVEL,
  DARK_ANIMATION,
  DARK_FADE,
  MODULE_ID,
  RENDER_HOLES,
  RENDER_SHAPE,
  STRENGTH,
  TIERS,
  isSynthetic,
} from "../constants.mjs";
import { TIER, darknessTable } from "../model/tiers.mjs";
import { darknessPadding, edgeOffset } from "./soften.mjs";
import { width as transitionWidth } from "./transition.mjs";
import { cutBands, fadedRegion, shadowBands } from "./cut-feather.mjs";
import { wallsNear } from "./wall-mask.mjs";
import {
  currentSaturation,
  isEnabled as isDesaturationEnabled,
  observerIgnoresDarkness,
  withDesaturation,
} from "./desaturate.mjs";

let applied = false;
let visibilityPatched = false;

/** A put-out light's shape for the visibility mask; `drawShape` renders nothing. */
const NOTHING = new PIXI.Polygon([]);

/**
 * Give the visibility mask the clipped shape too. DESIGN.md §6.2.4, §7.0.
 *
 * @remarks
 * `CanvasVisibility#refreshVisibility` draws `lightSource.shape` into the light mask and cache
 * (`groups/visibility.mjs:542-562`), so a clipped torch would still reveal its full circle. The
 * field is swapped for this one method only: `testPoint` never runs inside it, and darkvision still
 * reveals from the vision-source loop (`visibility.mjs:571+`). A light the renderer put out
 * ({@link HIDDEN}) reveals nothing.
 *
 * Only sources with `RENDER_SHAPE` or `HIDDEN` are swapped. A prototype patch, so it does not race
 * the canvas group's construction.
 */
export function patchVisibility() {
  if (visibilityPatched) return;
  const proto = foundry.canvas.groups?.CanvasVisibility?.prototype;
  if (!proto?.refreshVisibility) return;
  visibilityPatched = true;

  const original = proto.refreshVisibility;
  proto.refreshVisibility = function pf1LightingRefreshVisibility(...args) {
    const swapped = [];
    // Shapes drawn with holes (`RENDER_HOLES`), keyed by the shape object core will hand `drawShape`.
    const holed = new Map();
    for (const source of canvas.effects?.lightSources?.values() ?? []) {
      const render = source[HIDDEN] ? NOTHING : (source[RENDER_SHAPE] ?? (source[RENDER_HOLES] ? source.shape : null));
      if (!render) continue;
      swapped.push([source, source.shape]);
      source.shape = render;
      if (!source[HIDDEN] && source[RENDER_HOLES]?.length) holed.set(render, source[RENDER_HOLES]);
    }
    // `drawShape` takes one ring, so for this call a holed shape is followed by its holes in PIXI's
    // hole mode, or a darkness inside a torch would be explored as if lit.
    const owner = holed.size ? drawShapeOwner() : null;
    const drawShape = owner?.drawShape;
    if (owner) {
      owner.drawShape = function pf1LightingDrawShape(shape) {
        const result = drawShape.call(this, shape);
        const holes = this._holeMode ? null : holed.get(shape);
        if (holes) {
          this.beginHole();
          for (const hole of holes) drawShape.call(this, hole);
          this.endHole();
        }
        return result;
      };
    }
    try {
      return original.apply(this, args);
    } finally {
      // Restored unconditionally, or a throw would leave `testPoint` on clipped shapes (§6.2.4).
      for (const [source, shape] of swapped) source.shape = shape;
      if (owner) owner.drawShape = drawShape;
    }
  };
}

/** The prototype that defines `drawShape` for the visibility mask's `PIXI.LegacyGraphics`. */
function drawShapeOwner() {
  let proto = (PIXI.LegacyGraphics ?? PIXI.Graphics)?.prototype;
  while (proto && !Object.hasOwn(proto, "drawShape")) proto = Object.getPrototypeOf(proto);
  return proto ?? null;
}

/**
 * Mesh a light's ring with holes in it, as `PointEffectSourceMixin#_updateGeometry` meshes a ring
 * with none (`point-effect-source.mjs:173-189`) at zero edge offset, and fade its color into the
 * ground a darkness took from it.
 *
 * @remarks
 * `PolygonMesher` takes one ring, but at zero offset all it does is `earcut` that ring and write
 * depth 1 everywhere (`polygon-mesher.mjs:143-146`, `:288-295`). `earcut` takes hole indices, so the
 * holed mesh is the same mesh with the holes left out: same normalized vertices, same depth, same
 * buffer layout. Its own edges are hard, the soft-edge offsetting passes being what cannot take holes.
 *
 * The fade is extra triangles outside the body, along the darkness's edge only: see
 * `render/cut-feather.mjs`. A hole on its own gets none, since another piece of the light may draw
 * inside it.
 *
 * @param {object} source
 * @param {PIXI.Polygon} ring
 * @param {PIXI.Polygon[]} holes
 * @param {object|null} bite - See {@link CLIP_BITE}
 * @returns {boolean} False where it cannot mesh this, for the caller to fall back to core
 */
function meshCut(source, ring, holes, bite) {
  if ((ring?.points?.length ?? 0) < 6) return false;

  const flat = Array.from(ring.points);
  const holeIndices = [];
  for (const hole of holes) {
    if ((hole?.points?.length ?? 0) < 6) continue;
    holeIndices.push(flat.length / 2);
    for (const value of hole.points) flat.push(value);
  }
  const body = PIXI.utils.earcut(flat, holeIndices, 2);
  const solid = flat.length / 2;

  // Half the transition width, the field blur's strength (`texture-blur.sync`).
  const bands = cutBands(bite, transitionWidth() / 2, bite ? sharpEdges(source.shape.getBounds()).blockers : []);
  for (const value of bands.points) flat.push(value);

  const depth = new Array(solid).fill(1).concat(bands.depth);
  const indices = body.concat(bands.indices.map((i) => solid + i));
  // The light's whole shape bounds it where there are bands, which reach past the ring.
  return writeMesh(source, source.shape, { points: flat, depth, indices }, bands.indices.length ? source.shape : ring);
}

/**
 * Mesh a drawn darkness source solid with its edge faded, for {@link DARK_FADE}. Deeper darkness's
 * violet, or an ordinary darkness drawn for its animation. See `cut-feather.fadedRegion`.
 *
 * @param {object} source
 * @param {PointSourcePolygon} shape - What core would mesh
 * @returns {boolean} False where nothing fades, for the caller to fall back to core
 */
function meshFaded(source, shape) {
  if ((shape?.points?.length ?? 0) < 6) return false;
  // The map's edge is as sharp as a wall: nothing beyond it to blend into. Only real walls stop the
  // ground's blur, so only they shade the fade behind their ends.
  const { blockers, walls } = sharpEdges(shape.getBounds());
  const neighbors = source[DARK_FADE];
  // A quarter of the transition width: how far inside the edge the blurred ground is already fully
  // dark. A longer fade let that black ground show through the violet as a band along the edge.
  const feather = transitionWidth() / 4;
  // Every recompute hands a `dark` cell a new polygon, so a torch carried across the map restages each
  // drawn darkness at each step with nothing about it changed. Rebuilt only when its inputs move.
  const key = [
    shape.origin.x, shape.origin.y, shape.config?.radius, feather,
    shape.points.join(","),
    neighbors.map((other) => other.points.join(",")).join("|"),
    walls.map(({ a, b }) => `${a.x},${a.y},${b.x},${b.y}`).join("|"),
  ].join(";");
  const memo = fadeMemo.get(source);
  const mesh = memo?.key === key ? memo.mesh : fadedRegion(shape, { walls, neighbors, blockers }, feather);
  fadeMemo.set(source, { key, mesh });
  return !!mesh && writeMesh(source, shape, mesh, shape);
}

/** {@link meshFaded}'s last mesh per source, on everything it was built from. */
const fadeMemo = new WeakMap();

/**
 * Mesh a light solid, with its color carried on past the edges its brightness fades across: into its
 * wall shadows (`cut-feather.shadowBands`) and into what a darkness took from it (`cutBands`). How
 * much of that color shows is the ground's brightness, not the mesh (`patchColoration`); the mesh
 * only has to reach as far as that fade.
 *
 * @param {object} source
 * @param {PIXI.Polygon} ring - What is drawn: the clip, or the whole shape
 * @param {PIXI.Polygon[]} holes
 * @param {object|null} bite - See {@link CLIP_BITE}
 * @returns {boolean} False where nothing carries on, for the caller to mesh as before
 */
function meshLight(source, ring, holes, bite) {
  const shape = source.shape;
  if (((ring?.points?.length ?? 0) < 6) || !(shape?.config?.radius > 0)) return false;
  // Half the transition width: the strength the field blur runs at (`texture-blur.sync`), about as
  // far as it carries brightness past an edge.
  const reach = transitionWidth() / 2;
  const area = shape.getBounds().clone().pad(reach);
  const { blockers, walls } = sharpEdges(area);
  const key = [
    shape.origin.x, shape.origin.y, reach, blockers.length,
    ring.points.join(","),
    holes.map((hole) => hole.points.join(",")).join("|"),
    walls.map(({ a, b }) => `${a.x},${a.y},${b.x},${b.y}`).join("|"),
  ].join(";");
  let shadows = lightMemo.get(key);
  if (shadows) lightMemo.delete(key); // Re-added below, as the newest.
  else shadows = shadowBands(ring, holes, { origin: shape.origin, walls, blockers }, reach);
  lightMemo.set(key, shadows);
  if (lightMemo.size > LIGHT_MEMO_SIZE) lightMemo.delete(lightMemo.keys().next().value);
  const bands = cutBands(bite, reach, blockers);
  if (!shadows.indices.length && !bands.indices.length) return false;

  // The body as core meshes it at zero offset, holes left out.
  const points = Array.from(ring.points);
  const holeIndices = [];
  for (const hole of holes) {
    if ((hole?.points?.length ?? 0) < 6) continue;
    holeIndices.push(points.length / 2);
    for (const value of hole.points) points.push(value);
  }
  const indices = PIXI.utils.earcut(points, holeIndices, 2);
  const depth = new Array(points.length / 2).fill(1);
  for (const part of [shadows, bands]) {
    const first = depth.length;
    for (const value of part.points) points.push(value);
    for (const value of part.depth) depth.push(value);
    for (const index of part.indices) indices.push(first + index);
  }
  let [minX, minY, maxX, maxY] = [Infinity, Infinity, -Infinity, -Infinity];
  for (let k = 0; k < points.length; k += 2) {
    minX = Math.min(minX, points[k]);
    maxX = Math.max(maxX, points[k]);
    minY = Math.min(minY, points[k + 1]);
    maxY = Math.max(maxY, points[k + 1]);
  }
  const extent = { bounds: new PIXI.Rectangle(minX, minY, maxX - minX, maxY - minY) };
  return writeMesh(source, shape, { points, depth, indices }, extent);
}

/**
 * {@link meshLight}'s shadow bands, by everything they were built from, oldest use first. Not per source:
 * a light and its clones share a shape, and selecting tokens in turn moves lights between a few radii.
 */
const lightMemo = new Map();
const LIGHT_MEMO_SIZE = 512;

/**
 * The edges near a rectangle a fade keeps sharp: the light-blocking walls, which are also what the
 * ground's blur stops at (`blockers`), and the map's edge.
 *
 * @param {PIXI.Rectangle} bounds
 */
function sharpEdges(bounds) {
  const blockers = wallsNear(bounds);
  const walls = [...blockers];
  for (const rect of [canvas.dimensions?.rect, canvas.dimensions?.sceneRect]) {
    if (!rect) continue;
    const corners = [[rect.x, rect.y], [rect.right, rect.y], [rect.right, rect.bottom], [rect.x, rect.bottom]]
      .map(([x, y]) => ({ x, y }));
    corners.forEach((a, i) => walls.push({ a, b: corners[(i + 1) % 4] }));
  }
  return { blockers, walls };
}

/**
 * Write a mesh into a source's geometry as `PolygonMesher` would: normalized to the shape's origin and
 * radius, with a depth per vertex.
 *
 * @param {object} source
 * @param {PointSourcePolygon} shape - The shape whose radius core scales the mesh by
 * @param {{points: number[], depth: number[], indices: number[]}} mesh - In scene coordinates
 * @param {PIXI.Polygon} extent - What bounds it, for culling
 * @returns {boolean} False where it does not fit the buffers
 */
function writeMesh(source, shape, mesh, extent) {
  const { x, y } = shape.origin;
  const radius = shape.config?.radius ?? 0;
  const flat = mesh.points;
  // `PolygonMesher` writes a 16-bit index buffer; keep to it.
  if (!(radius > 0) || (flat.length / 2 > 65535)) return false;

  const indices = new Uint16Array(mesh.indices);
  const depth = new Float32Array(mesh.depth);
  const vertices = new Float32Array(flat.length);
  for (let i = 0; i < flat.length; i += 2) {
    vertices[i] = (flat[i] - x) / radius;
    vertices[i + 1] = (flat[i + 1] - y) / radius;
  }

  let geometry = source._geometry;
  if (geometry) {
    geometry.getBuffer("aVertexPosition").update(vertices);
    geometry.getIndex().update(indices);
    geometry.getBuffer("aDepthValue").update(depth);
  } else {
    geometry = source._geometry = new PIXI.Geometry()
      .addAttribute("aVertexPosition", vertices, 2)
      .addAttribute("aTextureCoord", [0, 0, 1, 0, 1, 1, 0, 1], 2)
      .addAttribute("aDepthValue", depth, 1)
      .addIndex(indices);
  }

  const b = extent.bounds instanceof PIXI.Rectangle ? extent.bounds : extent.getBounds();
  const bounds = new PIXI.Rectangle((b.x - x) / radius, (b.y - y) / radius, b.width / radius, b.height / radius);
  if (geometry.bounds) geometry.bounds.copyFrom(bounds);
  else geometry.bounds = bounds;
  return true;
}

/**
 * Render this source at a specific Foundry lighting level, or `undefined` for its class
 * default.
 *
 * @remarks
 * Two levels (§3.2.1), as `dimLevelCorrection` and `brightLevelCorrection` (`base-lighting.mjs:368-369`).
 * One value keeps both in step, for a flat fill.
 *
 * @param {object} source
 * @param {number|undefined} level - The inner zone's level
 * @param {number|undefined} [bandLevel=level] - The outer band's, when it differs
 * @param {{inner: number, band: number, base: number}|undefined} [tiers] - The same two zones as
 *   tiers, plus the ground tier beneath them, for the absolute path (§6.2.9). See {@link TIERS}.
 * @returns {boolean} Whether the assignment changed anything
 */
export function setLevel(source, level, bandLevel = level, tiers = undefined) {
  const previous = source[TIERS];
  const same =
    previous === tiers ||
    (!!previous &&
      !!tiers &&
      previous.inner === tiers.inner &&
      previous.band === tiers.band &&
      previous.base === tiers.base);
  if (source[LEVEL] === level && source[BAND_LEVEL] === bandLevel && same) return false;
  source[LEVEL] = level;
  source[BAND_LEVEL] = bandLevel;
  source[TIERS] = tiers;
  return true;
}

/* -------------------------------------------- */
/*  Absolute zone colors – §6.2.9               */
/* -------------------------------------------- */

export const SETTING_ABSOLUTE = "absoluteLightLevels";

/**
 * Are a light's zones painted at a fixed brightness per tier?
 *
 * @remarks
 * Gated on the global-illumination takeover: without it the tier table describes nothing on screen.
 * Read by key, as `render/paint.mjs` reads the renderer's switch.
 */
function absolute() {
  try {
    return (
      game.settings.get(MODULE_ID, SETTING_ABSOLUTE) === true &&
      game.settings.get(MODULE_ID, "ambientTakeover") === true
    );
  } catch {
    return false;
  }
}

export function registerSettings() {
  game.settings.register(MODULE_ID, SETTING_ABSOLUTE, {
    name: "Fixed brightness per light level",
    hint:
      "Paints a light's zones at the same brightness the ground would be at that tier, instead of " +
      "Foundry's default of brightening relative to whatever is underneath. Without it the same " +
      "Normal-lit ring reads brighter in a dim room than in a dark one, because the scene's global " +
      "illumination sets what it is measured against. Requires Model global illumination.",
    scope: "world",
    // Console only.
    config: false,
    type: Boolean,
    default: true,
    onChange: () => {
      if (canvas?.ready) canvas.perception.update({ refreshLighting: true });
    },
  });
}

/**
 * The color a tier's ground is painted, by the baseline sampler's formula
 * (`baseline-illumination.mjs:21`), so a light at Normal matches ground at Normal.
 *
 * @param {number} tier
 * @returns {object|null} A `Color`
 */
function tierColor(tier) {
  const colors = canvas?.colors;
  if (!colors?.ambientDaylight || !colors?.ambientDarkness) return null;
  const table = darknessTable();
  const level = table[tier] ?? table[TIER.DARK];
  return colors.ambientDaylight.mix(colors.ambientDarkness, level);
}

/**
 * Hand a source's shader the three zone colors outright, bypassing the relative computation.
 *
 * @remarks
 * Core's own branch: `computeIllumination = false` selects the `else` taking the three colors as
 * uniforms (`base-lighting.mjs:373-378`). Exact per source, since each is clipped to a cell of
 * uniform ground (§6.1). A zone no brighter than its ground gets the ground's color.
 */
function applyAbsoluteZones(shader, tiers) {
  const u = shader.uniforms;

  // The illumination layer only, by capability: only it seeds `colorDim`/`colorBright`, and only
  // its `TRANSITION` reads them (`base-lighting.mjs:341`).
  if (!u?.colorBright || !u?.colorDim || !u?.colorBackground) return;

  const base = tierColor(tiers.base);
  if (!base) return;

  // `max`: a light may not darken (§3.2.1).
  const inner = tierColor(Math.max(tiers.inner, tiers.base)) ?? base;
  const band = tierColor(Math.max(tiers.band, tiers.base)) ?? base;

  u.computeIllumination = false;
  base.applyRGB(u.colorBackground);
  inner.applyRGB(u.colorBright);
  band.applyRGB(u.colorDim);
  // The else-branch's `computedDarknessLevel`, set from the ground tier.
  u.darknessLevel = darknessTable()[tiers.base] ?? u.darknessLevel;
}

/**
 * Debug readout: what each light's zones resolved to, as Rec. 709 luminance, beside the ladder they
 * should land on (§6.2.9).
 */
export function zones() {
  const colors = canvas?.colors;
  if (!colors?.ambientDaylight) return null;

  const lum = (rgb) => 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
  const at = (tier) => +lum(tierColor(tier)?.rgb ?? [0, 0, 0]).toFixed(3);

  const globalSource = canvas.environment?.globalLightSource;
  const lights = [...(canvas.effects?.lightSources?.values() ?? [])].filter((s) => s !== globalSource);

  const report = {
    absolute: absolute(),
    // The ladder every zone below should land exactly on, once `absolute` is true.
    ladder: {
      Bright: at(TIER.BRIGHT),
      Normal: at(TIER.NORMAL),
      Dim: at(TIER.DIM),
      Dark: at(TIER.DARK),
    },
    lights: lights.slice(0, 6).map((source) => {
      const u = source.layers?.illumination?.shader?.uniforms;
      const tiers = source[TIERS];
      return {
        name: source.sourceId ?? source.constructor?.name,
        synthetic: isSynthetic(source),
        // What the model decided.
        tiers: tiers ? { ...tiers } : null,
        // `true` with `absolute: true`: something re-uploaded the uniforms.
        computeIllumination: u?.computeIllumination,
        inner: u ? +lum(u.colorBright).toFixed(3) : null,
        band: u ? +lum(u.colorDim).toFixed(3) : null,
        ground: u ? +lum(u.colorBackground).toFixed(3) : null,
        drawn: source.active === true && source[HIDDEN] !== true,
      };
    }),
  };
  console.error(`${MODULE_ID} | light zones`, report);
  return report;
}

/* -------------------------------------------- */
/*  Color follows the light                      */
/* -------------------------------------------- */

/** The coloration uniform: the darkness level a light leaves at its dimmest, or -1 for none. */
const COLOR_REF = "pf1ColorRef";

/**
 * A light's zones for its color to follow. Not `TIERS`, which the renderer clears with lights in the
 * texture (`renderer.withheld`).
 */
const COLOR_TIERS = Symbol("pf1-lighting.colorTiers");

/**
 * Give a source the zones its color follows. See {@link patchColoration}.
 *
 * @param {object} source
 * @param {{inner: number, band: number, base: number}|undefined} tiers
 * @returns {boolean} Whether anything changed
 */
export function setColorTiers(source, tiers) {
  const previous = source[COLOR_TIERS];
  const same =
    previous === tiers ||
    (!!previous && !!tiers && previous.band === tiers.band && previous.base === tiers.base);
  if (same) return false;
  source[COLOR_TIERS] = tiers;
  return true;
}

/**
 * Scale every light's color by how lit the ground under it is.
 *
 * @remarks
 * A light's color is its own clipped mesh while its brightness is the blurred texture. The
 * coloration shader already samples that texture (`computedDarknessLevel`), so its output is scaled
 * by how much of the light's brightness the ground kept: 1 where the ground is at least as lit as
 * the light's dimmest zone, falling to 0 at black. Color goes where the light goes.
 *
 * Patched on the base class's statics, which every animation's coloration shader builds its program
 * from (`SHADER_HEADER`, `FRAGMENT_END`), at `init`, before any program is compiled. A source with
 * no reference (-1) draws exactly as core does.
 */
export function patchColoration() {
  const cls = foundry.canvas.rendering.shaders.AdaptiveColorationShader;
  if (!cls || cls[COLOR_PATCHED]) return;
  cls[COLOR_PATCHED] = true;

  const header = Object.getOwnPropertyDescriptor(cls, "SHADER_HEADER")?.get;
  if (header) {
    Object.defineProperty(cls, "SHADER_HEADER", {
      configurable: true,
      get() {
        return `${header.call(this)}\n  uniform float ${COLOR_REF};\n`;
      },
    });
  }
  const defaults = Object.getOwnPropertyDescriptor(cls, "defaultUniforms")?.get;
  if (defaults) {
    Object.defineProperty(cls, "defaultUniforms", {
      configurable: true,
      get() {
        return { ...defaults.call(this), [COLOR_REF]: -1 };
      },
    });
  }
  cls.FRAGMENT_END = `
  float pf1Lit = 1.0;
  if ( ${COLOR_REF} >= 0.0 ) {
    pf1Lit = clamp((1.0 - computedDarknessLevel) / max(1.0 - ${COLOR_REF}, 0.0001), 0.0, 1.0);
  }
  gl_FragColor = vec4(finalColor * depth * pf1Lit, 1.0);
  `;
}

const COLOR_PATCHED = Symbol("pf1-lighting.colorFollowsLight");

/**
 * The darkness level a light leaves at its dimmest, for {@link patchColoration}: its band, or the
 * ground if the band is no brighter. -1 where the texture is not the module's, so there is nothing
 * to follow.
 *
 * @param {{inner: number, band: number, base: number}|undefined} tiers
 */
function colorRef(tiers) {
  if (!tiers) return -1;
  let takeover = false;
  try {
    takeover = game.settings.get(MODULE_ID, "ambientTakeover") === true;
  } catch {
    takeover = false;
  }
  if (!takeover) return -1;
  const level = darknessTable()[Math.max(tiers.band, tiers.base)];
  return Number.isFinite(level) ? level : -1;
}

/**
 * Scale how hard a darkness source darkens, 0..1 of its authored strength.
 *
 * @param {object} source
 * @param {number|undefined} strength
 * @returns {boolean} Whether the assignment changed anything
 */
export function setStrength(source, strength, animationOnly = false) {
  if (source[STRENGTH] === strength && !!source[DARK_ANIMATION] === !!animationOnly) return false;
  source[STRENGTH] = strength;
  source[DARK_ANIMATION] = !!animationOnly;
  // Uniform-only; no shape rebuild needed, but the layer has to be told to re-upload.
  const layer = source.layers?.darkness;
  if (layer) layer.reset = true;
  return true;
}

/**
 * Assign a clip polygon to a source. Pass `null` to clear it.
 *
 * Does not re-initialize the source: the caller refreshes once at the end of its rebuild.
 *
 * @param {object} source
 * @param {PIXI.Polygon|null} polygon
 * @param {PIXI.Polygon[]|null} [holes]
 * @param {object|null} [bite] - What darkness took from it: {@link CLIP_BITE}
 * @returns {boolean} Whether the assignment changed anything
 */
export function assign(source, polygon, holes = null, bite = null) {
  // Identity only, never against `source.shape`: re-initializing reallocates `shape`, so that test
  // would oscillate the clip every frame. The caller passes `null` unless `cell.clipped`. Holes by
  // identity too (§9.13's memo).
  const nextHoles = polygon && holes?.length ? holes : null;
  const nextBite = polygon ? bite : null;
  if (
    (source[CLIP] === polygon) &&
    ((source[CLIP_HOLES] ?? null) === nextHoles) &&
    ((source[CLIP_BITE] ?? null) === nextBite)
  ) return false;
  source[CLIP] = polygon ?? null;
  source[CLIP_BITE] = nextBite;
  source[CLIP_HOLES] = nextHoles;
  return true;
}

/**
 * Fade a drawn darkness source's edge, or leave its mesh to core with `null`. See {@link DARK_FADE}.
 *
 * Reports no change: every recompute hands a `dark` cell a new polygon, so {@link assign} already
 * restages the source whenever its neighbors could have moved.
 *
 * @param {object} source
 * @param {PIXI.Polygon[]|null} neighbors
 */
export function setFade(source, neighbors) {
  source[DARK_FADE] = neighbors;
}

/**
 * Stop a source drawing at all, without touching its data, geometry or activity.
 *
 * @see HIDDEN: the source stays in its collection, so the model and `testPoint` still see it.
 *
 * @param {object} source
 * @param {boolean} hidden
 * @returns {boolean} Whether the assignment changed anything
 */
export function setHidden(source, hidden) {
  if (!!source[HIDDEN] === !!hidden) return false;
  source[HIDDEN] = !!hidden;
  return true;
}

/**
 * Force hard edges on a source, for the pieces of a split cell.
 *
 * @param {object} source
 * @param {boolean} hard
 * @returns {boolean} Whether the assignment changed anything
 */
export function setHardEdges(source, hard) {
  if (!!source[HARD_EDGES] === !!hard) return false;
  source[HARD_EDGES] = !!hard;
  return true;
}

/**
 * Mix clipping into whatever light source class is installed.
 *
 * Called at `canvasInit`, after `limits` and after this module's suppression mixin, so it sits on
 * top of both. `limits` also narrows `_createShapes`; both constrain, so the two compose rather than
 * conflict and the order only decides which constraint is applied to the other's output.
 */
export function applyMixin() {
  if (applied) return;
  applied = true;

  for (const slot of ["lightSourceClass", "darknessSourceClass"]) {
    const Base = CONFIG.Canvas[slot];
    if (!Base || Base.pf1LightingClipPatched) continue;
    const Patched = clippedSourceClass(Base, slot === "darknessSourceClass");
    Object.defineProperty(Patched, "name", { value: `PF1LightingClipped${slot}` });
    CONFIG.Canvas[slot] = Patched;
  }
}

/**
 * The clipping subclass of one installed source class. See {@link applyMixin}.
 *
 * @param {typeof foundry.canvas.sources.PointLightSource} Base
 * @param {boolean} darkness  Whether `Base` is the darkness source class
 */
function clippedSourceClass(Base, darkness) {
  return class extends Base {
    static pf1LightingClipPatched = true;

    /** Darkness sources take one behavior lights must not; see `_initialize`. */
    static pf1LightingDarkness = darkness;

    /**
     * @inheritDoc
     * Widen a darkness source's fade band before core derives its border distance from it.
     *
     * @remarks
     * `borderDistance = radius / (radius + _padding)` (`point-darkness-source.mjs:118`); set here so
     * the setting is live. Real darkness sources only: pooled fills build no padded `_visualShape`.
     */
    _initialize(data) {
      if (this.constructor.pf1LightingDarkness && !isSynthetic(this)) {
        this._padding = darknessPadding();
      }
      super._initialize(data);
    }

    /**
     * @override
     * How far this source's clipped edge feathers.
     *
     * @remarks
     * A getter, read on each mesh (`point-effect-source.mjs:176`). Pooled fills inherit it, so a
     * clone feathers as its light does.
     */
    static get EDGE_OFFSET() {
      return edgeOffset();
    }

    /**
     * @override
     * Render at a per-source lighting level when one has been assigned.
     *
     * @remarks
     * `_dimLightingLevel` and `_brightLightingLevel` are read off `this.constructor`
     * (`base-light-source.mjs:213-214`), so the override sets the uniforms they feed. Lets a
     * darkness darken one step rather than to black.
     */
    _updateCommonUniforms(shader) {
      super._updateCommonUniforms(shader);
      // Read only by the coloration program; the other two ignore a uniform they do not declare.
      shader.uniforms[COLOR_REF] = colorRef(this[COLOR_TIERS]);

      const level = this[LEVEL];
      if (level === undefined) return;
      // The inner zone is Foundry's `bright`; the outer band is its `dim` (§3.2.1).
      shader.uniforms.brightLevelCorrection = this.constructor.getCorrectedLevel(level);
      shader.uniforms.dimLevelCorrection = this.constructor.getCorrectedLevel(
        this[BAND_LEVEL] ?? level
      );

      // §6.2.9: the corrections above stay set for the relative path, Foundry's own.
      const tiers = this[TIERS];
      if (tiers && absolute()) applyAbsoluteZones(shader, tiers);
    }

    /**
     * @override
     * Force hard edges when this source is one piece of a split cell.
     *
     * @see HARD_EDGES: two halves that each fade at the cut leave a seam.
     */
    _initializeSoftEdges() {
      super._initializeSoftEdges();

      // Undo the complete-circle exemption for a clipped source: `shape` is unclipped, so a bitten
      // light still reads as a circle and its cut would get no feather. Other gates stand.
      if (this[RENDER_SHAPE]) {
        this._flags.renderSoftEdges =
          canvas.performance?.lightSoftEdges === true && !this.isPreview;
      }

      if (this[HARD_EDGES]) this._flags.renderSoftEdges = false;
    }

    /**
     * @override
     * Scale the darkness layer's alpha to render a *partial* darkening.
     *
     * @remarks
     * The darkness shader ignores lighting levels (`point-darkness-source.mjs:206-213`), so alpha
     * is the dial. Applied here, leaving `data.alpha` authored.
     */
    _updateDarknessUniforms() {
      super._updateDarknessUniforms?.();
      const u = this.layers?.darkness?.shader?.uniforms;
      if (!u) return;

      // Put back the vision mode's color adjustment (`render/desaturate.mjs`), except on an
      // animation-only source (§6.2.6), which is not a darkness.
      if ("saturation" in u) u.saturation = this[DARK_ANIMATION] ? 0 : currentSaturation();

      const strength = this[STRENGTH];
      if (strength === undefined) return;

      // Animation only: neutralize the darkening. The identity of `finalColor *= mix(color, color *
      // 0.33, darknessLevel) * colorationAlpha` (`darkness-lighting.mjs:119`) is white at alpha 1.
      // `strength` pulls the color from white toward its authored value.
      if (this[DARK_ANIMATION]) {
        // What `super` just wrote: a fresh array each call, so nothing compounds.
        const tint = Math.clamp(strength, 0, 1);
        const rgb = u.color ?? [1, 1, 1];
        u.color = [
          1 + (rgb[0] - 1) * tint,
          1 + (rgb[1] - 1) * tint,
          1 + (rgb[2] - 1) * tint,
        ];
        u.colorationAlpha = 1;
        return;
      }

      u.colorationAlpha = this.data.alpha * 2 * Math.clamp(strength, 0, 1);
    }

    /**
     * @override
     * Wrap whichever shader class was chosen, rather than replacing it.
     *
     * @remarks
     * An animation's `darknessShader` supersedes the default (`rendered-effect-source.mjs:278`).
     */
    _configureShaders() {
      const shaders = super._configureShaders();
      if (!isDesaturationEnabled()) return shaders;
      for (const [layer, shader] of Object.entries(shaders)) {
        if (layer === "darkness") shaders[layer] = withDesaturation(shader);
      }
      return shaders;
    }

    /**
     * @override
     * Withhold the mesh when the source is hidden, or when the observer cannot perceive
     * darkness as darkness at all.
     *
     * @see HIDDEN: the only reliable way to stop a darkness source drawing.
     *
     * @remarks
     * The second condition is blindsight, per source (`observerIgnoresDarkness`, §4.5.3).
     */
    _drawMesh(layerId) {
      const suppressed = layerId === "darkness" && observerIgnoresDarkness(this);
      if (!this[HIDDEN] && !suppressed) return super._drawMesh(layerId);
      const mesh = this.layers?.[layerId]?.mesh;
      if (mesh) mesh.visible = mesh.renderable = false;
      return null;
    }

    /**
     * @override
     * Compute the clipped polygon, but do not install it as `shape`.
     *
     * @see RENDER_SHAPE: `shape` also drives `testPoint` and the visibility mask.
     */
    _createShapes() {
      super._createShapes();
      this[RENDER_SHAPE] = null;

      // Synthetic sources carry their own geometry already; clipping them again applies the cell
      // to itself. Their holes are `pool.fill`'s to set.
      if (isSynthetic(this)) return;
      this[RENDER_HOLES] = null;

      const clip = this[CLIP];
      if (!clip || (clip.points?.length ?? 0) < 6) return;

      // Darkness draws from `_visualShape ?? shape` (`point-darkness-source.mjs:165`),
      // so clip whichever it will actually use.
      const base = this._visualShape ?? this.shape;
      if (!base?.applyConstraint) return;

      // A new polygon keeping `config` and `bounds` (`source-polygon.mjs:222`); never mutate in place,
      // the model holds the original.
      this[RENDER_SHAPE] = base.applyConstraint(clip);
      // The holes need no constraint: the cell they were cut from lies inside the swept shape.
      this[RENDER_HOLES] = this[CLIP_HOLES]?.length ? this[CLIP_HOLES] : null;
    }

    /**
     * @override
     * Mesh the clipped polygon rather than `shape`.
     *
     * @remarks
     * Swapping the field around `super` keeps Foundry's meshing, padded darkness included.
     */
    _updateGeometry() {
      const render = this[RENDER_SHAPE];
      // A cell with holes, drawn whole rather than cut into pieces (§6.2.1), real or synthetic; or
      // one a darkness cut, whose color fades past the cut. The real source draws that fade for
      // all its pieces, so a clone never has a bite.
      const holes = this[RENDER_HOLES] ?? [];
      const bite = render ? (this[CLIP_BITE] ?? null) : null;
      if (!this.constructor.pf1LightingDarkness && meshLight(this, render ?? this.shape, holes, bite)) return;
      if ((holes.length || bite) && meshCut(this, render ?? this.shape, holes, bite)) return;
      if (this[DARK_FADE] && meshFaded(this, render ?? this._visualShape ?? this.shape)) return;
      if (!render) return super._updateGeometry();

      const shape = this.shape;
      const visual = this._visualShape;
      try {
        this.shape = render;
        this._visualShape = null;
        super._updateGeometry();
      } finally {
        this.shape = shape;
        this._visualShape = visual;
      }
    }
  };
}
