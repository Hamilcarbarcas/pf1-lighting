import { TIER } from "./model/tiers.mjs";
import { edgeBounds } from "./heights.mjs";

export const MODULE_ID = "pf1-lighting";

/**
 * The renderer's master switch.
 *
 * @remarks
 * Here rather than in `render/renderer.mjs`, which registers it: `render/paint.mjs` reads it too,
 * and the renderer imports that.
 */
export const SETTING_RENDER = "renderEnabled";

/**
 * Property stamped on every source this module creates.
 *
 * DESIGN.md §6.6: synthetic sources land in `canvas.effects.lightSources`, so they are tagged to be
 * skipped.
 */
export const SYNTHETIC_MARK = "pf1LightingSynthetic";

/** True if a source was created by this module rather than by a placeable. */
export const isSynthetic = (source) => source?.[SYNTHETIC_MARK] === true;

/**
 * Property stamped on every **light effect** source. DESIGN.md §12.4.
 *
 * Not {@link SYNTHETIC_MARK}: §6.6 excludes marked sources from the registry, and an effect source
 * is a real light that must be read like any other. For readouts only; `usable()` ignores it.
 */
export const EFFECT_MARK = "pf1LightingEffect";

/** True if a source belongs to a §12 light effect rather than to a placed light or token. */
export const isEffectSource = (source) => source?.[EFFECT_MARK] === true;

/**
 * The clipped polygon a source is drawn with, leaving `shape` untouched.
 *
 * DESIGN.md §6.2.4. `shape` has three consumers, and only the third should see the clip:
 *
 *   - `testPoint` is `shape.contains(x, y)` (`base-effect-source.mjs:343-345`), the model's
 *     question of where a light reaches;
 *   - Foundry builds the visibility mask from it:
 *     `vision.light.sources.drawShape(lightSource.shape)` (`groups/visibility.mjs:562`);
 *   - `_updateGeometry` meshes it (`point-effect-source.mjs:173-189`).
 */
export const RENDER_SHAPE = "pf1LightingRenderShape";

/** The clip polygon the renderer assigned to a source, if any. */
export const CLIP = "pf1LightingClip";

/**
 * Holes in a source's clip, and in the shape it is drawn with: rings inside it that it must not
 * draw. DESIGN.md §6.2.1, "Holes instead of cuts".
 *
 * A source shape is one ring, so the holes ride beside it: `clip.mjs` meshes them and draws them into
 * the visibility mask, and `pool.fill` takes them for a clone.
 */
export const CLIP_HOLES = "pf1LightingClipHoles";
export const RENDER_HOLES = "pf1LightingRenderHoles";

/**
 * What darkness took from a light, `{rings, outline}` from `field.compute`: the ground its coloration
 * fades into past the cut. See `render/cut-feather.mjs`.
 */
export const CLIP_BITE = "pf1LightingClipBite";

/**
 * On a drawn darkness source, the polygons of the other drawn darkness pieces: its violet fades at
 * its edge except where one of them carries on. Absent, its mesh is core's.
 */
export const DARK_FADE = "pf1LightingDarkFade";

/**
 * A per-source Foundry lighting level, overriding the class default.
 *
 * `_dimLightingLevel` / `_brightLightingLevel` are read off the *constructor*
 * (`base-light-source.mjs:213-214`), so they cannot vary per source.
 */
export const LEVEL = "pf1LightingLevel";

/**
 * The lighting level for a light's outer band, when it differs from its inner zone.
 *
 * @remarks
 * §3.2.1: inner provides a set level, outer raises whatever is there. `dimLevelCorrection` and
 * `brightLevelCorrection` are distinct uniforms (`base-lighting.mjs:368-369`).
 */
export const BAND_LEVEL = "pf1LightingBandLevel";

/**
 * The three tiers a light's zones resolve to, for absolute rendering. DESIGN.md §6.2.9.
 *
 * @remarks
 * `{ inner, band, base }`, all {@link TIER} values rather than Foundry lighting levels.
 *
 * {@link LEVEL} is relative to the ground beneath
 * (`computedBrightColor = mix(computedBackgroundColor, ambientBrightest, weightBright)`,
 * `base-lighting.mjs:363`); this is absolute. The relative path runs with the global-illumination
 * takeover off.
 */
export const TIERS = "pf1LightingTiers";

/**
 * How hard a darkness source should darken, 0..1, where 1 is its authored strength.
 *
 * The darkness layer's shader ignores lighting levels, rendering from `color` and `colorationAlpha`
 * (`point-darkness-source.mjs:206-213`). Alpha is the only dial that darkens partially.
 */
export const STRENGTH = "pf1LightingStrength";

/**
 * Draw this darkness source for its animation only, neutralizing its darkening.
 *
 * @remarks
 * §6.2.6. The texture expresses an ordinary darkness, but an animation is a shader on the mesh.
 *
 * Not {@link STRENGTH}: `colorationAlpha` multiplies the output color (`darkness-lighting.mjs:119`),
 * so lowering it drives toward black. Neutral is color white, alpha 1, leaving the sampled scene.
 */
export const DARK_ANIMATION = "pf1LightingDarkAnimation";

/**
 * Suppress a source's rendering entirely, without touching its data or geometry.
 *
 * @remarks
 * Zeroing `colorationAlpha` does not stop a darkness source drawing; not drawing the mesh does, by
 * `_drawMesh`'s inactive-layer path (`rendered-effect-source.mjs:413-416`).
 */
export const HIDDEN = "pf1LightingHidden";

/** Marks this module's meshes in the darkness containers, which only look like region meshes. §9.14. */
export const MODEL_MESH = "pf1LightingModelMesh";

/**
 * Force hard edges on a source whose cell was split into several rings.
 *
 * Soft edges inset the polygon and ramp depth 0→1 along its entire perimeter, cut edges included,
 * so two halves of a split cell fade against each other and leave a seam. An overlap reads
 * brighter (the coloration blends additively); hard edges abut exactly.
 */
export const HARD_EDGES = "pf1LightingHardEdges";

/**
 * Does light cross this edge? The module's one answer. DESIGN.md §3.4.2.
 *
 * @remarks
 * Three places ask it and none may disagree: `spill.isAperture` (which edges are windows),
 * `geodesic.blockingLinks` (which cell-to-cell links a march may not use) and
 * `render/wall-mask.blocking` (which edges the brightness field may not blur across).
 *
 * `edge.light`, not `edge.sight`: a window that blocks sight but passes light lets spill through.
 *
 * **Threshold walls count.** *Proximity* and *Reverse proximity* are decided per source by distance
 * (`edges/edge.mjs:212` `applyThreshold`), and global illumination has no position. They read as
 * apertures: a window configured so a torch outside does not also shine in. A zero threshold is no
 * threshold: `applyThreshold` returns early, and the wall blocks.
 *
 * `LIMITED` is not included: it blocks the second crossing, which this cannot express.
 */
export function passesLight(edge) {
  const light = edge?.light ?? CONST.EDGE_SENSE_TYPES.NONE;
  if (light === CONST.EDGE_SENSE_TYPES.NONE) return true;
  if (light < CONST.EDGE_SENSE_TYPES.PROXIMITY) return false;
  return Number(edge?.threshold?.light) > 0;
}

/**
 * Is this edge a side of a raised surface rather than a wall? DESIGN.md §3.4.4.
 *
 * @remarks
 * pf1-cover-and-sight's *Solid* tiles put a ring of light-blocking `wall` edges around a tile's art,
 * from the floor up to its elevation, owned by a stand-in object that carries the `tile`. Spill is
 * planar ambient (§3.6), so to it that ring reads as a sealed room the size of a table, and the
 * tabletop never gets the room's spill. Spill steps over these edges; core lights and vision still
 * read them through the height filter.
 *
 * Duck-typed on the owner's `tile`, as that module documents its stand-in. A Wall has no `tile`.
 */
export const isRaisedSurfaceSide = (edge) => Boolean(edge?.object?.tile);

/** A raised surface's top in scene units: the stand-in's stored top, else the tile's elevation. */
function raisedSurfaceTop(edge) {
  const top = edgeBounds(edge).top;
  if (Number.isFinite(top)) return top;
  const elevation = edge.object.tile?.document?.elevation;
  return elevation === null || elevation === undefined ? NaN : Number(elevation);
}

/**
 * Does spill step over this edge? Only a raised surface's side, and only when its top is at or below
 * `cap`, the highest surface the spill can reach. §3.4.4. An unreadable top steps over.
 */
export function spillStepsOver(edge, cap = Infinity) {
  if (!isRaisedSurfaceSide(edge)) return false;
  return !(raisedSurfaceTop(edge) > cap);
}

/**
 * The sight-edge priority ladder: edge rank by tier, darker regions ranking higher.
 * DESIGN.md §4.3, §4.5.2.
 *
 * @remarks
 * Foundry skips an edge when `edge.priority < edgeType.priority` (`clockwise-sweep.mjs:236`),
 * turning "who is blocked by what" into a single ordering. Three behaviors ride on it:
 *
 *   - ordinary magical darkness casts an umbra without blocking sight outright;
 *   - supernatural darkness does both;
 *   - light-independent sight ignores all of it.
 *
 * One sweep per rank, not per source (`vision/umbra.mjs`). A sweep at rank R respects every region
 * at least as dark as R, so successive ranks yield nested umbra regions, and the darkest one
 * containing a point is its clamp.
 *
 * Normal is on the ladder (§4.3: a darkness at noon, interior Normal, clamps sunlit ground beyond it
 * to Normal). Bright needs no rung: a clamp to it never reduces.
 *
 * Walls sit outside this ladder entirely: `_determineEdgeTypes` registers them at `-Infinity`
 * (`clockwise-sweep.mjs:101`), so no value here can stop a wall occluding.
 */
export const UMBRA_RANK = Object.freeze({
  [TIER.NORMAL]: 1,
  [TIER.DIM]: 2,
  [TIER.DARK]: 3,
  [TIER.SUPERNATURAL_DARK]: 4,
});

/** The rank a region of this tier emits at, or 0 for "casts nothing". */
export const umbraRank = (tier) => UMBRA_RANK[tier] ?? 0;

/** Sweep priorities that consume {@link UMBRA_RANK}. */
export const VISION_RANK = Object.freeze({
  /**
   * Ordinary sight. Blocked only by Supernatural Dark; anything less dark casts an umbra it
   * sweeps through, dimming what lies beyond without hiding it.
   */
  NORMAL: UMBRA_RANK[TIER.SUPERNATURAL_DARK],
  /** See in darkness / true seeing: above every darkness edge. Walls still apply. */
  PIERCING: UMBRA_RANK[TIER.SUPERNATURAL_DARK] + 1,
});

/* -------------------------------------------- */
/*  Settings visibility                         */
/* -------------------------------------------- */

/**
 * Show or hide a registered setting's row after the fact.
 *
 * @remarks
 * For client- and user-scoped settings that are still not everyone's business. Foundry hides world-scoped
 * settings from non-GM clients on its own (`applications/settings/config.mjs:67`), which is right
 * when the value belongs to the world and wrong for a GM-only per-client preference (*GM sees
 * through the selected token*).
 *
 * `config` is read at render time from `game.settings.settings`, so flipping it suffices.
 * Registration keeps `config: true`, so this only ever takes rows away.
 *
 * @param {string} key
 * @param {boolean} visible
 * @returns {boolean} Whether anything changed
 */
export function setSettingVisibility(key, visible) {
  const setting = game.settings?.settings?.get(`${MODULE_ID}.${key}`);
  if (!setting || setting.config === visible) return false;
  setting.config = visible;

  // A settings window open when the answer changes is showing the old one.
  foundry.applications.instances?.get("settings-config")?.render();
  return true;
}
