/**
 * What the darkness-level texture should say, for this observer. DESIGN.md §4.3, §7.0.
 *
 * `field()` is god's eye; umbra is a property of the path between an observer and a point (§4.3).
 * This file clamps the field's ground cells where the observer looks through a darkness or cannot
 * see, and hands them to the painter.
 *
 * Its own clock: the renderer rebuilds sources when the scene changes (source construction being
 * the dominant cost, §9.5), and this repaints when the scene or the point of view changes. Nothing
 * here constructs a source.
 *
 * Clamps are `MAX_COLOR` meshes composited over the finished picture ({@link clampRamps}): darkest
 * wins, nothing between two points can make the far one brighter (§4.3). The older cut into the
 * cells, {@link applyShadows}, sits behind `softClamps` (off by default).
 *
 * Several observers (§5.3) take `max` over observers, which is exact here:
 *
 * ```
 * { p : max_o clamp_o(p) <= C }  ==  ∩_o { p : clamp_o(p) <= C }
 * ```
 *
 * An observer with no umbra lifts every clamp.
 */

import { MODULE_ID, SETTING_RENDER } from "../constants.mjs";
import { flag } from "../settings-cache.mjs";
import {
  CLIPPER_SCALE,
  difference,
  fromClipperPaths,
  groupRings,
  intersection,
  outsideRange,
  splitRings,
  toClipperPath,
  union,
} from "../geometry.mjs";
import { TIER, tierOf } from "../model/tiers.mjs";
import * as field from "../model/field.mjs";
import { lowLightActive, lowLightAmbient } from "../model/registry.mjs";
import * as umbra from "../vision/umbra.mjs";
import * as withheld from "../withheld.mjs";
import * as revealed from "../revealed.mjs";
import { lightShows as obstructedLightShows } from "./obstructed.mjs";
import * as ambientTakeover from "./ambient.mjs";
import * as darknessTexture from "./darkness-texture.mjs";
import { CLAMP_SORT } from "./darkness-shaders.mjs";
import * as gradient from "./gradient.mjs";
import * as halo from "./halo.mjs";
import { darknessFor } from "./levels.mjs";
import { width as transitionWidth } from "./transition.mjs";
import * as lightRamps from "./light-ramps.mjs";
import * as fieldBlur from "./texture-blur.mjs";
import * as motion from "../vision/motion.mjs";

let signature = null;
let lastStats = null;
/**
 * The field object the last completed pass painted from.
 *
 * @remarks
 * Whether the ground's input changed, which {@link signature} cannot say.
 *
 * @type {object|null}
 */
let lastPaintedField = null;
/**
 * Which branch {@link shadowRegions} took last: `"unseen"` for the two-op closed form,
 * `"general"` for the per-observer fold. See {@link unseenOnly}.
 *
 * @type {"unseen"|"general"|null}
 */
let lastShadowPath = null;
/** The cells handed to the painter last time, for `ui/cell-overlay.levels`. @type {object[]|null} */
let lastCellList = null;
/** The composited ramps from the same pass: lights, halos, and clamps. @type {object[]} */
let lastRampList = [];

/**
 * Announced after every repaint, so the debug overlay can follow without polling.
 *
 * A hook, as `levels.TABLE_CHANGED_HOOK`: `ui/cell-overlay.mjs` imports this file.
 */
export const PAINTED_HOOK = `${MODULE_ID}.painted`;
let scheduled = false;

export const SETTING_HIDE_UNSEEN = "hideUnseenGround";
export const SETTING_SOFT_CLAMPS = "softClamps";

/**
 * Are the umbra and vision clamps composited as ramps, or cut into the ground cells?
 *
 * @remarks
 * Not both: `MAX` over the hard cut is the cut. On is §6.4.3's picture; off is §4.3.1's.
 */
export function softClamps() {
  // Cached.
  return flag(SETTING_SOFT_CLAMPS, true);
}

/** Is unseen ground drawn dark? See {@link unseenRegionFor}. */
export function hideUnseen() {
  // Cached.
  return flag(SETTING_HIDE_UNSEEN, true);
}

export function registerSettings() {
  game.settings.register(MODULE_ID, SETTING_HIDE_UNSEEN, {
    name: "Unseen ground is drawn dark",
    hint:
      "Treats a wall the way a darkness is already treated: ground the viewer cannot see is " +
      "drawn at Dark rather than at whatever the model says is there. Without it, a darkness " +
      "spell or an umbra stays visible through fog, because Foundry renders unseen ground from " +
      "the same texture this module writes its light levels into. Affects drawing only — what a " +
      "creature can see is unchanged.",
    scope: "world",
    // Console only.
    config: false,
    type: Boolean,
    default: true,
    onChange: () => repaint({ force: true }),
  });

  game.settings.register(MODULE_ID, SETTING_SOFT_CLAMPS, {
    name: "Unseen and shadowed ground fades in",
    hint:
      "Composites the umbra and the edge of vision over the finished picture with a gradient, " +
      "instead of cutting them into the ground as flat hard-edged regions. Off restores the " +
      "original behaviour, which is the one to compare against if a clamp lands somewhere it " +
      "should not.",
    scope: "world",
    // Console only.
    config: false,
    type: Boolean,
    default: true,
    onChange: () => repaint({ force: true }),
  });
}

/**
 * Both switches. The renderer's key comes from `constants.mjs`: `renderer.mjs` imports this file.
 */
function active() {
  if (!ambientTakeover.isEnabled()) return false;
  return flag(SETTING_RENDER);
}

/* -------------------------------------------- */
/*  Inputs                                      */
/* -------------------------------------------- */

/** Active vision sources, in a stable order so the signature is comparable. */
function observers() {
  return [...(canvas?.effects?.visionSources?.values() ?? [])].filter((s) => s.active);
}

/**
 * Cell kinds that say how bright the **ground** is, and therefore paint into the texture.
 *
 * @remarks
 * `clip`, `reduced`, and `stack` are light (`render/light-ramps.mjs`, `renderer.mjs`). The ground:
 *
 *   - `ambient`: the scene's own tier, where no suppressor governs
 *   - `dark`: a suppressor's region, at the transformed ambient tier
 */
const GROUND_KINDS = new Set(["ambient", "dark"]);

/** The field's paintable cells: everything whose job is to say how bright the ground is. */
function baseCells() {
  const out = [];
  for (const cell of field.get().cells) {
    if (!GROUND_KINDS.has(cell.kind)) continue;
    if (cell.tier === undefined) continue;
    out.push(cell);
  }
  return out;
}

/**
 * Everything this observer cannot see, as a clamp region. DESIGN.md §4.3.1.
 *
 * @remarks
 * A wall is the most basic case of not perceiving, so unseen ground is clamped like an umbra. That
 * also keeps the model's discs out of the texture where fog's partial `mix` would show them.
 *
 * Render-only: not through `umbra.clampAt`, so `perceivedTier` and mechanics are untouched (a
 * blindsighted creature perceives past a wall).
 *
 * @returns {{clamp: number, polygons: PIXI.Polygon[]}|null}
 */
function unseenRegionFor(source) {
  if (!hideUnseen() || !source?.los) return null;

  const rect = canvas?.dimensions?.sceneRect;
  if (!rect) return null;

  const outside = difference(
    [toClipperPath(rect.toPolygon(), CLIPPER_SCALE)],
    seenPaths(source, toClipperPath(source.los, CLIPPER_SCALE))
  );
  if (!outside.length) return null;

  // `los` comes back as a hole in the scene rect, wound against it, which is what `containsPoint`'s
  // even-odd test and `union`'s `pftNonZero` both expect.
  return { clamp: TIER.DARK, polygons: fromClipperPaths(outside, CLIPPER_SCALE) };
}

/**
 * The unseen-ground clamp for every observer at once, in two Clipper ops. DESIGN.md §9.10.
 *
 * @remarks
 * When nothing casts umbra, De Morgan:
 *
 * ```
 * ∩ₒ (rect \ losₒ)  ≡  rect \ (∪ₒ losₒ)
 * ```
 *
 * one `union` and one `difference` instead of three ops per observer. Parity with the general path:
 *
 * | Case | General path | Here |
 * | --- | --- | --- |
 * | `hideUnseen` off | `unseenRegionFor` → null → no regions → `[]` | `[]` |
 * | an observer with no `los` | same, `[]` | `[]` |
 * | an observer whose `los` covers the rect | its complement is empty → `[]` | `∪` covers the rect, so the difference is empty → `[]` |
 *
 * The third row is §5.3's rule: a point one creature sees is lit for everyone.
 *
 * @param {PointVisionSource[]} sources
 * @returns {{clamp: number, paths: object[][]}[]}
 */
function unseenOnly(sources) {
  if (!hideUnseen()) return [];

  const rect = canvas?.dimensions?.sceneRect;
  if (!rect) return [];

  const seen = [];
  for (const source of sources) {
    // As the general path: an observer with no `los` lifts the clamp.
    if (!source?.los) return [];
    const path = toClipperPath(source.los, CLIPPER_SCALE);
    if (path.length < 3) return [];
    // §4.3.2: withheld regions are carved from what it sees.
    seen.push(...seenPaths(source, path));
  }
  if (!seen.length) return [];

  const rectPath = [toClipperPath(rect.toPolygon(), CLIPPER_SCALE)];
  // One observer's paths are already overlap-free (§9.12).
  const paths = difference(rectPath, sources.length === 1 ? seen : union(seen));
  return paths.length ? [{ clamp: TIER.DARK, paths }] : [];
}

/**
 * Is this point outside every observer's line of sight, and so drawn dark?
 *
 * @remarks
 * The point-query form of {@link unseenOnly}, for the readout, which must carry every term the
 * picture carries. Shared, so the `hideUnseen` gate, god's eye (§5.4), and the no-`los` rule match.
 *
 * A roof point (`surface`) skips withheld regions: those are ground, and a roof above them is not
 * hidden by what hides the ground beneath it.
 *
 * @param {{x: number, y: number}} point
 * @param {{surface?: boolean}} [options]
 * @returns {boolean}
 */
export function unseenAt(point, { surface = false } = {}) {
  if (!hideUnseen()) return false;

  const sources = observers();
  // God's eye (§5.4).
  if (!sources.length) return false;

  for (const source of sources) {
    // As `unseenOnly`: no `los` lifts the clamp.
    if (!source.los) return false;
    // §5.3: seen by one observer is seen. The first hit ends it. §4.3.2: not where withheld.
    // §4.3.3: revealed regions within light range count as seen, as in seenPaths, and withheld
    // regions do not apply to them.
    // §4.3.5: obstructed ground counts as seen here while its light level shows, as in seenPaths.
    const inLos = source.los.contains(point.x, point.y)
      && (surface || !withheld.unseenFor(source, point, { obstructed: !obstructedLightShows() }));
    if (inLos || (revealed.revealedFor(source, point) && withinLightRange(source, point))) return false;
  }
  return true;
}

/** Within an observer's light-perception range; unbounded counts as within, none as never. */
function withinLightRange(source, point) {
  const r = source.lightRadius;
  if (!(r > 0)) return false;
  if (!Number.isFinite(r)) return true;
  return Math.hypot(point.x - source.origin.x, point.y - source.origin.y) <= r;
}

/**
 * What an observer reveals of the ground, as Clipper paths: its `los` minus every region withheld
 * from all layers (§4.3.2). Just `[losPath]` when nothing is withheld.
 *
 * @param {PointVisionSource} source
 * @param {object[]} losPath  `source.los` as a Clipper path
 * @returns {object[][]}
 */
function seenPaths(source, losPath) {
  // Wound positive, as Clipper writes every ring it returns: under non-zero fill a negative `los`
  // unioned with a positive reveal, or with another observer's output, cancels where they overlap.
  if (!ClipperLib.Clipper.Orientation(losPath)) losPath = [...losPath].reverse();
  // §4.3.5: obstructed ground is not clamped while its light level shows; only unseen regions are.
  const collected = withheld.collect(source);
  const unseen = obstructedLightShows() ? collected.unseen : collected.every;
  // §4.3.3: regions revealed on every layer are seen too, within the observer's light range.
  // Withheld regions carve only the `los` half (see umbra-mask's queueReveals).
  const shown = (source.lightRadius > 0) ? revealed.collect(source).every : [];
  const fromLos = unseen.length ? difference([losPath], unseen) : [losPath];
  if (!shown.length) return fromLos;
  const range = outsideRange(source.origin, source.lightRadius);
  return [...fromLos, ...(range.length ? difference(shown, range) : shown)];
}

/**
 * Cumulative shadow regions, darkest tier first.
 *
 * @returns {{clamp: number, paths: object[][]}[]} Each entry is everywhere clamped to this tier or
 *   darker: cumulative, not disjoint. {@link applyShadows} relies on that: it processes darkest
 *   first and skips cells already at or below the clamp, so the cumulative regions produce disjoint
 *   output with no extra difference.
 */
function shadowRegions() {
  const sources = observers();
  // God's eye (§5.4).
  if (!sources.length) return [];

  // Resolved once, for the fast path's guard and the general path alike.
  const umbrae = sources.map((source) => umbra.regionsFor(source));

  // Nothing casts umbra: the closed form ({@link unseenOnly}).
  if (umbrae.every((regions) => !regions.length)) {
    lastShadowPath = "unseen";
    return unseenOnly(sources);
  }
  lastShadowPath = "general";

  const perObserver = sources.map((source, i) => {
    const regions = umbrae[i];
    const unseen = unseenRegionFor(source);
    return unseen ? [...regions, unseen] : regions;
  });
  // One observer that shadows nothing lifts every clamp (also `umbraPerception` off).
  if (perObserver.some((regions) => !regions.length)) return [];

  const tiers = new Set();
  for (const regions of perObserver) for (const region of regions) tiers.add(region.clamp);
  // Darkest first. TIER ascends with brightness, so Supernatural Dark (0) leads.
  const ordered = [...tiers].sort((a, b) => a - b);

  const out = [];
  for (const clamp of ordered) {
    const perObserverPaths = perObserver.map((regions) =>
      union(
        regions
          .filter((region) => region.clamp <= clamp)
          .flatMap((region) => region.polygons.map((p) => toClipperPath(p, CLIPPER_SCALE)))
          .filter((path) => path.length >= 3)
      )
    );

    if (perObserverPaths.some((paths) => !paths.length)) continue;

    // `∩` across observers, exactly as the identity above requires. One observer needs none.
    let paths = perObserverPaths[0];
    for (let i = 1; i < perObserverPaths.length && paths.length; i++) {
      paths = intersection(paths, perObserverPaths[i]);
    }
    if (paths.length) out.push({ clamp, paths });
  }
  return out;
}

/** The last shadows and clamp ramps with what they were built from. §9.14. */
let shadowMemo = null;
let clampMemo = null;

const sameParts = (a, b) => (a.length === b.length) && a.every((part, i) => part === b[i]);

/**
 * {@link shadowRegions}, kept until an observer's view or a provider changes. A light moving forces a
 * repaint and changes neither, unless an observer's umbra regions followed it.
 */
function shadowsCached() {
  const key = [hideUnseen(), obstructedLightShows(), withheld.currentGeneration(), revealed.currentGeneration()];
  for (const source of observers()) {
    const regions = umbra.regionsFor(source);
    key.push(source, source.los, regions.length ? regions : null);
  }
  if (shadowMemo && sameParts(shadowMemo.key, key)) {
    lastShadowPath = shadowMemo.path;
    return shadowMemo.shadows;
  }
  const shadows = shadowRegions();
  shadowMemo = { key, shadows, path: lastShadowPath };
  return shadows;
}

/** {@link clampRamps}, kept while the same shadows are drawn the same way. */
function clampsCached(shadows, collar) {
  const levels = shadows.map((shadow) => darknessFor(shadow.clamp).level).join();
  const key = [shadows, collar, transitionWidth(), levels];
  if (clampMemo && sameParts(clampMemo.key, key)) return clampMemo.ramps;
  const ramps = clampRamps(shadows, { collar });
  clampMemo = { key, ramps };
  return ramps;
}

/* -------------------------------------------- */
/*  The split                                   */
/* -------------------------------------------- */

/** A cell's rings as Clipper paths: outer plus holes, which `pftNonZero` reads correctly. */
function cellPaths(cell) {
  const paths = [toClipperPath(cell.polygon, CLIPPER_SCALE)];
  for (const hole of cell.holes ?? []) {
    const path = toClipperPath(hole, CLIPPER_SCALE);
    if (path.length >= 3) paths.push(path);
  }
  return paths;
}

/**
 * Rebuild a cell over new geometry at a new tier.
 *
 * @remarks
 * `clamped` marks the piece the shadow took down: a clamped spill band is painted flat over its
 * gradient.
 *
 * @param {object[][]} paths
 * @param {object} template
 * @param {number} tier
 * @param {boolean} [clamped] - Did a shadow put this piece at `tier`, or is it the cell's own?
 */
function cellsFromPaths(paths, template, tier, clamped = false) {
  return groupRings(fromClipperPaths(paths, CLIPPER_SCALE)).map(({ outer, holes }) => ({
    ...template,
    polygon: outer,
    holes,
    tier,
    clamped: clamped || template.clamped === true,
  }));
}

/**
 * Cut the shadow into the cells.
 *
 * @param {object[]} cells
 * @param {{clamp: number, paths: object[][]}[]} shadows - Darkest first
 * @returns {{cells: object[], ops: number, split: number}}
 */
function applyShadows(cells, shadows) {
  let working = cells;
  let ops = 0;
  let split = 0;

  for (const { clamp, paths } of shadows) {
    const next = [];
    for (const cell of working) {
      // The clamp only darkens (§4.3): a cell already at or below it is finished.
      if (cell.tier <= clamp) {
        next.push(cell);
        continue;
      }

      const subject = cellPaths(cell);
      const inside = intersection(subject, paths);
      ops++;
      if (!inside.length) {
        next.push(cell);
        continue;
      }

      const outside = difference(subject, paths);
      ops++;
      split++;

      next.push(...cellsFromPaths(inside, cell, clamp, true));
      next.push(...cellsFromPaths(outside, cell, cell.tier));
    }
    working = next;
  }

  return { cells: working, ops, split };
}

/* -------------------------------------------- */
/*  Clamp meshes – §7.0 step 6                  */
/* -------------------------------------------- */

/**
 * Minkowski offset in scene pixels; negative erodes.
 *
 * `jtMiter`, as `render/halo.mjs`.
 */
function offsetPaths(paths, delta) {
  if (!paths.length || !delta) return paths;
  const co = new ClipperLib.ClipperOffset(2, 0.25);
  co.AddPaths(paths, ClipperLib.JoinType.jtMiter, ClipperLib.EndType.etClosedPolygon);
  const out = new ClipperLib.Paths();
  co.Execute(out, delta * CLIPPER_SCALE);
  return out;
}

/**
 * The shadow regions as `MAX_COLOR` meshes, drawn after everything else.
 *
 * @remarks
 * The texture is not vision-masked (§7.0), so with light in it a torch would shine through walls
 * without these (§4.3.1). Composited after the ground and the lights; the cumulative regions overlap
 * darker inside brighter, which `MAX` resolves.
 *
 * While an observer moves only the hard core is drawn (§9.12); {@link settleAfterMotion} restores
 * the collar.
 *
 * @param {{clamp: number, paths: object[][]}[]} shadows
 * @param {{collar?: boolean}} [options]
 * @returns {object[]} Ramp payloads in `render/gradient.mjs`'s shape
 */
function clampRamps(shadows, { collar: withCollar = true } = {}) {
  const out = [];
  let index = 0;

  const half = withCollar ? transitionWidth() / 2 : 0;

  for (const { clamp, paths } of shadows) {
    const { level } = darknessFor(clamp);
    const vertices = [];
    const levels = [];
    const indices = [];

    // The clamp's edge ramps (§6.4.3): a collar from `level` down to 0, which `max` ignores. The
    // outer boundary only: a hole here borders something at least as dark (the darkness casting the
    // umbra), and a collar there would reveal the brighter ground beneath as a ring.
    const rings = half > 0 ? fromClipperPaths(paths, CLIPPER_SCALE) : [];
    const { outers, holes } = half > 0 ? splitRings(rings) : { outers: [], holes: [] };
    const back = (polygons) => polygons.map((polygon) => toClipperPath(polygon, CLIPPER_SCALE));

    let core = paths;
    if (half > 0 && outers.length) {
      const eroded = offsetPaths(back(outers), -half);
      core = holes.length && eroded.length ? difference(eroded, back(holes)) : eroded;
    }
    const collar = half > 0 && core.length && core !== paths ? difference(paths, core) : [];

    const emit = (rings, levelFor) => {
      for (const { outer, holes } of groupRings(fromClipperPaths(rings, CLIPPER_SCALE))) {
        if (!(outer?.points?.length >= 6)) continue;
        const points = holes?.length ? Array.from(outer.points) : outer.points;
        const holeIndices = [];
        for (const hole of holes ?? []) {
          if (!(hole?.points?.length >= 6)) continue;
          holeIndices.push(points.length / 2);
          for (const value of hole.points) points.push(value);
        }

        const tri = PIXI.utils.earcut(points, holeIndices.length ? holeIndices : null, 2);
        if (!tri.length) continue;

        const base = vertices.length / 2;
        for (let i = 0; i < points.length; i += 2) {
          vertices.push(points[i], points[i + 1]);
          levels.push(levelFor({ x: points[i], y: points[i + 1] }));
        }
        for (const i of tri) indices.push(base + i);
      }
    };

    // The interior is the clamp outright. A collar vertex on the eroded core is the ramp's inner end,
    // found by a set lookup on its integer coordinates (§9.12).
    emit(core.length ? core : paths, () => level);
    if (collar.length) {
      const inner = new Set();
      for (const path of core) for (const p of path) inner.add(`${p.X},${p.Y}`);
      emit(collar, (point) => (inner.has(`${Math.round(point.x * CLIPPER_SCALE)},${Math.round(point.y * CLIPPER_SCALE)}`)
        ? level : 0));
    }

    if (indices.length < 3) continue;

    out.push({
      id: `${MODULE_ID}.clamp.${clamp}.${index++}`,
      kind: "clamp",
      blendMode: "MAX_COLOR",
      sortLevel: CLAMP_SORT,
      nominal: level,
      vertices: new Float32Array(vertices),
      levels: new Float32Array(levels),
      indices: new Uint32Array(indices),
      bounds: canvas.dimensions.sceneRect.clone(),
      // No outline: `getDarknessLevel` reports the ground, not this observer's view of it.
      outline: [],
      triangles: indices.length / 3,
    });
  }

  return out;
}

/* -------------------------------------------- */
/*  Driving it                                  */
/* -------------------------------------------- */

/**
 * Everything the painted result depends on, as references.
 *
 * @remarks
 * By identity, like `field.currentSignature`: both the field and each `los` are replaced on change.
 */
function currentSignature() {
  // Providers' generations, which change without `los`; and the lights' re-initialization count,
  // since the ramps read live source state the field keeps across identical re-inits (§9.12).
  const parts = [field.get(), withheld.currentGeneration(), revealed.currentGeneration(), lightsVersion()];
  for (const source of observers()) parts.push(source.los);
  return parts;
}

function matches(next) {
  if (!signature || signature.length !== next.length) return false;
  for (let i = 0; i < next.length; i++) if (signature[i] !== next[i]) return false;
  return true;
}

/**
 * Recompute and repaint the tier field for the current point of view.
 *
 * @param {object} [options]
 * @param {boolean} [options.force] - Repaint even if nothing it depends on changed
 * @returns {object|null}
 */
export function repaint({ force = false } = {}) {
  if (!canvas?.ready) return null;

  // §9.14: a held step goes out whole, and the refresh that releases it repaints.
  if (motion.isHolding()) {
    forceOwed ||= force;
    return lastStats;
  }
  force ||= forceOwed;
  forceOwed = false;

  if (!active()) {
    if (lastStats) {
      gradient.clear();
      darknessTexture.clear();
      lastStats = null;
      signature = null;
    }
    return null;
  }

  const next = currentSignature();
  if (!force && matches(next)) {
    note(force ? "repaint (forced)" : "repaint", true, next[0]);
    return lastStats;
  }
  signature = next;
  note(force ? "repaint (forced)" : "repaint", false, next[0]);

  // Whether the field half of this pass recomputed an unchanged answer; only shadows and clamps
  // depend on the point of view.
  const currentField = field.get();
  const fieldStable = currentField === lastPaintedField;
  lastPaintedField = currentField;

  const t0 = performance.now();
  const base = baseCells();
  const tBase = performance.now();
  const shadows = shadowsCached();
  const tShadows = performance.now();

  // The cut only with `softClamps` off: `max(hard Dark, soft ramp)` is the hard one.
  const cut = shadows.length && !softClamps();
  const { cells, ops, split } = cut
    ? applyShadows(base, shadows)
    : { cells: base, ops: 0, split: 0 };

  // §7.0 step 6: lights (`MIN_COLOR`), then clamps (`MAX_COLOR`), ordered by the sort ladder.
  const tCut = performance.now();
  const lights = lightRamps.rampsFrom(currentField.cells, tierOf(currentField.stats?.ambientB ?? 0));
  const tLights = performance.now();
  const moving = observerMoving();
  // No collar under the field blur: the two would soften the same edge twice, narrowing the umbra.
  const collar = !moving && !fieldBlur.isEnabled();
  const clamps = softClamps() ? clampsCached(shadows, collar) : [];
  // Only the collar is restored on settling, so with none to restore there is nothing to wait for.
  if (moving && !fieldBlur.isEnabled()) settleAfterMotion();
  const tClamps = performance.now();
  // §6.4.3: the ground's own boundaries, from `base`, not the shadow-cut cells.
  const halos = halo.halosFrom(base);
  // Cheap and idempotent.
  fieldBlur.sync();
  const tHalos = performance.now();

  // Before the painter, which asks whether a gradient exists.
  const ramps = gradient.sync([...halos, ...lights, ...clamps]);
  const tGradient = performance.now();
  lastCellList = cells;
  lastRampList = [...halos, ...lights, ...clamps];
  // §6.2.12: what a light-restricting roof reads. The outdoor tier, as the field's own `ambient`
  // cell has it, §4.4c lift included.
  const sky = lowLightAmbient(tierOf(currentField.stats?.ambientB ?? 0));
  const painted = darknessTexture.paint(cells, { sky });
  const tGround = performance.now();

  lastStats = {
    base: base.length,
    painted,
    // §7.0 steps 5 and 6: the meshes composited over the ground.
    ramps,
    lights: lights.length,
    clamps: clamps.length,
    halos: halos.length,
    fieldBlur: fieldBlur.isEnabled(),
    shadows: shadows.length,
    // Only meaningful with `softClamps` off.
    split,
    softClamps: softClamps(),
    // §9.12: false while an observer is mid-move, when only the clamps' hard cores are drawn, and
    // always under the field blur, which softens the clamp's edge itself.
    collar,
    // §9.10: `"general"` with no magical darkness means the closed form was skipped.
    shadowPath: lastShadowPath,
    ops,
    ms: +(performance.now() - t0).toFixed(2),
    // `true`: the `ground`, `lights`, and `halos` time below reproduced the previous answer.
    fieldStable,
    stage: {
      base: +(tBase - t0).toFixed(2),
      shadows: +(tShadows - tBase).toFixed(2),
      cut: +(tCut - tShadows).toFixed(2),
      lights: +(tLights - tCut).toFixed(2),
      clamps: +(tClamps - tLights).toFixed(2),
      halos: +(tHalos - tClamps).toFixed(2),
      gradient: +(tGradient - tHalos).toFixed(2),
      ground: +(tGround - tGradient).toFixed(2),
    },
    ...(shadows.length && !split ? { quiet: explainQuiet(base, shadows) } : {}),
  };
  Hooks.callAll(PAINTED_HOOK, lastStats);
  return lastStats;
}

/**
 * Why did a live shadow cut nothing?
 *
 * @remarks
 * Names which: nothing to darken (no cell under the umbra), or already dark enough (every cell at or
 * below the clamp). Neither fitting is a real fault.
 */
function explainQuiet(base, shadows) {
  const darkest = Math.min(...shadows.map((s) => s.clamp));
  const above = base.filter((cell) => cell.tier > darkest).length;
  if (!base.length) return "no ambient or dark cells at all — a lit scene is needed to see this";
  if (!above) return `every cell is already at or below the clamp (tier ${darkest})`;
  return `${above} cell(s) above the clamp were not cut — the shadow may not reach them`;
}

/** Sum of every light source's `updateId`: moves on any light's (re-)initialization. */
function lightsVersion() {
  let sum = 0;
  for (const source of canvas?.effects?.lightSources?.values() ?? []) sum += source.updateId ?? 0;
  return sum;
}

/** Is any observer partway through a movement animation? */
function observerMoving() {
  for (const source of observers()) {
    const token = source.object;
    if (token?.animationContexts?.has?.(token.movementAnimationName)) return true;
  }
  return false;
}

/** Milliseconds after the last moving repaint before the collar is restored. */
const SETTLE_MS = 120;
let forceOwed = false;
let settleTimer = null;

/** Repaint with the clamp collar once no repaint has seen an observer moving for {@link SETTLE_MS}. */
function settleAfterMotion() {
  clearTimeout(settleTimer);
  settleTimer = setTimeout(() => {
    settleTimer = null;
    if (observerMoving()) return settleAfterMotion();
    repaint({ force: true });
  }, SETTLE_MS);
}

/** Coalesce to one repaint per frame; the driving hooks fire well above frame rate. */
function schedule() {
  if (scheduled) return;
  scheduled = true;
  requestAnimationFrame(() => {
    scheduled = false;
    try {
      repaint();
    } catch (error) {
      signature = null;
      console.error(`${MODULE_ID} | scheduled repaint failed`, error);
    }
  });
}

let visibilityPatched = false;

/**
 * Repaint, if stale, before every visibility refresh. DESIGN.md §6.4.5.
 *
 * @remarks
 * A refresh commits fog with whatever erase meshes exist at that moment, and {@link schedule} only
 * reaches the next frame. A GM selecting a token raced the two: the first refresh with the new
 * observer could commit god's eye's erase set, and global light explored every dark region in line
 * of sight. Repainting here costs nothing extra: the scheduled pass then finds the signature matched.
 */
export function patchVisibility() {
  if (visibilityPatched) return;
  const proto = foundry.canvas.groups?.CanvasVisibility?.prototype;
  if (!proto?.refreshVisibility) return;
  visibilityPatched = true;

  const original = proto.refreshVisibility;
  proto.refreshVisibility = function pf1LightingPaintRefreshVisibility(...args) {
    try {
      repaint();
    } catch (error) {
      // A paint fault must not stop the canvas drawing its visibility. The signature was recorded
      // before the fault, so drop it: otherwise every later repaint matches it and skips.
      signature = null;
      console.error(`${MODULE_ID} | repaint before visibility refresh failed`, error);
    }
    return original.apply(this, args);
  };
}

export function registerHooks() {
  // `initializeVisionSources` for `los`; the rest match the renderer's set
  // (`render/renderer.registerHooks`). Matters most with the renderer off.
  for (const hook of [
    "initializeVisionSources",
    "initializeLightSources",
    "refreshAmbientLight",
    "refreshToken",
    "initializeCanvasEnvironment",
    // A placeable-level light re-init (PF1's low-light resize) fires only this. See the renderer's note.
    "lightingRefresh",
    // A deleted token cannot fire `refreshToken`; losing the last observer lifts the clamp.
    "deleteToken",
    "canvasReady",
  ]) {
    Hooks.on(hook, () => schedule());
  }

  // Context for `repaintLog`.
  Hooks.on("controlToken", (token, controlled) => note(controlled ? "controlToken (select)" : "controlToken (release)"));
  Hooks.on("lightingRefresh", () => note("lightingRefresh"));

  Hooks.on("canvasTearDown", () => {
    clearTimeout(settleTimer);
    settleTimer = null;
    signature = null;
    lastStats = null;
    lastPaintedField = null;
    shadowMemo = null;
    clampMemo = null;
    // Drop references to the old canvas's meshes.
    gradient.dispose();
    fieldBlur.dispose();
  });
}

/**
 * The ground regions the painter was last given, post-clamp, for `ui/cell-overlay.levels`.
 */
export function lastCells() {
  return lastCellList;
}

/** The light, halo and clamp meshes composited over those cells on the same pass. */
export function lastRamps() {
  return lastRampList;
}

/** The last repaint request: when, how many observers it saw, and whether the signature skipped it. */
let lastCall = null;
export const lastRepaint = () => (lastCall ? { ...lastCall, now: Math.round(performance.now()) } : null);

/**
 * The last 40 repaint requests and the events around them, for the console (`render.repaintLog()`).
 * `lights` sums every light source's `updateId`, so a re-initialization shows as a change.
 */
const log = [];
function note(event, skipped = null, fieldNow = null) {
  const lights = lightsVersion();
  const entry = {
    at: Math.round(performance.now()), event, observers: observers().length, skipped,
    field: fieldNow?.generation ?? null, lowLight: lowLightActive(), lights,
  };
  if (event.startsWith("repaint")) lastCall = entry;
  log.push(entry);
  if (log.length > 40) log.shift();
}
export const repaintLog = () => log.map((entry) => ({ ...entry }));

/** Drop the cached signature so the next call recomputes. */
export function invalidate() {
  signature = null;
  shadowMemo = null;
  clampMemo = null;
}

/**
 * Debug readout.
 *
 * @remarks
 * See {@link explainQuiet} for `shadows` with no `split`.
 */
export function stats() {
  const report = {
    enabled: active(),
    observers: observers().length,
    umbraTiers: shadowTiers(),
    // §4.3.1. God's eye clamps nothing.
    hideUnseen: hideUnseen(),
    ...(repaint({ force: true }) ?? { note: "needs the renderer and 'Model global illumination'" }),
    texture: darknessTexture.status(),
    gradient: gradient.stats(),
    blur: fieldBlur.status(),
  };
  console.error(`${MODULE_ID} | tier paint`, report);
  return report;
}

/** Which clamp tiers are currently shadowing anything. */
const shadowTiers = () => shadowRegions().map((s) => s.clamp);
