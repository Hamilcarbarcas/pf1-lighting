/**
 * Clipping real light sources to their assigned cell. DESIGN.md §6.1, §6.2.4.
 *
 * Clip, don't replace: a torch inside a partially-overlapping darkness stays the torch — same
 * flicker, colour and falloff — with a bite taken out of it. A synthetic fill loses all of that.
 *
 * The clip must never touch `shape`, which has three consumers and only one of them draws:
 *
 * | Consumer | Reads | Effect of clipping it |
 * | --- | --- | --- |
 * | `testPoint` | `base-effect-source.mjs:343-345` | the model forgets where its own lights reach |
 * | visibility mask | `groups/visibility.mjs:562` | holes in what tokens can see — black discs blocking darkvision |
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
 * The third consumer in this file's table. `CanvasVisibility#refreshVisibility` draws
 * `lightSource.shape` — the unclipped polygon — into `vision.light.sources`, `vision.light.mask`
 * and the light cache (`groups/visibility.mjs:542-562`), so a torch clipped away from a darkness
 * still marks its full raw circle as directly seen.
 *
 * Before §7.0 that was invisible: global illumination covered the whole scene, so revealed and not
 * revealed looked identical on a lit map. Once ambient is cut out of a darkness the difference
 * becomes a bright crescent exactly where a light overlaps the darkness — an area the model calls
 * Dark, that no source paints, and that still renders lit (2026-08-23).
 *
 * Not the mistake §6.2.4 warns about. That warning is against clipping `shape` as a property, which
 * also narrows `testPoint` and the model's own view of each light. This swaps the field for the
 * duration of one method and puts it back, so:
 *
 *   - `testPoint` and the registry are untouched — they never run inside this call;
 *   - darkvision still reveals the region, coming from the vision-source loop further down the same
 *     method (`visibility.mjs:571+`), which reads a vision source's own polygon and not a light's.
 *
 * A hole in a light's mask contribution is the correct answer: inside a darkness that light
 * genuinely does not let anything be seen.
 *
 * A light the renderer has put out ({@link HIDDEN}) reveals nothing at all. Withholding its mesh
 * stopped it lighting the ground but left its full circle in the mask, so a torch inside a darkness
 * explored the ground it no longer lit (2026-10-07).
 *
 * Self-gating — only sources carrying a `RENDER_SHAPE` or `HIDDEN` are swapped, and only the renderer
 * ever sets either, so with the renderer off this is a loop over the light sources and nothing else.
 * A prototype patch rather than a class mixin, so it neither races the canvas group's construction
 * nor cares who else has touched `CanvasVisibility`.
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
    // Core draws each light with `drawShape(lightSource.shape)` (`groups/visibility.mjs:542-562`),
    // which takes one ring. So for this call only, a holed shape is followed by its holes in PIXI's
    // hole mode, which attaches them to the shape just drawn. Without it a light drawn with holes
    // would still reveal the ground inside them: a darkness inside a torch, explored as if lit.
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
      // Restored unconditionally: a throw inside core's method leaving every light on its clipped
      // shape would break `testPoint` and the model with it — the failure §6.2.4 exists to prevent,
      // arrived at from the other direction.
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
 * with none (`point-effect-source.mjs:173-189`) at zero edge offset, and fade its colour into the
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

  // Half the transition width, the strength the field blur runs at (`texture-blur.sync`), so colour
  // and light fade over the same distance.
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
 * Mesh a light solid, with its colour carried on past the edges its brightness fades across: into its
 * wall shadows (`cut-feather.shadowBands`) and into what a darkness took from it (`cutBands`). How
 * much of that colour shows is the ground's brightness, not the mesh (`patchColoration`); the mesh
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
    shape.origin.x, shape.origin.y, shape.config.radius, reach,
    ring.points.join(","),
    holes.map((hole) => hole.points.join(",")).join("|"),
    walls.map(({ a, b }) => `${a.x},${a.y},${b.x},${b.y}`).join("|"),
  ].join(";");
  const memo = lightMemo.get(source);
  const shadows = memo?.key === key ? memo.shadows : shadowBands(ring, holes, { origin: shape.origin, walls, blockers }, reach);
  lightMemo.set(source, { key, shadows });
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

/** {@link meshLight}'s last shadow bands per source, on everything they were built from. */
const lightMemo = new WeakMap();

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
 * Two levels, per §3.2.1: a light's inner zone provides a set level and its outer band raises the
 * prevailing one, so the two zones differ in tier. Foundry exposes exactly that —
 * `dimLevelCorrection` and `brightLevelCorrection` are separate uniforms
 * (`base-lighting.mjs:368-369`). Passing one value keeps both in step, which is what a flat fill
 * wants.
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
/*  Absolute zone colours — §6.2.9              */
/* -------------------------------------------- */

export const SETTING_ABSOLUTE = "absoluteLightLevels";

/**
 * Are a light's zones painted at a fixed brightness per tier?
 *
 * @remarks
 * Gated on the global-illumination takeover, not on the renderer. With the takeover off Foundry's
 * own darkness level drives the ground and the tier table describes nothing on screen, so pinning
 * lights to it would make them the one thing ignoring the scene. Same reasoning ties
 * `levels.applyLightWeights` to that setting.
 *
 * Read here rather than imported from `render/ambient.mjs`, which imports this file's neighbours;
 * `render/paint.mjs` reads the renderer's switch the same way.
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
    // No control surface, matching the module's other corrections of core behaviour.
    config: false,
    type: Boolean,
    default: true,
    onChange: () => {
      if (canvas?.ready) canvas.perception.update({ refreshLighting: true });
    },
  });
}

/**
 * The colour a tier's ground is painted, as the baseline sampler computes it.
 *
 * @remarks
 * Deliberately the same formula: `baseline-illumination.mjs:21` is `mix(ambientDaylight,
 * ambientDarkness, level)` and `Color#mix(other, w)` is `a + (b - a) * w`. A light asking for Normal
 * lands on exactly the pixel value ground at Normal has, and the two cannot drift because there is
 * one expression of the ladder.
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
 * Hand a source's shader the three zone colours outright, bypassing the relative computation.
 *
 * @remarks
 * Core's own branch, not a patch. `COMPUTE_ILLUMINATION` already has an `else` taking
 * `colorBackground`, `colorDim` and `colorBright` as uniforms (`base-lighting.mjs:373-378`);
 * `computeIllumination = false` just selects it. That branch also skips `getCorrectedColor`, which
 * is why nothing here goes through `levelForTier` — the tier is the answer, and translating it into
 * one of Foundry's four levels first would put the relative step back.
 *
 * A per-source constant is exact rather than approximate, which is §6.1 paying off: every source is
 * clipped to a cell, a cell is a region of uniform treatment, so the ground tier under a source does
 * not vary across the part of it that draws. The relative path needs a per-fragment background
 * precisely because it has no such guarantee.
 *
 * A zone no brighter than the ground it falls on gets the ground's own colour, which is what
 * `levelForTier`'s `UNLIT` means on the other path: `FRAGMENT_END` mixes toward
 * `computedBackgroundColor`, so all three equal leaves the ground exactly as the texture painted it
 * — a torch at noon draws nothing.
 */
function applyAbsoluteZones(shader, tiers) {
  const u = shader.uniforms;

  // The illumination layer only, selected by capability rather than by name. All three layers —
  // background, illumination, coloration — share `_updateCommonUniforms`, and the GLSL declares all
  // three colours for each (`base-lighting.mjs:107-112`); but only the illumination shader seeds
  // `colorDim`/`colorBright` in `defaultUniforms`, so on the other two they are `undefined` in JS
  // and `Color#applyRGB` throws inside the ticker (2026-08-27).
  //
  // Testing for them is the right selection, not merely a safe one. Those two colours are read by
  // exactly one thing, `TRANSITION` (`base-lighting.mjs:341`), which only the illumination shader's
  // fragment program includes — the other two layers paint the map artwork and the light's tint,
  // neither of which is part of §6.2.9's problem. The background layer computes
  // `computedBackgroundColor` per fragment from the module's texture, which is already absolute.
  if (!u?.colorBright || !u?.colorDim || !u?.colorBackground) return;

  const base = tierColor(tiers.base);
  if (!base) return;

  // `max`, because a light may not darken. The model already refuses to lower a level with a light
  // source (§3.2.1); this is the render side of the same rule, and it reproduces `UNLIT` without a
  // second code path.
  const inner = tierColor(Math.max(tiers.inner, tiers.base)) ?? base;
  const band = tierColor(Math.max(tiers.band, tiers.base)) ?? base;

  u.computeIllumination = false;
  base.applyRGB(u.colorBackground);
  inner.applyRGB(u.colorBright);
  band.applyRGB(u.colorDim);
  // The else-branch takes `computedDarknessLevel` from this uniform. It reaches the `globalLight`
  // discard — false for every source that gets here — and a darkness source's colour tint, which
  // never gets here either. Set from the ground tier so it is at least the truth.
  u.darknessLevel = darknessTable()[tiers.base] ?? u.darknessLevel;
}

/**
 * Debug readout — what each light's zones resolved to, as luminance.
 *
 * @remarks
 * Written for the question §6.2.9 turns on, which cannot be answered by looking at the map: does the
 * same tier come out the same colour on two different grounds? The ladder is reported alongside, so
 * a zone can be read against it directly — a Normal ring should equal the `Normal` entry, and under
 * the relative path it will not.
 *
 * Rec. 709, matching `levels.deriveWeights`, so these numbers and the weights it solves are
 * comparable.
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
        // What the shader is running. `computeIllumination: true` here with `absolute: true` above
        // is the failure this readout exists for: the uniforms were set and something re-uploaded
        // them afterwards.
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
/*  Colour follows the light                     */
/* -------------------------------------------- */

/** The coloration uniform: the darkness level a light leaves at its dimmest, or -1 for none. */
const COLOR_REF = "pf1ColorRef";

/**
 * A light's zones for its colour to follow. Not `TIERS`: with lights painted into the texture
 * (`light-ramps`) the renderer clears `TIERS` so the illumination layer draws nothing
 * (`renderer.withheld`), and the colour still needs to know how lit the light leaves the ground.
 */
const COLOR_TIERS = Symbol("pf1-lighting.colorTiers");

/**
 * Give a source the zones its colour follows. See {@link patchColoration}.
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
 * Scale every light's colour by how lit the ground under it is.
 *
 * @remarks
 * 2026-12-20. A light's colour is its own mesh, clipped to the light's shape, while its brightness is
 * the darkness-level texture, blurred across every edge but a wall. Each edge the two disagreed on
 * showed when colour intensity was up: a hard line along a shadow, a rim round a darkness, a lit gap
 * a few pixels wide coloured at full strength though the blur had left it all but dark. Fading the
 * mesh at each kind of edge (`render/cut-feather.mjs`) got the edges, not the gaps.
 *
 * The coloration shader already samples that texture per pixel (`computedDarknessLevel`,
 * `base-lighting.mjs` `COMPUTE_ILLUMINATION`; core sets `computeIllumination` for every light). Its
 * output is scaled by how much of the light's own brightness the ground there kept: 1 wherever the
 * ground is at least as lit as the light's dimmest zone leaves it, falling to 0 as the ground falls
 * to black. Colour then goes where the light goes, by construction, and as softly.
 *
 * Foundry v13 bakes each coloration shader's program into a static `fragmentShader` string when the
 * class is defined, so the base class's `FRAGMENT_END` cannot be swapped as it is on v14. Each
 * coloration class's own string is rewritten instead: the base and every light animation's, at
 * `init` and again at `setup` for animations other modules register, before any program is
 * compiled. A source with no reference (-1) draws exactly as core does.
 */
export function patchColoration() {
  const base = foundry.canvas.rendering.shaders.AdaptiveColorationShader;
  if (!base) return;
  const classes = new Set([base]);
  for (const animation of Object.values(CONFIG.Canvas?.lightAnimations ?? {})) {
    for (let cls = animation?.colorationShader; cls && (cls === base || cls.prototype instanceof base); cls = Object.getPrototypeOf(cls)) {
      classes.add(cls);
      if (cls === base) break;
    }
  }
  for (const cls of classes) {
    if (Object.hasOwn(cls, COLOR_PATCHED)) continue;
    cls[COLOR_PATCHED] = true;
    const program = Object.getOwnPropertyDescriptor(cls, "fragmentShader");
    if (program?.get) {
      Object.defineProperty(cls, "fragmentShader", {
        configurable: true,
        get() {
          return colorFollows(program.get.call(this));
        },
      });
    } else if (typeof program?.value === "string") {
      cls.fragmentShader = colorFollows(program.value);
    }
    if (Object.hasOwn(cls, "defaultUniforms") && cls.defaultUniforms && !(COLOR_REF in cls.defaultUniforms)) {
      cls.defaultUniforms[COLOR_REF] = -1;
    }
  }
}

/** Core's coloration ending, and what replaces it. */
const COLOR_END = "gl_FragColor = vec4(finalColor * depth, 1.0);";
const COLOR_FOLLOWS = `float pf1Lit = 1.0;
  if ( ${COLOR_REF} >= 0.0 ) {
    pf1Lit = clamp((1.0 - computedDarknessLevel) / max(1.0 - ${COLOR_REF}, 0.0001), 0.0, 1.0);
  }
  gl_FragColor = vec4(finalColor * depth * pf1Lit, 1.0);`;

/** A coloration program with its output scaled, or unchanged where it does not end as core's does. */
function colorFollows(source) {
  if (typeof source !== "string" || !source.includes(COLOR_END) || source.includes(COLOR_REF)) return source;
  return source
    .replace("void main()", `uniform float ${COLOR_REF};\n  void main()`)
    .replaceAll(COLOR_END, COLOR_FOLLOWS);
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
 * Does not re-initialise the source — the caller is expected to be mid-rebuild and to refresh once
 * at the end rather than once per source.
 *
 * @param {object} source
 * @param {PIXI.Polygon|null} polygon
 * @param {PIXI.Polygon[]|null} [holes]
 * @param {object|null} [bite] - What darkness took from it: {@link CLIP_BITE}
 * @returns {boolean} Whether the assignment changed anything
 */
export function assign(source, polygon, holes = null, bite = null) {
  // Identity only, and deliberately not compared against `source.shape`. An earlier version
  // filtered out a self-clip by testing `polygon !== source.shape`, which reads as a tidy
  // optimisation and is a feedback loop: re-initialising a source reallocates `shape`, so the test's
  // answer changes underneath a cached cell and the clip oscillates between the polygon and `null`,
  // restaging the source every frame forever.
  //
  // Whether a cell is a real clip is a fact about how `field()` built it, so `field()` states it —
  // `cell.clipped` — and the caller passes `null` when it is false.
  //
  // Holes by identity too: the field hands back the same array for an unchanged cell (§9.13's memo).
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
 * @see HIDDEN — the source stays in its collection so the model keeps seeing it, and
 * `testPoint` keeps answering; only the meshes are withheld.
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

    const Patched = class extends Base {
      static pf1LightingClipPatched = true;

      /** Darkness sources take one behaviour lights must not — see `_initialize`. */
      static pf1LightingDarkness = slot === "darknessSourceClass";

      /**
       * @inheritDoc
       * Widen a darkness source's fade band before core derives its border distance from it.
       *
       * @remarks
       * `PointDarknessSource._initialize` computes `borderDistance = radius / (radius + _padding)`
       * (`point-darkness-source.mjs:118`), and `_padding` is a class field fixed at construction, so
       * the fade is a constant number of pixels and a large disc gets a proportionally sharper rim.
       * Assigning here rather than in the constructor is what makes the setting live: `_initialize`
       * re-reads it on every source initialisation.
       *
       * Only real darkness sources. `_padding` means something else on a light source, and the
       * pooled fills bypass the machinery it feeds — their `_createShapes` returns early on
       * `directPolygon` and never builds the padded `_visualShape` the fade band lives in
       * (`render/pool.mjs`). Widening it there changes `borderDistance` with no padded shape to
       * spend it on: a fade eating into the fill rather than sitting outside it.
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
       * A getter, not a value, because it is a live setting: `_updateGeometry` reads
       * `this.constructor.EDGE_OFFSET` afresh each time it meshes (`point-effect-source.mjs:176`),
       * so a getter takes effect on the next source rebuild with nothing to invalidate.
       *
       * Foundry's own is `-8`, tuned small enough (§6.4) that a clipped light abutting a module
       * region read as a hard step (2026-08-23). Every soft-edged source inherits this, the pooled
       * synthetics included, which is the point: a `stack` clone has to feather at the same rate as
       * the light it stands in for.
       */
      static get EDGE_OFFSET() {
        return edgeOffset();
      }

      /**
       * @override
       * Render at a per-source lighting level when one has been assigned.
       *
       * @remarks
       * `_dimLightingLevel` and `_brightLightingLevel` read like instance properties but are taken
       * off `this.constructor` (`base-light-source.mjs:213-214`), so assigning them on a source does
       * nothing — a correction to DESIGN.md §6.2.3, which said to do exactly that. The override goes
       * one layer down instead, onto the uniforms those statics feed.
       *
       * Lets a darkness source darken a region by a specific amount rather than all the way to
       * black, which is what a darkness spell needs on a lit map: one step down from ambient, not
       * unlit.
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

        // §6.2.9. Both paths are kept and the corrections above are set either way: the absolute
        // one switches off with the takeover, leaving the relative one, which is Foundry's own
        // behaviour rather than a fallback to maintain.
        const tiers = this[TIERS];
        if (tiers && absolute()) applyAbsoluteZones(shader, tiers);
      }

      /**
       * @override
       * Force hard edges when this source is one piece of a split cell.
       *
       * @see HARD_EDGES — two halves that each fade at the cut leave a seam, and
       * overlapping them to hide it makes a bright line instead, because coloration
       * blends additively.
       */
      _initializeSoftEdges() {
        super._initializeSoftEdges();

        // Undo Foundry's complete-circle exemption for a clipped source, which §6.2.4's design
        // otherwise triggers by accident. `_initializeSoftEdges` tests `this.shape`, and `shape` is
        // deliberately left unclipped — the cut lives in `RENDER_SHAPE` and reaches only
        // `_updateGeometry`. So a light with a bite taken out of it still reports as a perfect
        // circle, Foundry disables soft edges on that basis, and the one boundary needing a feather
        // — the cut — never gets one.
        //
        // 2026-08-23: a darkness adjacent to a torch has a sharp border at scene darkness 1, where
        // the texture has no brightness step to feather and the visible edge is entirely the clipped
        // light's.
        //
        // Only the circle test is undone; the performance-mode and preview gates stand.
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
       * The darkness shader ignores lighting levels, rendering from `color` and `colorationAlpha`
       * (`point-darkness-source.mjs:206-213`). Alpha is therefore the only way to darken an area one
       * step rather than to black, which is what a darkness spell over lit ground needs.
       *
       * Applied here rather than by editing `data.alpha`, so the document's authored value stays
       * intact and nothing has to be restored when the renderer is switched off.
       */
      _updateDarknessUniforms() {
        super._updateDarknessUniforms?.();
        const u = this.layers?.darkness?.shader?.uniforms;
        if (!u) return;

        // Put back the vision mode's colour adjustment, which this shader skips by sampling
        // `canvas.primary.renderTexture` directly. See `render/desaturate.mjs`.
        //
        // Except when the source is only carrying an animation (§6.2.6). Desaturating is what
        // darkvision does to a darkness, and an animation-only source is not one — the ground under
        // it is at whatever tier the texture says, Normal included. Left in, a darkness reducing
        // Bright to Normal went grey for a darkvision observer purely because the GM had picked an
        // animation for it (2026-08-24).
        if ("saturation" in u) u.saturation = this[DARK_ANIMATION] ? 0 : currentSaturation();

        const strength = this[STRENGTH];
        if (strength === undefined) return;

        // Animation only: neutralise the darkening rather than reduce it.
        //
        // `finalColor *= mix(color, color * 0.33, darknessLevel) * colorationAlpha`
        // (`darkness-lighting.mjs:119`), where `finalColor` starts as the rendered scene and the
        // animation has already modified it. So the identity is white at alpha 1 — the source draws
        // the scene back exactly as it found it, animated.
        //
        // `strength` is the tint: 0 keeps the source out of the way entirely, 1 restores its
        // authored colour and the darkness with it. Interpolating the colour is what makes that a
        // dial; interpolating the alpha runs from authored to pitch black with no neutral in it.
        if (this[DARK_ANIMATION]) {
          // Read back what `super` just wrote rather than rebuilding from `data.color`: already the
          // resolved rgb, and a fresh array each call, so pulling it toward white cannot compound
          // frame over frame.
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
       * An animation's `darknessShader` supersedes the layer's `defaultShader`
       * (`rendered-effect-source.mjs:278`), so substituting a fixed class here would leave a GM who
       * picked Roiling Darkness with an unwrapped shader. Wrapping the result covers the default and
       * all four animated variants with one substitution.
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
       * @see HIDDEN — this is the only reliable way to stop a darkness source drawing.
       * Zeroing `colorationAlpha` leaves it visibly dark, so the shader must darken
       * through something else as well.
       *
       * @remarks
       * The second condition is blindsight, and withholding is the whole mechanism — see
       * `observerIgnoresDarkness`. Two attempts to neutralise the bubble inside the shader both
       * failed: what the surrounding ground looks like is painted by the vision source, and no term
       * available to a darkness shader reproduces it. Letting the ordinary pipeline draw the ground
       * is the only way to get the same answer as the ground next to it.
       *
       * `this` is passed since §4.5.3: the answer is per-source now that blindsight no longer
       * stands for the whole of a creature's vision, and a bubble beyond its reach must keep
       * drawing.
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
       * @see RENDER_SHAPE — `shape` also drives `testPoint` and the visibility mask, and
       * clipping it made lights invisible rather than merely unlit.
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

        // `applyConstraint` returns a new polygon and preserves `config` and `bounds`
        // (`source-polygon.mjs:222`), which the mesher needs. Never mutate in place: an earlier
        // version emptied a shape the model held a reference to, removing that suppressor from the
        // field and blanking all the others.
        this[RENDER_SHAPE] = base.applyConstraint(clip);
        // The holes need no constraint: the cell they were cut from lies inside the swept shape.
        this[RENDER_HOLES] = this[CLIP_HOLES]?.length ? this[CLIP_HOLES] : null;
      }

      /**
       * @override
       * Mesh the clipped polygon rather than `shape`.
       *
       * @remarks
       * Swapping the field around `super` rather than reimplementing the meshing keeps Foundry's own
       * maths — including `PointDarknessSource`'s padded variant — as the single source of truth for
       * how a source becomes geometry.
       */
      _updateGeometry() {
        const render = this[RENDER_SHAPE];
        // A cell with holes, drawn whole rather than cut into pieces (§6.2.1), real or synthetic; or
        // one a darkness cut, whose colour fades past the cut. The real source draws that fade for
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

    Object.defineProperty(Patched, "name", { value: `PF1LightingClipped${slot}` });
    CONFIG.Canvas[slot] = Patched;
  }
}

/* -------------------------------------------- */
/*  Walls, for darkness sweeps                  */
/* -------------------------------------------- */

let wallsPatched = false;

/**
 * Let a darkness source respect the *light* restriction of the walls it sweeps.
 *
 * @remarks
 * A core oversight, surfacing here because this module leans on darkness sources harder than core
 * does. Found 2026-08-26: darkness was blocked by windows and by open doors.
 *
 * `ClockwiseSweepPolygon#_testEdgeInclusion` decides whether an edge blocks by indexing the edge
 * with the polygon's own type (`clockwise-sweep.mjs:244`):
 *
 * ```js
 * if ( edge[type] === CONST.WALL_SENSE_TYPES.NONE ) return false;
 * ```
 *
 * That works for `sight`, `light`, `sound` and `move` — the four `WALL_RESTRICTION_TYPES`, and
 * `Edge` carries one property per restriction (`edges/edge.mjs:40-43`). `darkness` is not one of
 * them. It is a source type, `PointDarknessSource.sourceType`, and `Edge` has no such property, so
 * `edge.darkness` is `undefined`, which is not `NONE`, so every edge blocks every darkness source.
 *
 * The open door makes it unambiguous rather than a matter of taste. `Wall#createEdge` zeroes all
 * four restrictions on an open door (`placeables/wall.mjs:225`) — the edge remains, blocking
 * nothing. A darkness sweep asks for a fifth restriction that was never zeroed because it never
 * existed, and stops at the doorway.
 *
 * `applyThreshold` has the same shape one level down (`edges/edge.mjs:213-215`), reading
 * `this.threshold[sourceType]`, so a proximity or attenuation wall configured for light never
 * applies to darkness either.
 *
 * Both problems are one string used as two kinds of name, so the fix goes where the string is read
 * rather than where the data lives. `edgeTypes` is still computed from `"darkness"` before this
 * runs, and must stay that way: it is what makes a darkness sweep respect `light`-type edges at
 * `priority + 1` (`clockwise-sweep.mjs:132-134`), unrelated to wall restrictions.
 *
 * The alternative, a `darkness` accessor on `Edge.prototype` aliasing `light`, cannot reach
 * `threshold.darkness` — a plain per-instance object — so it would fix half the bug and leave the
 * half that is harder to notice.
 *
 * The semantic asserted is that darkness spreads like light, which is what a GM expects: a window
 * that lets light through lets a darkness through, and an open doorway stops neither.
 */
export function patchDarknessWalls() {
  if (wallsPatched) return;
  const Base = CONFIG.Canvas.polygonBackends?.darkness;
  if (!Base || Base.pf1LightingDarknessWalls) return;
  wallsPatched = true;

  const Patched = class extends Base {
    static pf1LightingDarknessWalls = true;

    /** @override */
    _testEdgeInclusion(edge, edgeTypes) {
      // Synchronous, restored in `finally`, confined to one call — the same idiom `patchVisibility`
      // and `umbra-mask` use for swapping a property around core's own method.
      const config = this.config;
      if (config?.type !== "darkness") return super._testEdgeInclusion(edge, edgeTypes);
      config.type = "light";
      try {
        return super._testEdgeInclusion(edge, edgeTypes);
      } finally {
        config.type = "darkness";
      }
    }
  };

  Object.defineProperty(Patched, "name", { value: "PF1LightingDarknessSweep" });
  CONFIG.Canvas.polygonBackends.darkness = Patched;
}
