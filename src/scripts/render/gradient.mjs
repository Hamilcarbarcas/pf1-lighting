/**
 * Interpolated ramp meshes over the ground partition. DESIGN.md §7.0 step 5.
 *
 * The level is a per-vertex attribute, so the rasterizer draws a gradient with no filter: a whole
 * falloff is one mesh and one draw. Four producers, one buffer layout, one shader:
 *
 * | `kind` | Producer | Blend | What it is |
 * | --- | --- | --- | --- |
 * | *(none)* | `model/spill.mjs` | normal | §3.4's window falloffs |
 * | `light` | `render/light-ramps.mjs` | `MIN_COLOR` | a light's zones (§7.0 step 6) |
 * | `halo` | `render/halo.mjs` | `MIN_COLOR` | ground boundaries, when the field blur is off |
 * | `clamp` | `render/paint.mjs` | `MAX_COLOR` | umbra and unseen ground |
 *
 * Spill carries a distance per vertex, mapped here (its mapping is a slider); the rest carry
 * finished levels. No mesh here is blurred (§6.4.4).
 */

import { MODULE_ID } from "../constants.mjs";
import { containsPoint } from "../geometry.mjs";
import { MODEL_MESH } from "../constants.mjs";
import { stepTier } from "../model/tiers.mjs";
import * as spill from "../model/spill.mjs";
import { GRADIENT_SORT, GROUND_ELEVATION, classes, elevationBand } from "./darkness-shaders.mjs";
import * as lightRamps from "./light-ramps.mjs";
import { levelAtDistance, width as transitionWidth } from "./transition.mjs";
import { darknessFor } from "./levels.mjs";

/* -------------------------------------------- */
/*  The profile                                 */
/* -------------------------------------------- */

/**
 * The level at a distance out from §3.4's lit wedge, through the shared profile (§6.4.3). The wedge
 * zone runs to `-Infinity`, centering its transition on its boundary.
 *
 * @param {number} d - Distance out from the wedge, scene pixels
 * @param {number[]} levels - `levels[k]` is band `k`'s darkness level; `levels[0]` is the wedge
 * @param {number} band - Band width, scene pixels
 */
function levelAt(d, levels, band) {
  const zones = [{ r0: -Infinity, r1: 0, level: levels[0] }];
  for (let k = 1; k < levels.length; k++) {
    zones.push({ r0: (k - 1) * band, r1: k * band, level: levels[k] });
  }
  return levelAtDistance(d, zones);
}

/** `levels[k]` for one ramp: the tier ladder §3.4 walks down from the spill tier. */
function ladderFor(ramp) {
  const out = [];
  for (let k = 0; k <= ramp.steps; k++) out.push(darknessFor(stepTier(ramp.spillTier, -k)).level);
  return out;
}

/* -------------------------------------------- */
/*  Pool                                        */
/* -------------------------------------------- */

/** @type {object[]} */
const pool = [];
let used = 0;
let lastVersion = null;
let lastProfile = null;
/** How many extra meshes the last sync drew; see {@link sync}. */
let lastExtra = 0;
let lastStats = null;

/**
 * Everything `RegionMesh` and the gradient shader read off a Region, as in
 * `darkness-texture.regionStub`, except `testPoint` uses the ramp's outline and `elevation` is per
 * ramp (§6.2.12).
 */
function regionStub(entry) {
  const inside = (point) =>
    entry.active && containsPoint(entry.outline, { x: point.x, y: point.y });

  return {
    geometry: entry.geometry,
    document: {
      testPoint: inside,
      get elevation() {
        return entry.elevation;
      },
    },
  };
}

function create(index) {
  const RegionMesh = foundry.canvas.placeables?.regions?.RegionMesh;
  const shaders = classes();
  const container = canvas.effects?.illumination?.darknessLevelMeshes;
  if (!RegionMesh || !shaders || !container) {
    console.error(`${MODULE_ID} | gradient: canvas is missing a required container.`);
    return null;
  }

  const geometry = new PIXI.Geometry();
  geometry.addAttribute("aVertexPosition", new PIXI.Buffer(new Float32Array(0), false, false), 2);
  // PIXI binds attributes by name, so this and the program's declaration are all it takes.
  geometry.addAttribute("aLevel", new PIXI.Buffer(new Float32Array(0), false, false), 1);
  geometry.addIndex(new PIXI.Buffer(new Uint32Array(0), false, true));
  geometry.refCount = 0;

  const entry = {
    active: false,
    id: null,
    geometry,
    bounds: new PIXI.Rectangle(),
    outline: [],
    vertices: 0,
    triangles: 0,
    blur: null,
    /** `"light"`, `"clamp"`, or undefined for a §3.4 ground ramp. */
    kind: undefined,
    /** The band core's roof test reads. {@link apply} */
    elevation: GROUND_ELEVATION,
  };
  entry.stub = regionStub(entry);
  entry.mesh = new RegionMesh(entry.stub, shaders.gradient);
  entry.mesh[MODEL_MESH] = true;
  entry.mesh.name = `${MODULE_ID}.gradient.${index}`;
  entry.mesh.visible = false;

  container.addChild(entry.mesh);
  pool.push(entry);
  return entry;
}

/** Detach any filter from the mesh. */
function syncFilter(entry) {
  // Never blurred (§6.4.3): each carries its own transition, and on a `MIN` mesh a blur's rim
  // fades to zero, the brightest value, ringing every light in white.
  const mesh = entry.mesh;
  if (mesh && !mesh._destroyed && mesh.filters?.length) mesh.filters = null;
}

function dropFilter(entry) {
  if (!entry?.blur) return;
  canvas?.blurFilters?.delete(entry.blur);
  if (entry.mesh && !entry.mesh._destroyed) entry.mesh.filters = null;
  try {
    entry.blur.destroy();
  } catch {
    /* already gone with the renderer */
  }
  entry.blur = null;
}

function park(entry) {
  entry.ramp = null;
  entry.active = false;
  entry.id = null;
  entry.kind = undefined;
  entry.elevation = GROUND_ELEVATION;
  entry.outline = [];
  entry.mesh.visible = false;
}

/** Put a ramp's levels into the attribute buffer: mapped from distances, or as given. */
function uploadLevels(entry, ramp) {
  if (ramp.levels) {
    entry.geometry.getBuffer("aLevel").update(ramp.levels);
    entry.mesh.shader.nominal = ramp.nominal ?? ramp.levels[0] ?? 0;
    entry.mesh.shader.sortLevel = ramp.sortLevel ?? GRADIENT_SORT;
    return;
  }

  const levels = ladderFor(ramp);
  const band = ramp.band || 1;
  const dists = ramp.dists;
  const out = new Float32Array(dists.length);
  for (let i = 0; i < dists.length; i++) out[i] = levelAt(dists[i], levels, band);
  entry.geometry.getBuffer("aLevel").update(out);

  // What `getDarknessLevel` reports inside this mesh: the ladder's midpoint, an approximation.
  entry.mesh.shader.nominal = levels[Math.floor(levels.length / 2)] ?? levels[0];
  // Brighter ramps sort later: §3.4's `AT_LEAST` rule as a draw order.
  entry.mesh.shader.sortLevel = GRADIENT_SORT + levels[0];
}

function apply(entry, ramp, profile, force) {
  // §9.14: the buffers already hold this ramp.
  if (!force && entry.active && (entry.ramp === ramp) && (entry.profile === profile)) return;
  entry.ramp = ramp;
  entry.profile = profile;
  entry.active = true;
  entry.id = ramp.id;
  // Assigned unconditionally: a pooled entry would keep its last treatment.
  entry.kind = ramp.kind;
  // §6.2.12: a light ramp at its source's elevation; the rest at ground (§3.6).
  entry.elevation = elevationBand(ramp.elevation);
  entry.outline = ramp.outline ?? [];
  entry.vertices = ramp.vertices.length / 2;
  entry.triangles = ramp.triangles;

  entry.geometry.getBuffer("aVertexPosition").update(ramp.vertices);
  entry.geometry.getIndex().update(ramp.indices);
  uploadLevels(entry, ramp);

  entry.bounds.copyFrom(ramp.bounds);
  // `_calculateBounds` reads `region.bounds`, which PIXI cannot see change.
  entry.mesh._boundsID++;

  // The blend mode plus the sort ladder in `render/darkness-shaders.mjs` is the whole composition
  // rule (§7.0 step 6).
  const blend = ramp.blendMode ? PIXI.BLEND_MODES[ramp.blendMode] : PIXI.BLEND_MODES.NORMAL;
  entry.mesh.blendMode = blend ?? PIXI.BLEND_MODES.NORMAL;

  syncFilter(entry);
  entry.mesh.visible = true;
}

/* -------------------------------------------- */
/*  Public API                                  */
/* -------------------------------------------- */

/** Have the containers been replaced underneath? As `darkness-texture.stale`. */
function stale() {
  const first = pool[0];
  if (!first) return false;
  return (
    first.mesh._destroyed === true ||
    first.mesh.parent !== canvas.effects?.illumination?.darknessLevelMeshes
  );
}

/**
 * Is a §3.4 spill falloff currently drawn as a gradient? `darkness-texture.paint` asks before
 * skipping a spill cell's flat bands. Spill entries only.
 */
export const isActive = () => pool.some((entry) => entry.active && !entry.kind);

/**
 * Bring the gradient meshes into line with `spill.ramps()` and the caller's `extra` ramps. The
 * spill half is gated on `spill.version()` and the profile.
 *
 * @param {object} [options]
 * @param {boolean} [options.force]
 * @returns {number} How many ramps are drawn
 */
export function sync(extra = [], { force = false } = {}) {
  if (!canvas?.ready) return 0;

  if (stale()) {
    for (const entry of pool) dropFilter(entry);
    pool.length = 0;
    used = 0;
    lastVersion = null;
  }

  // §3.4's falloffs, plus the caller's light and clamp ramps (built from `render/paint.mjs`'s cells).
  const ramps = [...(spill.isEnabled() ? spill.ramps() : []), ...extra];

  // Only the spill half is gated; `extra` is gated by its caller (`paint.repaint`).
  const profile = `${transitionWidth()}|${spill.ramps().length ? ladderFor(spill.ramps()[0]).join(",") : ""}`;
  // Skipped only when the last call had no extra meshes either: going from some to none parks them.
  if (!force && !extra.length && !lastExtra && lastVersion === spill.version() && lastProfile === profile) {
    return used;
  }
  lastVersion = spill.version();
  lastProfile = profile;
  lastExtra = extra.length;

  const t0 = performance.now();

  let index = 0;
  for (const ramp of ramps) {
    const entry = pool[index] ?? create(index);
    if (!entry) break;
    apply(entry, ramp, profile, force);
    index++;
  }
  for (let i = index; i < pool.length; i++) park(pool[i]);
  used = index;

  lastStats = {
    ramps: used,
    // Per kind. `lights: 0` with torches: step 6 off or every light at ground. `clamps: 0` with an
    // observer looking through a wall: the fog guard is not running.
    spill: pool.filter((e) => e.active && !e.kind).length,
    lights: pool.filter((e) => e.active && e.kind === "light").length,
    clamps: pool.filter((e) => e.active && e.kind === "clamp").length,
    pooled: pool.length,
    vertices: pool.reduce((n, e) => n + (e.active ? e.vertices : 0), 0),
    triangles: pool.reduce((n, e) => n + (e.active ? e.triangles : 0), 0),
    transitionWidth: transitionWidth(),
    // §7.0 step 6's cache: `builds` should stay flat while a token is dragged.
    light: lightRamps.stats(),
    ms: Math.round((performance.now() - t0) * 100) / 100,
  };
  return used;
}

/** Re-map every drawn ramp's levels without touching its geometry, for the tier table. */
export function remap() {
  if (!canvas?.ready || !used) return 0;
  const ramps = spill.ramps();
  let touched = 0;
  for (const ramp of ramps) {
    const entry = pool.find((e) => e.active && e.id === ramp.id);
    if (!entry) continue;
    uploadLevels(entry, ramp);
    touched++;
  }
  return touched;
}

/** Re-sync every filter. */
export function refreshFilters() {
  let touched = 0;
  for (const entry of pool) {
    if (entry.mesh?._destroyed) continue;
    syncFilter(entry);
    touched++;
  }
  return touched;
}

/** Park every mesh. */
export function clear() {
  if (!used && !pool.length) return;
  for (const entry of pool) park(entry);
  used = 0;
  lastVersion = null;
  lastProfile = null;
}

function refresh() {
  canvas?.effects?.illumination?.invalidateDarknessLevelContainer(true);
}

/** Destroy every mesh. Scene teardown only, guarded as `darkness-texture.dispose`. */
export function dispose() {
  for (const entry of pool) {
    dropFilter(entry);
    if (!entry.mesh || entry.mesh._destroyed) continue;
    try {
      entry.mesh.destroy();
    } catch {
      /* the container went first */
    }
  }
  pool.length = 0;
  used = 0;
  lastVersion = null;
  lastProfile = null;
}

/**
 * Debug readout. `ramps` with zero `triangles` is a failed triangulation. `sampled` is the texture
 * at the cursor, the only proof a shader ran.
 */
export function stats() {
  const report = {
    enabled: spill.isEnabled(),
    ...(lastStats ?? { note: "no sync has run" }),
    // The sort ladder as it reached the meshes (`render/darkness-shaders.mjs`).
    sortLevels: pool.filter((e) => e.active).map((e) => +e.mesh.shader.sortLevel.toFixed(3)),
    blurred: pool.filter((e) => e.active && e.mesh?.filters?.length).length,
    dlChildren: canvas?.effects?.illumination?.darknessLevelMeshes?.children?.length ?? null,
  };
  console.error(`${MODULE_ID} | spill gradient`, report);
  return report;
}
