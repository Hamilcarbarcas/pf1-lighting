/**
 * Painting the model's tiers into Foundry's darkness-level texture. DESIGN.md §7.0.
 *
 * Foundry has exactly one channel that takes a computed field directly:
 * `canvas.effects.illumination.darknessLevelMeshes`, a cached container rendered to a texture and
 * handed to every lighting *and vision* shader as `darknessLevelTexture`. That second word is why
 * this file exists. A region written here keeps its brightness through a vision source's paint, so
 * god's eye, *true seeing*, and see-in-darkness still show the map's light levels instead of
 * flattening them, which a light fill cannot do: `vision.sight` is not gated by `light.mask` and
 * revealing is the same act as brightening (§4.5.1).
 *
 * ## Two meshes per region, and they answer different questions
 *
 * Core's own "Adjust Darkness Level" behavior makes a pair, and so does this file
 * (`data/region-behaviors/adjust-darkness-level.mjs:68-85`):
 *
 * | Mesh | Container | Question |
 * | --- | --- | --- |
 * | `AdjustDarknessLevelRegionShader` | `illumination.darknessLevelMeshes` | how bright is this ground |
 * | `IlluminationDarknessLevelRegionShader` | `visibility.vision.light.global.meshes` | does global light reveal it |
 *
 * The second is created only where the answer is no. `#refreshDynamicIllumination`
 * (`groups/visibility.mjs:643-651`) walks that container and flips a mesh to `ERASE` when its
 * darkness level falls outside the global light's band, cutting the region out of what global
 * illumination reveals to a normal-sighted observer; darkvision (from `vision.sight`) is untouched.
 *
 * ## What this file draws, and what composites over it
 *
 * These meshes are the partition: one per merged ground region, opaque, flat, never overlapping.
 * Other passes composite on top; `render/darkness-shaders.mjs` owns the order:
 *
 * ```
 *   6      seam backstop            (retired; see backstopFor)
 *   4‥5    §3.4 spill gradients
 *   2‥3    these meshes             GROUND_SORT + level
 *   1      light contributions      MIN_COLOR: brightest wins
 *   0.5    ground halos             MIN_COLOR: only when the field blur is off
 *   0      clamps                   MAX_COLOR: darkest wins, drawn last
 * ```
 *
 * The whole container is blurred in one pass (§6.4.4, `render/texture-blur.mjs`). The only filter
 * on an individual mesh is the `il` half's (§6.4.5), where alpha is the quantity.
 *
 * The texture is cleared to `canvas.environment.darknessLevel`, which the ground covers except
 * under a light-restricting roof, where every ground mesh fails core's depth test; the sky covers
 * those pixels (§6.2.12, {@link skyRegion}).
 *
 * ## Duck-typing a Region
 *
 * `RegionMesh` wants a Region placeable; these are bare polygons. On a plain `PIXI.Geometry` it
 * takes bounds and hit tests from the vertex buffer itself, so the stub needs only three things
 * ({@link regionStub}). A missing one throws inside PIXI's render loop, once per frame.
 */

import { MODEL_MESH, MODULE_ID } from "../constants.mjs";
import {
  CLIPPER_SCALE,
  containsPoint,
  fromClipperPaths,
  groupRings,
  toClipperPath,
  union,
} from "../geometry.mjs";
import {
  BACKSTOP_SORT,
  GROUND_ELEVATION,
  GROUND_SORT,
  SKY_ELEVATION,
  SKY_SORT,
  classes,
} from "./darkness-shaders.mjs";
import { darknessTable } from "../model/tiers.mjs";
import * as gradient from "./gradient.mjs";
import { darknessFor } from "./levels.mjs";
import * as fieldBlur from "./texture-blur.mjs";
import { width as transitionWidth } from "./transition.mjs";

/**
 * `AdjustDarknessLevelRegionBehaviorType.MODES.OVERRIDE`: the level *is* the number, not a modifier
 * on the scene's.
 */
const MODE_OVERRIDE = 0;

/**
 * The modifier given to an erasing illumination mesh.
 *
 * @remarks
 * Core expresses "not lit by global light" as outside the global light's darkness band
 * (`visibility.mjs:646`). Its own test also sets `#needsContainment`, the fence filter that keeps
 * an `ERASE` blend inside the container, so the blend is set both ways ({@link syncBlend}).
 *
 * `-1` is below every band: `darkness.min` is an `AlphaField`, never negative
 * (`common/data/data.mjs:64`). The erasing shader writes `vec4(1.0)` and never reads the level.
 */
const ERASE_MODIFIER = -1;

/**
 * Modifier for a parked illumination mesh.
 *
 * @remarks
 * Zero, inside the default band: `#refreshDynamicIllumination` walks invisible children too, and a
 * parked mesh out of band would keep the fence filter on for nothing.
 */
const PARKED_MODIFIER = 0;

/** Pool of mesh pairs, reused across rebuilds. @type {object[]} */
const pool = [];
let used = 0;

/** Cells the level merge collapsed on the last paint. See {@link mergeByLevel}. */
let merged = 0;

/** Whether the last paint added a seam backstop. See {@link backstopFor}. */
let backstopped = false;

/** The level the last paint gave the sky, or null for none. See {@link skyRegion}. */
let skyLevel = null;

/* -------------------------------------------- */
/*  Ground softening (§6.4.2, §6.4.5)           */
/* -------------------------------------------- */

/**
 * Blur passes per axis for the retired ground blur, as core's darkness mesh
 * (`adjust-darkness-level.mjs:71`). Unused since §6.4.3.
 */
const BLUR_QUALITY = 2;

/*
 * A §3.4 spill band is not blurred: it is a gradient mesh (`render/gradient.mjs`, §7.0 step 5).
 */

/**
 * Detach any blur left on a ground mesh, and keep the one on its erase partner in step.
 *
 * @remarks
 * The ground blur is retired (§6.4.3): a mesh's alpha fade can soften a boundary between two
 * levels but never invent one between them, and §6.4.4 blurs the composited field instead.
 */
function syncFilter(entry) {
  const dl = entry.dl;
  if (dl && !dl._destroyed && dl.filters?.length) dl.filters = null;

  syncEraseFilter(entry);
}

/**
 * Soften the reveal boundary. DESIGN.md §6.4.5.
 *
 * @remarks
 * An erasing region's second mesh cuts it out of what global illumination reveals, in a container
 * the field blur cannot reach, so its edge stays hard wherever global light is brighter than Dim.
 * The mesh carries coverage (`vec4(1.0)`, blended `ERASE`), so a blurred rim is a partial reveal:
 * the one place blurring alpha is right rather than a stand-in for a gradient.
 *
 * Matched to the field blur's strength: the reveal and brightness boundaries are one edge.
 */
function syncEraseFilter(entry) {
  const mesh = entry.il;
  if (!mesh || mesh._destroyed) return;

  const strength = entry.erase && fieldBlur.isEnabled() ? transitionWidth() / 2 : 0;

  if (!(strength > 0)) {
    if (entry.eraseBlur) {
      canvas?.blurFilters?.delete(entry.eraseBlur);
      entry.eraseBlur = null;
    }
    if (mesh.filters?.length) mesh.filters = null;
    return;
  }

  if (!entry.eraseBlur) entry.eraseBlur = canvas.createBlurFilter(strength, 4);
  else if (entry.eraseBlur._configuredStrength !== strength) {
    entry.eraseBlur._configuredStrength = strength;
    canvas.addBlurFilter(entry.eraseBlur);
  }

  // Blend modes are split between mesh and filter at render time; see {@link erasingMeshClass}.
  if (mesh.filters?.[0] !== entry.eraseBlur) mesh.filters = [entry.eraseBlur];
}

/**
 * `RegionMesh` for the erasing half of a pair, correct under a blur. DESIGN.md §6.4.5.
 *
 * @remarks
 * A filtered mesh draws into a cleared temporary texture, and `ERASE` onto nothing is nothing, so a
 * blurred erase mesh erased nothing: global light revealed and explored every Dark region on a lit
 * scene. Inside the filter the mesh draws plain coverage; the filter composites with whatever core
 * assigned this refresh (`visibility.mjs:643-651`). Set per render, because core reassigns
 * `blendMode` on its own clock.
 */
function erasingMeshClass(RegionMesh) {
  if (erasing?.base === RegionMesh) return erasing.cls;
  erasing = { base: RegionMesh, cls: makeErasingMesh(RegionMesh) };
  return erasing.cls;
}

let erasing = null;

/** True while core commits fog; see {@link patchFogCommit}. */
let fogCommitting = false;

let fogPatched = false;

/**
 * Commit fog with the erase meshes unblurred. DESIGN.md §6.4.5.
 *
 * @remarks
 * Fog records any non-zero reveal as explored, so the blur's soft rim left an explored halo just
 * inside every erased region. Exploration takes the hard boundary; the screen keeps the soft one.
 */
export function patchFogCommit() {
  if (fogPatched) return;
  const proto = foundry.canvas.perception?.FogManager?.prototype;
  if (!proto?.commit) return;
  fogPatched = true;

  const original = proto.commit;
  proto.commit = function pf1LightingFogCommit(...args) {
    fogCommitting = true;
    try {
      return original.apply(this, args);
    } finally {
      fogCommitting = false;
    }
  };
}

function makeErasingMesh(RegionMesh) {
  return class PF1LightingErasingRegionMesh extends RegionMesh {
    /** @override */
    render(renderer) {
      if (!fogCommitting || !this.filters?.length) return super.render(renderer);
      // Unfiltered, `_render` below falls through and the mesh erases with core's own blend.
      const filters = this.filters;
      this.filters = null;
      try {
        super.render(renderer);
      } finally {
        this.filters = filters;
      }
    }

    /** @override */
    _render(renderer) {
      const filter = this.filters?.[0];
      if (!filter) return super._render(renderer);
      const blend = this.blendMode;
      // Read at filter pop, after this returns.
      filter.blendMode = blend;
      this.blendMode = PIXI.BLEND_MODES.NORMAL;
      try {
        super._render(renderer);
      } finally {
        this.blendMode = blend;
      }
    }
  };
}

/**
 * A cell's outer ring and holes as Clipper paths.
 *
 * @remarks
 * A near-twin of `paint.mjs`'s, kept separate to avoid coupling the umbra pass and the texture.
 */
function cellPaths(cell) {
  const paths = [toClipperPath(cell.polygon, CLIPPER_SCALE)];
  for (const hole of cell.holes ?? []) {
    const path = toClipperPath(hole, CLIPPER_SCALE);
    if (path.length >= 3) paths.push(path);
  }
  return paths;
}

/**
 * Union every cell that resolves to the same darkness level into one region.
 *
 * @remarks
 * Cells partition by treatment (§6.1), not brightness, so abutting cells can share a level: inside
 * an umbra a darkness disc stays its own `dark` cell while the ambient around it is cut to the same
 * Dark. One brightness is one region. Level, not tier: Dark and Supernatural Dark share a level
 * (`TIER_TO_DARKNESS`), the difference carried by the darkness source's overlay, and `erase`
 * derives from the level too.
 *
 * One Clipper union per distinct level (at most five); single-cell groups skip Clipper.
 *
 * @param {{polygon: PIXI.Polygon, holes?: PIXI.Polygon[], tier: number}[]} cells
 * @returns {{outer: PIXI.Polygon, holes: PIXI.Polygon[], level: number, erase: boolean}[]}
 */
function mergeByLevel(cells) {
  const groups = new Map();
  // §7.0 step 5: an unclamped spill band is its gradient mesh. A clamped one is a constant and paints
  // here, above the gradient, which saves re-cutting the gradient as a token moves.
  const skipSpill = gradient.isActive();
  for (const cell of cells) {
    if (skipSpill && cell.spill === true && cell.clamped !== true) continue;
    // Fewer than three points: earcut yields no triangles.
    if (!(cell?.polygon?.points?.length >= 6)) continue;
    if (cell.tier === undefined) continue;
    const { level, erase } = darknessFor(cell.tier);
    // Part of the key: a hard-edged and a feathered cell are two treatments.
    const hardEdge = cell.hardEdge === true;
    const key = `${level}|${hardEdge ? 1 : 0}`;
    let group = groups.get(key);
    if (!group) groups.set(key, (group = { level, erase, hardEdge, cells: [] }));
    group.cells.push(cell);
  }

  const out = [];
  for (const group of groups.values()) {
    const { level, erase, hardEdge } = group;

    if (group.cells.length === 1) {
      const cell = group.cells[0];
      out.push({ outer: cell.polygon, holes: cell.holes ?? [], level, erase, hardEdge });
      continue;
    }

    const paths = [];
    for (const cell of group.cells) paths.push(...cellPaths(cell));
    // `union` is `pftNonZero` over outers and opposite-wound holes: a hole survives unless filled.
    for (const ring of groupRings(fromClipperPaths(union(paths), CLIPPER_SCALE))) {
      out.push({ outer: ring.outer, holes: ring.holes, level, erase, hardEdge });
    }
  }
  return out;
}

/**
 * Every erasing region as one, for the illumination meshes only. DESIGN.md §6.4.5.
 *
 * @remarks
 * Two blurred erase meshes that abut each fade to half at the shared edge, and erasing half twice
 * leaves a quarter revealed: a lit ring around a darkness inside dark ground. Erase is binary, so the
 * regions union with no loss, and the blur then falls only on edges that border revealed ground.
 *
 * @param {{outer: PIXI.Polygon, holes: PIXI.Polygon[], level: number, erase: boolean}[]} regions
 * @returns {object[]} Erase-only regions
 */
function eraseUnion(regions) {
  const erasing = regions.filter((region) => region.erase);
  if (!erasing.length) return [];

  let rings;
  if (erasing.length === 1) rings = [{ outer: erasing[0].outer, holes: erasing[0].holes ?? [] }];
  else {
    const paths = [];
    for (const region of erasing) {
      paths.push(toClipperPath(region.outer, CLIPPER_SCALE));
      for (const hole of region.holes ?? []) {
        const path = toClipperPath(hole, CLIPPER_SCALE);
        if (path.length >= 3) paths.push(path);
      }
    }
    rings = groupRings(fromClipperPaths(union(paths), CLIPPER_SCALE));
  }

  // Not a claimant and never drawn into the texture; `level` only keeps the readouts honest.
  const level = Math.max(...erasing.map((region) => region.level));
  return rings.map(({ outer, holes }) => ({
    outer,
    holes: holes ?? [],
    level,
    erase: true,
    eraseOnly: true,
    hardEdge: false,
  }));
}

/**
 * A scene-wide region at the darkest level present, to sit under every seam. Retired.
 *
 * @remarks
 * It filled the seam two separately blurred meshes left between them. With the ground opaque to its
 * edges (§6.4.3) and covering the scene rect (§7.0 step 6) there is no seam, so this returns null;
 * the rest is kept for reading before a per-mesh filter returns. Never `erase`, never a claimant.
 *
 * @param {{level: number}[]} regions
 * @returns {object|null}
 */
function backstopFor(regions) {
  return null;
  // eslint-disable-next-line no-unreachable
  if (regions.length < 2) return null;
  // Every region hard-edged: nothing is blurred.
  if (regions.every((region) => region.hardEdge)) return null;

  let level = -Infinity;
  for (const region of regions) if (region.level > level) level = region.level;
  // One level: {@link mergeByLevel} has made it one region.
  if (regions.every((region) => region.level === level)) return null;

  const rect = canvas?.dimensions?.sceneRect;
  if (!rect) return null;

  return {
    outer: new PIXI.Polygon([
      rect.x, rect.y,
      rect.x + rect.width, rect.y,
      rect.x + rect.width, rect.y + rect.height,
      rect.x, rect.y + rect.height,
    ]),
    holes: [],
    level,
    erase: false,
    backstop: true,
    hardEdge: false,
  };
}

/**
 * The sky: a scene-wide region at the outdoor ambient tier, under everything. DESIGN.md §6.2.12.
 *
 * @remarks
 * What a light-restricting roof shows. Every other mesh in this texture claims {@link
 * GROUND_ELEVATION} and fails core's depth test under a roof, so without this the roof would read the
 * container's clear color: `canvas.environment.darknessLevel`, which is the scene's raw number, not
 * the tier the model quantized it to, and knows nothing of §4.4c.
 *
 * Not a claimant (see `apply`). It does carry `erase`: on a roof it stands in for
 * the outdoor `ambient` cell, and that cell cuts global light's reveal wherever it does. Its erase
 * mesh runs roof-only; `darkness-shaders`' `illumination` class says why it cannot be unbounded.
 *
 * @param {number|undefined} tier - The outdoor ambient tier, as the field's own `ambient` cell has it
 * @returns {object|null}
 */
function skyRegion(tier) {
  if (tier === undefined) return null;
  const rect = canvas?.dimensions?.sceneRect;
  if (!rect) return null;
  const { level, erase } = darknessFor(tier);
  return {
    outer: rect.toPolygon(),
    holes: [],
    level,
    erase,
    backstop: false,
    hardEdge: true,
    sky: true,
  };
}

/**
 * Detach and unregister an entry's blur filter.
 *
 * @remarks
 * `Canvas#blurFilters` is a `Set` the canvas walks on every zoom to rescale each member
 * (`board.mjs:1670`). Core clears it on teardown, but a pool dropped by {@link stale} would leave
 * filters in it with their meshes gone, holding GPU textures.
 */
function dropFilter(entry) {
  if (entry?.eraseBlur) {
    canvas?.blurFilters?.delete(entry.eraseBlur);
    if (entry.il && !entry.il._destroyed) entry.il.filters = null;
    entry.eraseBlur = null;
  }
  if (!entry?.blur) return;
  canvas?.blurFilters?.delete(entry.blur);
  if (entry.dl && !entry.dl._destroyed) entry.dl.filters = null;
  try {
    entry.blur.destroy();
  } catch {
    /* already gone with the renderer */
  }
  entry.blur = null;
}

/**
 * Re-sync every pooled mesh's filter and repaint the container.
 *
 * @remarks
 * Wired to the setting's `onChange` through `soften.setGroundRefresh`. Recomputes neither the field
 * nor any source: a `filters` assignment and a cached-container invalidation.
 */
export function refreshFilters() {
  if (!canvas?.ready) return 0;
  let touched = 0;
  for (const entry of pool) {
    if (entry.dl?._destroyed) continue;
    syncFilter(entry);
    touched++;
  }
  // The gradient meshes share the setting and the container: one refresh, no racing hooks.
  touched += gradient.refreshFilters();
  refresh();
  return touched;
}

/* -------------------------------------------- */
/*  Geometry                                    */
/* -------------------------------------------- */

/**
 * Everything `RegionMesh` and its shaders read off a Region, enumerated in one place.
 *
 * @remarks
 * Listed rather than discovered: a missing reader throws inside the render loop.
 *
 * | Property | Read by |
 * | --- | --- |
 * | `geometry` | ctor `refCount`, `_render` bind (`regions/mesh.mjs:26`, `:219-221`) |
 * | `document.elevation` | `AbstractDarknessLevelRegionShader#_preRender` (`adjust-darkness-level.mjs:59`) |
 * | `document.testPoint` | `EffectsCanvasGroup#getDarknessLevel` (`effects.mjs:394`) |
 *
 * `bounds` and `containsPoint` come from the geometry's buffers (`regions/mesh.mjs:237-263`), and
 * `_updateBuffers` is called only on a `RegionGeometry`. `testPoint` answers `false` while the entry
 * is parked, so `canvas.effects.getDarknessLevel()` never reports a mesh that is not drawing.
 */
function regionStub(entry) {
  // Even-odd across outer and holes: a point in an ambient cell's hole is inside a darkness.
  const inside = (point) =>
    entry.active && containsPoint(entry.rings, { x: point.x, y: point.y });

  return {
    geometry: entry.geometry,
    document: {
      testPoint: inside,

      // `_preRender` destructures it unguarded. A getter: a pooled entry is sky or ground per paint,
      // and only the sky may pass the roof test (§6.2.12).
      get elevation() {
        return entry.sky ? SKY_ELEVATION : GROUND_ELEVATION;
      },
    },
  };
}

/**
 * Triangulate a cell into the buffers `RegionGeometry` exposes, updating them in place.
 *
 * @remarks
 * `PIXI.utils.earcut(vertices, holeIndices, 2)` takes holes natively, so an `ambient` cell is one
 * outer ring with N holes and one mesh. Clipper's holes are already wound as earcut wants.
 *
 * Buffers are updated in place; PIXI grows the store as needed (`GeometrySystem#updateBuffers`).
 */
function setGeometry(entry, outer, holes) {
  let points = outer.points;
  let holeIndices = null;

  if (holes?.length) {
    points = Array.from(outer.points);
    holeIndices = [];
    for (const hole of holes) {
      if (!(hole?.points?.length >= 6)) continue;
      holeIndices.push(points.length / 2);
      for (const value of hole.points) points.push(value);
    }
    if (!holeIndices.length) holeIndices = null;
  }

  const indices = PIXI.utils.earcut(points, holeIndices, 2);

  entry.vertices = points.length / 2;
  entry.triangles = indices.length / 3;
  entry.holes = holeIndices?.length ?? 0;

  entry.geometry.getBuffer("aVertexPosition").update(new Float32Array(points));
  // Uint32 always: WebGL2 has 32-bit indices, and a changed width would need the geometry rebound.
  entry.geometry.getIndex().update(new Uint32Array(indices));

  entry.bounds.copyFrom(outer.getBounds());
  // `_calculateBounds` reads the vertex buffer, which PIXI has no way to know just changed.
  entry.dl._boundsID++;
  entry.il._boundsID++;
}

/* -------------------------------------------- */
/*  Pool                                        */
/* -------------------------------------------- */

function meshClass() {
  const regions = foundry.canvas.placeables?.regions ?? foundry.canvas.regions;
  return regions?.RegionMesh ?? null;
}

/**
 * Build one mesh pair and attach it to both containers.
 *
 * @returns {object|null} The pool entry, or `null` if the canvas cannot host it
 */
function create(index) {
  const RegionMesh = meshClass();
  const shaders = foundry.canvas.rendering?.shaders;
  const custom = classes();
  const dlContainer = canvas.effects?.illumination?.darknessLevelMeshes;
  const ilContainer = canvas.visibility?.vision?.light?.global?.meshes;
  if (!RegionMesh || !shaders || !custom || !dlContainer || !ilContainer) {
    console.error(`${MODULE_ID} | darkness texture: canvas is missing a required container.`);
    return null;
  }

  const geometry = new PIXI.Geometry();
  geometry.addAttribute(
    "aVertexPosition",
    new PIXI.Buffer(new Float32Array(0), false, false),
    2
  );
  geometry.addIndex(new PIXI.Buffer(new Uint32Array(0), false, true));
  // `RegionMesh` manages this and disposes the geometry when it reaches zero.
  geometry.refCount = 0;

  const entry = {
    active: false,
    // Outer first, then holes, as `containsPoint` and the geometry want.
    rings: [],
    level: null,
    erase: false,
    vertices: 0,
    triangles: 0,
    holes: 0,
    geometry,
    bounds: new PIXI.Rectangle(),
    /** The retired ground blur; never set now, cleared by {@link dropFilter}. */
    blur: null,
    /** Is this the scene-wide seam backstop rather than a region? {@link backstopFor} */
    backstop: false,
    /** Is this the sky, the one mesh that reaches a roof? {@link skyRegion} */
    sky: false,
    /** Is this boundary architecture rather than a light falloff? */
    hardEdge: false,
  };
  entry.stub = regionStub(entry);

  // Core's shader plus one getter: `SortableDarknessRegionShader` splits the sort key from the level.
  entry.dl = new RegionMesh(entry.stub, custom.sortable);
  // Core's erasing shader plus a roof-only switch the sky needs (§6.2.12); off, it is core's.
  const ErasingRegionMesh = erasingMeshClass(RegionMesh);
  entry.il = new ErasingRegionMesh(entry.stub, custom.illumination);
  entry.dl[MODEL_MESH] = true;
  entry.il[MODEL_MESH] = true;
  entry.dl.name = `${MODULE_ID}.dl.${index}`;
  entry.il.name = `${MODULE_ID}.il.${index}`;
  for (const mesh of [entry.dl, entry.il]) {
    mesh.shader.mode = MODE_OVERRIDE;
    mesh.visible = false;
  }
  syncFilter(entry);

  dlContainer.addChild(entry.dl);
  ilContainer.addChild(entry.il);
  pool.push(entry);
  return entry;
}

function take(index) {
  return pool[index] ?? create(index);
}

/**
 * Has the canvas replaced the containers this pool is attached to?
 *
 * @remarks
 * The layers are rebuilt on every scene draw, so a pool held across one points at meshes destroyed
 * with their parent. `canvasTearDown` normally clears it first, but hook order is not guaranteed
 * and the failure is silent: a pool of dead meshes paints nothing and reports itself healthy.
 * Checking the first entry is enough: they attach and detach together.
 */
function stale() {
  const first = pool[0];
  if (!first) return false;
  return (
    first.dl._destroyed === true ||
    first.dl.parent !== canvas.effects?.illumination?.darknessLevelMeshes
  );
}

/** Stop an entry contributing, without giving up its allocation. */
function park(entry) {
  entry.active = false;
  entry.rings = [];
  entry.level = null;
  entry.erase = false;
  // Per-entry state is cleared so `refreshFilters` never reads a parked entry's old role.
  entry.backstop = false;
  entry.sky = false;
  entry.eraseOnly = false;
  entry.hardEdge = false;
  entry.dl.visible = false;
  entry.il.visible = false;
  // Invisible is not enough: see {@link PARKED_MODIFIER}.
  entry.il.shader.modifier = PARKED_MODIFIER;
  entry.il.shader.roofOnly = false;
  syncBlend(entry.il);
}

/**
 * Core's band test (`visibility.mjs:643-651`), run as the level changes.
 *
 * @remarks
 * Core assigns the blend only inside a visibility refresh, but {@link refresh} marks the vision mask
 * dirty at once. A parked mesh, blended `MAX_COLOR`, reused as an eraser drew as a reveal of the
 * very area it cuts until core's next refresh, which a held step delays. §9.14.
 */
function syncBlend(mesh) {
  const band = canvas.environment?.globalLightSource?.data?.darkness;
  if (!band) return;
  const level = mesh.shader.darknessLevel;
  mesh.blendMode = (level < band.min) || (level > band.max) ? PIXI.BLEND_MODES.ERASE : PIXI.BLEND_MODES.MAX_COLOR;
}

/**
 * Debug switch: paint brightness but never cut global illumination's reveal.
 *
 * @remarks
 * An A/B for a hard rim on a darkness: if it softens with the erase off, the reveal boundary is the
 * cause. Not a setting: with this on, a darkness on a globally lit map stops being dark.
 */
let eraseDisabled = false;
/** The inputs of the last completed geometry pass. */
let lastPaint = null;

/** @param {boolean} disabled @returns {boolean} The flag now in force */
export function setEraseDisabled(disabled) {
  eraseDisabled = !!disabled;
  return eraseDisabled;
}

export const isEraseDisabled = () => eraseDisabled;

function apply(
  entry, outer, holes, level, erase, backstop = false, hardEdge = false, sky = false, eraseOnly = false
) {
  if (eraseDisabled) erase = false;
  entry.active = true;
  // Empty for the backstop, the sky, and an erase-only entry: `testPoint` answers from `rings`, and a
  // scene-wide claimant would answer `getDarknessLevel` where no cell covers the point.
  entry.rings = backstop || sky || eraseOnly ? [] : holes?.length ? [outer, ...holes] : [outer];
  entry.level = level;
  entry.erase = erase;
  entry.backstop = backstop;
  entry.sky = sky;
  entry.eraseOnly = eraseOnly;
  // Assigned unconditionally, like every per-entry flag of a pooled entry.
  entry.hardEdge = hardEdge;

  setGeometry(entry, outer, holes);

  // For an entry created before the field blur was on. After `erase`, which it reads.
  syncFilter(entry);

  // An erase-only entry carries the illumination mesh alone; see {@link eraseUnion}.
  entry.dl.visible = !eraseOnly;
  entry.dl.shader.modifier = level;
  // Draw order (`render/darkness-shaders.mjs`, §7.0 step 6), descending: the biggest draws first.
  entry.dl.shader.sortLevel = sky ? SKY_SORT : backstop ? BACKSTOP_SORT : GROUND_SORT + level;
  // `getDarknessLevel` reads the uniform, which `_preRender` writes only on draw (`effects.mjs:395`).
  entry.dl.shader.uniforms.darknessLevel = level;

  entry.il.visible = erase;
  entry.il.shader.modifier = erase ? ERASE_MODIFIER : PARKED_MODIFIER;
  // The sky erases on roofs only ({@link skyRegion}).
  entry.il.shader.roofOnly = sky;
  syncBlend(entry.il);
}

/* -------------------------------------------- */
/*  Public API                                  */
/* -------------------------------------------- */

/**
 * Paint a set of cells, replacing whatever was painted before.
 *
 * Cells are merged by resolved level first ({@link mergeByLevel}).
 *
 * @param {{polygon: PIXI.Polygon, holes?: PIXI.Polygon[], tier: number}[]} cells
 * @param {object} [options]
 * @param {number} [options.sky] - The outdoor ambient tier, for {@link skyRegion}
 * @returns {number} How many regions were painted
 */
export function paint(cells, { sky } = {}) {
  if (!canvas?.ready) return 0;
  if (stale()) {
    for (const entry of pool) dropFilter(entry);
    pool.length = 0;
    used = 0;
    lastPaint = null;
  }

  // §9.14: the same cells make the same geometry; an observer moving changes none of it.
  const context = `${sky}|${gradient.isActive()}|${eraseDisabled}|${JSON.stringify(darknessTable())}`;
  if (lastPaint && (lastPaint.context === context) && (lastPaint.cells.length === cells.length)
    && lastPaint.cells.every((cell, i) => cell === cells[i])) {
    refresh();
    return used;
  }
  lastPaint = { context, cells };

  const regions = mergeByLevel(cells);
  merged = cells.length - regions.length;

  // Ground regions paint brightness only; the erase goes on as one union (§6.4.5).
  const erased = eraseUnion(regions);
  for (const region of regions) region.erase = false;
  regions.push(...erased);

  // Retired: null ({@link backstopFor}).
  const backstop = backstopFor(regions);
  if (backstop) regions.push(backstop);
  backstopped = !!backstop;

  const skyward = skyRegion(sky);
  if (skyward) regions.push(skyward);
  skyLevel = skyward?.level ?? null;

  let index = 0;
  for (const region of regions) {
    const entry = take(index);
    if (!entry) break;
    apply(
      entry,
      region.outer,
      region.holes,
      region.level,
      region.erase,
      region.backstop,
      region.hardEdge,
      region.sky === true,
      region.eraseOnly === true
    );
    index++;
  }

  for (let i = index; i < pool.length; i++) park(pool[i]);
  used = index;

  refresh();
  return used;
}

/** Park every mesh, handing the scene back to its own darkness level. */
export function clear() {
  lastPaint = null;
  if (!used && !pool.length) return;
  for (const entry of pool) park(entry);
  used = 0;
  merged = 0;
  backstopped = false;
  skyLevel = null;
  refresh();
}

/**
 * Ask the container to re-render and re-sort.
 *
 * @remarks
 * `force`: `hasDynamicDarknessLevel` is a child count, and pooled children stay attached. It also
 * marks the vision mask dirty under global light, carrying an `ERASE` change through.
 *
 * Not a `canvas.perception.update`: the renderer makes one per rebuild, and a second here
 * self-triggers rebuilds (`renderer.rebuild`).
 */
function refresh() {
  canvas.effects?.illumination?.invalidateDarknessLevelContainer(true);
}

/**
 * Destroy every mesh. Scene teardown only.
 *
 * @remarks
 * Guarded: the containers are rebuilt on every scene change, so the meshes may already be gone.
 * Dropping the references is what matters.
 */
export function dispose() {
  lastPaint = null;
  for (const entry of pool) {
    dropFilter(entry);
    for (const mesh of [entry.dl, entry.il]) {
      if (!mesh || mesh._destroyed) continue;
      try {
        mesh.destroy();
      } catch {
        /* the container went first */
      }
    }
  }
  pool.length = 0;
  used = 0;
}

/**
 * Which pooled mesh claims a point, and what the rendered texture actually says there.
 *
 * @remarks
 * `canvas.effects.getDarknessLevel` ring-tests each mesh's polygon and returns a uniform; shaders
 * sample `darknessLevelTexture`, the polygon after earcut, rasterization, and the sort. A mesh that
 * failed to triangulate or never rendered answers the first and not the second.
 *
 * `pixel` costs a GPU→CPU readback: console only.
 *
 * @param {number} [x]
 * @param {number} [y]
 */
export function meshAt(x, y) {
  if (!canvas?.ready) return null;
  const point = x === undefined ? canvas.mousePosition : { x, y };

  const claims = pool
    .filter((entry) => entry.active && containsPoint(entry.rings, point))
    .map((entry) => ({
      name: entry.dl.name,
      level: entry.level,
      erase: entry.erase,
      rings: entry.rings.length,
      holes: entry.holes,
      vertices: entry.vertices,
      // Zero with the point inside: the mesh claims ground it never paints.
      triangles: entry.triangles,
      visible: entry.dl.visible,
      inBounds: entry.bounds.contains(point.x, point.y),
    }));

  let pixel = null;
  try {
    const texture = canvas.effects.illumination.renderTexture;
    const screen = canvas.stage.worldTransform.apply({ x: point.x, y: point.y });
    const frame = new PIXI.Rectangle(Math.round(screen.x), Math.round(screen.y), 1, 1);
    pixel = canvas.app.renderer.extract.pixels(texture, frame)?.[0] / 255;
  } catch (error) {
    console.error(`${MODULE_ID} | texture readback failed`, error);
  }

  const report = {
    point: { x: Math.round(point.x), y: Math.round(point.y) },
    // What the meshes claim.
    claims,
    // What the JS query answers (`effects.mjs:391-396`).
    queried: canvas.effects.getDarknessLevel({ x: point.x, y: point.y, elevation: GROUND_ELEVATION.top }),
    // What the shaders actually sample. Disagreeing with `queried` is the finding.
    pixel,
    sceneDarkness: canvas.environment?.darknessLevel ?? null,
  };
  console.error(`${MODULE_ID} | mesh at`, report);
  return report;
}

/**
 * Read the texture along a horizontal line through the cursor. The boundary discriminator.
 *
 * @remarks
 * Is a hard-looking edge in the brightness field, or drawn over it? Every layer that can put a visible edge on screen is either in this texture or not:
 *
 * | In it, softened by §6.4.4's field blur | Not in it |
 * | --- | --- |
 * | ground cells, spill, light zones, halos, clamps | a light's coloration mesh |
 * | | a darkness source's own disc and rim |
 * | | the visibility mask, binary by nature |
 * | | the `il` erase meshes, which §6.4.5 blurs separately |
 *
 * Hover the edge, call this, read `biggestStep`. A ramp means the field is smooth and the hard edge
 * belongs to the right-hand column. A step means the blur is not reaching that boundary.
 *
 * One `extract.pixels` call for the whole strip: each readback is a GPU→CPU stall.
 *
 * @param {number} [length=200] - Width of the transect in screen pixels, centered on the cursor
 * @param {number} [samples=21]
 */
export function transect(length = 200, samples = 21) {
  if (!canvas?.ready) return null;
  const point = canvas.mousePosition;
  const screen = canvas.stage.worldTransform.apply({ x: point.x, y: point.y });
  const width = Math.max(2, Math.round(length));
  const x0 = Math.round(screen.x - width / 2);
  const y = Math.round(screen.y);

  let strip = null;
  try {
    const texture = canvas.effects.illumination.renderTexture;
    strip = canvas.app.renderer.extract.pixels(texture, new PIXI.Rectangle(x0, y, width, 1));
  } catch (error) {
    console.error(`${MODULE_ID} | transect readback failed`, error);
    return null;
  }

  const stride = Math.max(1, Math.floor(width / (samples - 1)));
  const values = [];
  for (let i = 0; i < width; i += stride) values.push(+(strip[i * 4] / 255).toFixed(3));

  let biggest = 0;
  for (let i = 1; i < values.length; i++) {
    biggest = Math.max(biggest, Math.abs(values[i] - values[i - 1]));
  }

  const report = {
    at: { x: Math.round(point.x), y: Math.round(point.y) },
    screenPixels: width,
    values,
    // A field blurred over `transitionWidth` cannot jump far between neighboring samples.
    biggestStep: +biggest.toFixed(3),
  };
  console.error(`${MODULE_ID} | transect`, report);
  return report;
}

/**
 * Debug readout.
 *
 * @remarks
 * Reports the sample alongside the pool: only what the texture carries reaches a shader.
 */
export function status(x, y) {
  const point =
    x === undefined ? (canvas?.mousePosition ?? { x: 0, y: 0 }) : { x, y };

  const report = {
    painted: used,
    // Cells the level merge collapsed; inside an umbra, normally several.
    merged,
    // Always false: the backstop is retired.
    backstopped,
    // §6.2.12: what a light-restricting roof reads. Null means no sky was painted, and a roof then
    // shows the container's clear color rather than the outdoor tier.
    sky: skyLevel,
    pooled: pool.length,
    erasing: pool.filter((e) => e.active && e.erase).length,
    levels: pool.filter((e) => e.active).map((e) => e.level),
    // Above zero: the ambient complement is one mesh with holes.
    holes: pool.reduce((sum, e) => sum + (e.active ? e.holes : 0), 0),
    triangles: pool.reduce((sum, e) => sum + (e.active ? e.triangles : 0), 0),
    // Zero: the ground's softening is the container blur, reported by `render.blur()`.
    blurred: pool.filter((e) => e.active && e.dl?.filters?.length).length,
    // §6.4.5: should equal `erasing` while the field blur is on.
    eraseBlurred: pool.filter((e) => e.active && e.il?.filters?.length).length,
    blurStrength: pool.find((e) => e.blur)?.blur?.blur ?? null,
    stageScale: canvas?.stage?.scale?.x ?? null,
    blurRegistered: canvas?.blurFilters?.size ?? null,
    dlChildren: canvas?.effects?.illumination?.darknessLevelMeshes?.children?.length ?? null,
    ilChildren: canvas?.visibility?.vision?.light?.global?.meshes?.children?.length ?? null,
    sceneDarkness: canvas?.environment?.darknessLevel ?? null,
    // What Foundry reports at the point.
    sampled: canvas?.ready
      ? canvas.effects.getDarknessLevel({ x: point.x, y: point.y, elevation: GROUND_ELEVATION.top })
      : null,
  };
  console.error(`${MODULE_ID} | darkness texture`, report);
  return report;
}

/* -------------------------------------------- */
/*  Layer bisection                             */
/* -------------------------------------------- */

/** What {@link isolate} has switched off, so it can be switched back on. @type {Map<string, object>} */
const hidden = new Map();

/**
 * The layers that can draw an edge this texture does not contain.
 *
 * @remarks
 * Resolved lazily: each is rebuilt on a scene draw.
 */
const LAYERS = {
  // A light's color, clipped to its cell by `RENDER_SHAPE` and feathered by `edgeSoftness`, much
  // smaller than `transitionWidth`.
  coloration: () => canvas?.effects?.coloration,
  // A `PointDarknessSource`'s own disc, Supernatural Dark only (§6.4.1); rim `darknessPadding`.
  darkness: () => canvas?.effects?.darkness,
  // Light *illumination* meshes, inert under §7.0 step 6: a line vanishing with these hidden means
  // the withholding is not working.
  lights: () => canvas?.effects?.illumination?.lights,
  // The vision mask and fog, binary by nature; §6.4.5 softens the reveal boundary inside.
  visibility: () => canvas?.visibility,
};

/**
 * Hide one rendering layer, to find which one owns a visible edge.
 *
 * @remarks
 * For when `transect` shows a smooth field and the line remains. Visual and reversible: nothing is
 * recomputed.
 *
 * @param {string|null} [layer] - A key of {@link LAYERS}; `null` or omitted restores everything
 * @returns {object} What is hidden now
 */
export function isolate(layer = null) {
  if (!layer) {
    for (const [, target] of hidden) target.visible = true;
    hidden.clear();
  } else {
    const target = LAYERS[layer]?.();
    if (!target) {
      console.error(
        `${MODULE_ID} | no such layer "${layer}". Try: ${Object.keys(LAYERS).join(", ")}`
      );
    } else if (hidden.has(layer)) {
      target.visible = true;
      hidden.delete(layer);
    } else {
      target.visible = false;
      hidden.set(layer, target);
    }
  }

  const report = { hidden: [...hidden.keys()], available: Object.keys(LAYERS) };
  console.error(`${MODULE_ID} | layers`, report);
  return report;
}
