/**
 * The renderer. DESIGN.md §6, §8.2 step 3.
 *
 * Takes `field()`'s cells and puts them on the screen. One job per cell kind:
 *
 *   `clip`     narrow the real source to the cell, so flicker, color, and falloff survive (§6.1).
 *   `reduced`  a pooled synthetic at the emitter's origin with its set tier lowered inward, so
 *              suppressed light keeps its gradient (§6.2.2).
 *   `dark`     the tier into the darkness-level texture (§7.0), plus the real darkness source
 *              clipped to the region for Supernatural Dark's violet and animation.
 *   `ambient`  the same texture, at the scene's own tier.
 *
 * Sources carry light, the texture carries the ground: a light source can only add, so it cannot
 * express "one step dimmer" (`render/darkness-texture.mjs`). Everything is pooled (§9.5), and an
 * unchanged frame costs one reference comparison.
 */

import { MODULE_ID, SETTING_RENDER } from "../constants.mjs";
import { t } from "../i18n.mjs";
import { isNativeSuppressionDisabled } from "../suppression.mjs";
import { flag } from "../settings-cache.mjs";
import * as field from "../model/field.mjs";
import * as motion from "../vision/motion.mjs";
import {
  emitters as allEmitters,
  suppressors as registrySuppressors,
} from "../model/registry.mjs";
import { TIER, raiseTier, tierOf } from "../model/tiers.mjs";
import { levelForTier } from "./levels.mjs";
import * as ambientTakeover from "./ambient.mjs";
import * as clip from "./clip.mjs";
import * as darknessTexture from "./darkness-texture.mjs";
import * as gradient from "./gradient.mjs";
import * as lightRamps from "./light-ramps.mjs";
import * as tierPaint from "./paint.mjs";
import * as pool from "./pool.mjs";


export { SETTING_RENDER };

/**
 * Announced after every rebuild that actually did work, with {@link stats}' payload.
 *
 * @remarks
 * The mirror of `render/paint.PAINTED_HOOK`, for profiling per rebuild.
 */
export const REBUILT_HOOK = `${MODULE_ID}.rebuilt`;

/**
 * Draw band overlaps, or only model them. The model applies §3.2.1 regardless; this decides only
 * whether the renderer shows it.
 */
export const SETTING_SHOW_STACKS = "showStackedOverlaps";

/** Draw an ordinary *darkness* that has an animation, for the animation alone. See {@link darkeningPlan}. */
export const SETTING_DARKNESS_ANIMATION = "darknessAnimationStrength";

const showStacks = () => flag(SETTING_SHOW_STACKS);

let lastField = null;
let lastStats = null;
let scheduled = false;

/**
 * Coalesce rebuild requests to at most one per frame.
 *
 * @remarks
 * The driving hooks fire far above frame rate.
 */
function schedule() {
  if (scheduled) return;
  scheduled = true;
  requestAnimationFrame(() => {
    scheduled = false;
    rebuild();
  });
}

const active = () => flag(SETTING_RENDER);


/** Polygon area, for picking which piece of a split cell the real source keeps. */
function area(polygon) {
  return Math.abs(polygon?.signedArea?.() ?? 0);
}

/**
 * One emitter's `clip` cells as the shapes to draw: a piece of a holed ring (`cell.whole`, from
 * `field.sourcePieces`) is drawn as that ring with its holes, once, and any other cell as itself.
 *
 * @remarks
 * DESIGN.md §6.2.1, "Holes instead of cuts". The pieces of one ring share a base.
 *
 * @returns {{cell: object, polygon: PIXI.Polygon, holes: PIXI.Polygon[]|null, size: number}[]}
 *   Largest first
 */
function drawUnits(cells) {
  const units = [];
  const byWhole = new Map();
  for (const cell of cells) {
    const whole = cell.whole;
    if (!whole?.holes?.length) {
      units.push({ cell, polygon: cell.polygon, holes: null, size: area(cell.polygon) });
      continue;
    }
    if (byWhole.has(whole)) continue;
    const size = area(whole.outer) - whole.holes.reduce((sum, hole) => sum + area(hole), 0);
    const unit = { cell, polygon: whole.outer, holes: whole.holes, size };
    byWhole.set(whole, unit);
    units.push(unit);
  }
  return units.sort((a, b) => b.size - a.size);
}

/**
 * How hard a darkness source should darken, 0..1.
 *
 * @remarks
 * A `PointDarknessSource` is not a dimmer: it darkens relative to what is rendered, differs for GM
 * and player (`point-darkness-source.mjs:211`), and is built for supernatural darkness. So it draws
 * Supernatural Dark only, and every other tier is the texture (§7.0). `ambientTier` is unused,
 * kept for a two-band source (§3.3.1).
 *
 * The exception is animation (§6.2.6), opted into per source by choosing one: the texture owns the
 * ground's brightness, so the source only draws, neutralized to its animation.
 */
function darkeningPlan(ambientTier, targetTier, source) {
  void ambientTier;
  // The one tier a darkness source is actually good at, at its authored strength.
  if (targetTier === TIER.SUPERNATURAL_DARK) return { strength: 1, animationOnly: false };
  // Nothing to animate: no mesh.
  if (!source?.data?.animation?.type || !animateDarkness()) {
    return { strength: 0, animationOnly: false };
  }
  // The animation only. `strength` is the tint toward the authored color.
  return { strength: 0, animationOnly: true };
}

const animateDarkness = () => flag(SETTING_DARKNESS_ANIMATION);


/**
 * A light's two zones as Foundry lighting levels (§3.2.1), through {@link levelForTier}: the band's
 * tier depends on the ground it raises.
 *
 * @remarks
 * One uniform per zone per source, so a band crossing two grounds paints one level (§6.3).
 *
 * @param {object|null} emission
 * @param {number} base - The ambient tier the band raises from
 * @returns {{inner: number|undefined, band: number|undefined}} Foundry lighting levels
 */
function levelsFor(emission, base) {
  if (!emission) return { inner: undefined, band: undefined, tiers: undefined };
  const bandTier = Math.max(
    base,
    raiseTier(base, emission.steps ?? 1, emission.cap ?? emission.tier)
  );
  return {
    inner: levelForTier(emission.tier, base),
    band: levelForTier(bandTier, base),
    // The same zones as tiers, for `clip.applyAbsoluteZones` (§6.2.9).
    tiers: { inner: emission.tier, band: bandTier, base },
  };
}

/**
 * Withhold a light's illumination contribution, leaving color and animation (§7.0 step 6): its
 * brightness is already in the texture, and its falloff would undo that.
 *
 * @remarks
 * The zones go to `UNLIT`, so the mesh paints what the texture says. Off with the takeover or step 6.
 */
function withheld(zones, base) {
  if (!lightRamps.isEnabled()) return zones;
  void base;
  // `tiers: undefined` keeps `computeIllumination = true`, so the background is sampled per fragment
  // and the mesh contributes nothing. Absolute tiers would paint the ambient color flat over any
  // darkness the light overlaps. The color follows the real zones (`clip.setColorTiers`).
  return { ...zones, inner: 0, band: 0, tiers: undefined, colorTiers: zones.tiers };
}

/**
 * Rebuild the render from the current field.
 *
 * @param {object} [options]
 * @param {boolean} [options.force] - Rebuild even if the field is unchanged
 * @returns {object|null} Statistics, or null if nothing was done
 */
export function rebuild({ force = false } = {}) {
  if (!canvas?.ready) return null;

  if (!active()) {
    if (lastField) reset();
    // Only on an explicit call.
    if (force) {
      ui.notifications?.warn(t("Notify.RendererOff"));
    }
    return null;
  }

  if (!isNativeSuppressionDisabled()) {
    // Otherwise Foundry clips light at darkness before the model sees it.
    if (force) {
      ui.notifications?.warn(t("Notify.RendererNeedsSuppression"));
    }
  }

  // §9.14: lights and the ground go out with the rest of a held step, which rebuilds as it's released.
  if (!force && motion.isHolding()) return lastStats;

  const current = field.get();
  if (!force && current === lastField) return lastStats;
  lastField = current;

  const t0 = performance.now();
  // The ambient rung every relative band raises from (§3.2.1).
  const sceneTier = tierOf(current.stats.ambientB ?? 0);
  // Sources whose clip or look changed, re-initialized below.
  const restage = new Set();

  pool.begin();
  const lights = drawLights(current.cells, sceneTier, restage);
  const reduced = drawReduced(current.cells, sceneTier);
  const stacked = drawStacks(current.cells, sceneTier);
  // `ambient` and `dark` ground goes to the texture, observer-relative (§4.3): `render/paint.mjs`.
  const takeover = ambientTakeover.isEnabled();
  const darkness = drawDarkness(current.shadowCells, sceneTier, restage, takeover);
  pool.finish();

  // §7.0, §4.3: the ground's tiers, clamped for whoever is looking. Forced: the field just changed.
  const painted = tierPaint.repaint({ force: true })?.painted ?? 0;

  // Re-run `_createShapes` on the sources whose clip changed, by `initialize()` with no data
  // (`base-effect-source.mjs:206-224`). Not `initializeLighting`, whose hook calls this again.
  const tBuild = performance.now();
  for (const source of restage) source.initialize();
  const tRestage = performance.now();
  // The re-mesh reallocated those shapes; adopt them (`field.resync`).
  if (restage.size) field.resync();
  // `refreshVision`: the erase meshes' blend is assigned in a visibility refresh.
  canvas.perception.update({ refreshLighting: true, refreshVision: takeover });

  lastStats = {
    ms: +(performance.now() - t0).toFixed(2),
    clipped: lights.clipped,
    clones: lights.clones,
    reduced,
    // §3.2.1: clones drawn for band overlaps (per clone, not region).
    stacked,
    fills: darkness.fills,
    darkClones: darkness.darkClones,
    // §7.0: `dark` cells handed to the texture.
    darkCells: darkness.darkCells,
    // `ambient` plus `dark` cells painted; zero with the takeover on is a model question.
    painted,
    blanked: darkness.blanked,
    // §9.5: how much of a rebuild is `source.initialize()`.
    restaged: restage.size,
    restageMs: +(tRestage - tBuild).toFixed(2),
    buildMs: +(tBuild - t0).toFixed(2),
    pool: pool.stats(),
  };
  Hooks.callAll(REBUILT_HOOK, lastStats);
  return lastStats;
}

/** Group cells by a key, in first-seen order. */
function groupBy(cells, keyOf) {
  const groups = new Map();
  for (const cell of cells) {
    const key = keyOf(cell);
    if (!key) continue;
    const list = groups.get(key) ?? [];
    list.push(cell);
    groups.set(key, list);
  }
  return groups;
}

/**
 * `clip` cells: each light's real source takes its largest piece, and the rest become clones.
 * Grouped by emitter, since a cell may be several rings (§6.2.1) and a source holds one shape.
 *
 * @param {Cell[]} cells
 * @param {number} sceneTier
 * @param {Set<object>} restage  Collects sources to re-initialize
 * @returns {{clipped: number, clones: number}}
 */
function drawLights(cells, sceneTier, restage) {
  const byEmitter = groupBy(cells, (cell) => (cell.kind === "clip" ? cell.emitter : null));

  let clones = 0;
  const touched = new Set();

  for (const [emitter, emitterCells] of byEmitter) {
    const source = emitter.source;
    touched.add(source);

    // Largest piece to the real source; the rest become clones, animated alike (§6.2.4). A holed ring
    // is drawn whole (§6.2.1).
    const units = drawUnits(emitterCells);
    const [primaryUnit, ...rest] = units;
    const primary = primaryUnit.cell;
    // Holes and a darkness's cut need hard edges too: the soft-edge passes cannot take holes, and the
    // cut has a longer fade of its own (`clip.meshCut`).
    const bite = primary.clipped ? (primary.bite ?? null) : null;
    const split = (units.length > 1) || !!primaryUnit.holes || !!bite;

    if (clip.assign(
      source,
      primary.clipped ? primaryUnit.polygon : null,
      primary.clipped ? primaryUnit.holes : null,
      bite
    )) {
      restage.add(source);
    }
    // The other half of the hide below: every per-source flag is set both ways. Restaged on change:
    // core's light cache redraws only on a new `updateId`.
    if (clip.setHidden(source, false)) restage.add(source);
    // A split cell's pieces must abut with no fade.
    if (clip.setHardEdges(source, split)) restage.add(source);

    // §3.2.1's two zones, per cell (§10.7): `cell.base` is the ground where that piece is.
    const zonesFor = (cell) => {
      const base = cell.base ?? sceneTier;
      return withheld(levelsFor(emitter.emission, base), base);
    };

    const primaryZones = zonesFor(primary);
    if (clip.setLevel(source, primaryZones.inner, primaryZones.band, primaryZones.tiers)) {
      restage.add(source);
    }
    if (clip.setColorTiers(source, primaryZones.colorTiers ?? primaryZones.tiers)) restage.add(source);

    for (const { cell, polygon, holes } of rest) {
      clones++;
      const zones = zonesFor(cell);
      pool.fill({
        kind: "light",
        polygon,
        holes,
        x: source.x,
        y: source.y,
        elevation: source.elevation ?? 0,
        emission: emitter.emission,
        // Levels, tiers, attenuation, animation, and look, so the clone matches the piece the real
        // source kept (`base-lighting.mjs:312-318` reads attenuation).
        level: zones.inner,
        bandLevel: zones.band,
        tiers: zones.tiers,
        colorTiers: zones.colorTiers ?? zones.tiers,
        attenuation: source.data?.attenuation,
        color: source.data?.color ?? null,
        // Animated alike, `seed` keeping the pieces in phase.
        animation: source.data?.animation,
        seed: source.data?.seed,
        // See `pool.LOOK_KEYS`.
        look: source.data,
        // Passed in: `_initializeSoftEdges` runs inside `initialize()`.
        hardEdges: true,
      });
    }
  }

  // An emitter with no `clip` cell contributes nowhere (§3.3.1): its clip is cleared and its mesh
  // withheld, since a null clip alone means unclipped. From `allEmitters`, which still holds it.
  for (const entry of allEmitters()) {
    if (entry.isGlobal || touched.has(entry.source)) continue;
    if (clip.assign(entry.source, null)) restage.add(entry.source);
    // Restaged on change: see the matching line above.
    if (clip.setHidden(entry.source, true)) restage.add(entry.source);
  }

  return { clipped: byEmitter.size, clones };
}

/**
 * `reduced` cells: an emitter on sunken ground, with that floor's own radii (§3.6.1).
 *
 * @param {Cell[]} cells
 * @param {number} sceneTier
 * @returns {number} Clones drawn
 */
function drawReduced(cells, sceneTier) {
  let reduced = 0;
  for (const cell of cells) {
    if (cell.kind !== "reduced" || !cell.emitter) continue;
    reduced++;
    const base = cell.base ?? sceneTier;
    const zones = withheld(levelsFor(cell.emission, base), base);
    pool.fill({
      kind: "light",
      polygon: cell.polygon,
      x: cell.emitter.source.x,
      y: cell.emitter.source.y,
      elevation: cell.emitter.source.elevation ?? 0,
      emission: cell.emission,
      level: zones.inner,
      bandLevel: zones.band,
      tiers: zones.tiers,
      colorTiers: zones.colorTiers ?? zones.tiers,
      // As the `clip` clones.
      attenuation: cell.emitter.source.data?.attenuation,
      color: cell.emitter.source.data?.color ?? null,
      animation: cell.emitter.source.data?.animation,
      seed: cell.emitter.source.data?.seed,
      look: cell.emitter.source.data,
    });
  }
  return reduced;
}

/**
 * `stack` cells: a band overlap, drawn by cloning its lights. §3.2.1.
 *
 * Only with lights off the texture; otherwise `render/light-ramps.stackRampFor` draws it. One
 * clone per emitter, at its own origin, radii, and attenuation with the band raised, so
 * `MAX_COLOR` gives `max(falloff_i)` plus the rung and matches the curve outside.
 *
 * @param {Cell[]} cells
 * @param {number} sceneTier
 * @returns {number} Clones drawn
 */
function drawStacks(cells, sceneTier) {
  if (!showStacks() || lightRamps.isEnabled()) return 0;
  let stacked = 0;
  for (const cell of cells) {
    if (cell.kind !== "stack" || !cell.emitters?.length) continue;
    const base = cell.base ?? sceneTier;
    const band = levelForTier(cell.tier, base);
    for (const emitter of cell.emitters) {
      const source = emitter.source;
      stacked++;
      pool.fill({
        kind: "light",
        polygon: cell.polygon,
        holes: cell.holes,
        x: source.x,
        y: source.y,
        elevation: source.elevation ?? 0,
        emission: emitter.emission,
        level: levelForTier(emitter.emission?.tier ?? TIER.NORMAL, base),
        bandLevel: band,
        // The band at the overlap's tier; the inner zone the emitter's own (§6.2.9).
        tiers: { inner: emitter.emission?.tier ?? TIER.NORMAL, band: cell.tier, base },
        color: source.data?.color ?? null,
        // So the clone's curve matches the original's.
        attenuation: source.data?.attenuation,
        softEdges: !cell.holes?.length,
        animation: source.data?.animation,
        seed: source.data?.seed,
        look: source.data,
      });
    }
  }
  return stacked;
}

/**
 * `dark` cells: the region a suppressor governs.
 *
 * Its tier goes to the texture. Its darkness source is clipped to the region for Supernatural
 * Dark's violet and a chosen animation only ({@link darkeningPlan}).
 *
 * @param {Cell[]} cells
 * @param {number} sceneTier
 * @param {Set<object>} restage  Collects sources to re-initialize
 * @param {boolean} takeover  Global illumination's takeover, for the `darkCells` count
 * @returns {{fills: number, darkClones: number, darkCells: number, blanked: number}}
 */
function drawDarkness(cells, sceneTier, restage, takeover) {
  const bySuppressor = groupBy(cells, (cell) => (cell.kind === "dark" ? cell.suppressor : null));

  let fills = 0;
  let darkClones = 0;
  let darkCells = 0;
  let blanked = 0;
  const litSuppressors = new Set();

  // Every piece a darkness source draws. The violet fades at its edge but not where another piece
  // carries it on, so each is told the rest (`clip.setFade`).
  const violet = [];
  for (const [suppressor, suppressorCells] of bySuppressor) {
    for (const cell of suppressorCells) {
      const { strength, animationOnly } = darkeningPlan(sceneTier, cell.tier ?? TIER.DARK, suppressor.source);
      if (animationOnly || (strength > 0)) violet.push(cell.polygon);
    }
  }
  const others = (polygon) => violet.filter((other) => other !== polygon);

  for (const [suppressor, suppressorCells] of bySuppressor) {
    const source = suppressor.source;
    litSuppressors.add(source);

    suppressorCells.sort((a, b) => area(b.polygon) - area(a.polygon));
    const [primary, ...rest] = suppressorCells;
    const plan = darkeningPlan(sceneTier, primary.tier ?? TIER.DARK, source);
    const drawn = plan.animationOnly || plan.strength > 0;

    // Almost every darkness lands here: only Supernatural Dark is drawn by its source.
    if (!drawn) blanked++;
    else fills++;

    if (clip.assign(source, primary.clipped ? primary.polygon : null)) restage.add(source);
    clip.setFade(source, drawn ? others(primary.polygon) : null);
    clip.setStrength(source, plan.strength, plan.animationOnly);
    // Not drawing is the only off for a darkness source.
    clip.setHidden(source, !drawn);

    for (const cell of rest) {
      const clonePlan = darkeningPlan(sceneTier, cell.tier ?? TIER.DARK, source);
      // Decide before filling: a filled darkness clone that is not drawn would be a black disc (§6.2.3).
      if (!(clonePlan.animationOnly || clonePlan.strength > 0)) continue;

      darkClones++;
      const bounds = cell.polygon.getBounds();
      const clone = pool.fill({
        kind: "darkness",
        polygon: cell.polygon,
        x: bounds.x + bounds.width / 2,
        y: bounds.y + bounds.height / 2,
        // Pieces animate alike.
        animation: source.data?.animation,
        seed: source.data?.seed,
        fade: others(cell.polygon),
      });
      clip.setStrength(clone, clonePlan.strength, clonePlan.animationOnly);
    }

    // Counted here only for the readout; the painting itself is `render/paint.mjs`.
    if (takeover) darkCells += suppressorCells.filter((cell) => cell.tier !== undefined).length;
  }

  // A suppressor with no `dark` cell was wholly cancelled: stop it painting.
  for (const entry of registrySuppressors()) {
    if (litSuppressors.has(entry.source)) continue;
    if (clip.assign(entry.source, null)) restage.add(entry.source);
    clip.setFade(entry.source, null);
    clip.setStrength(entry.source, 0);
    clip.setHidden(entry.source, true);
  }

  return { fills, darkClones, darkCells, blanked };
}

/** Drop every clip and park every pooled source, restoring stock rendering. */
export function reset() {
  lastField = null;
  lastStats = null;
  if (!canvas?.ready) return;

  for (const source of [...canvas.effects.lightSources, ...canvas.effects.darknessSources]) {
    clip.assign(source, null);
    clip.setLevel(source, undefined);
    clip.setColorTiers(source, undefined);
    clip.setStrength(source, undefined);
    clip.setHidden(source, false);
    clip.setHardEdges(source, false);
    clip.setFade(source, null);
  }

  pool.begin();
  pool.finish();

  // Hand the scene's darkness level back to Foundry.
  tierPaint.invalidate();
  gradient.clear();
  darknessTexture.clear();

  // Safe here: with the renderer off, `rebuild()` returns at once.
  canvas.perception.update({ initializeLighting: true, refreshLighting: true });
}

export function registerSettings() {
  game.settings.register(MODULE_ID, SETTING_DARKNESS_ANIMATION, {
    name: "Animate ordinary darkness",
    hint:
      "An ordinary darkness is drawn by removing light, so it has no surface of its own and " +
      "an animation picked in its config does nothing. This draws one that contributes only " +
      "the animation, leaving the light level exactly where the rules put it. Applies only to " +
      "a darkness that has an animation set; a deeper darkness already animates.",
    scope: "world",
    // Console only: a performance escape hatch for animated darkness meshes.
    config: false,
    type: Boolean,
    default: true,
    onChange: () => rebuild({ force: true }),
  });

  game.settings.register(MODULE_ID, SETTING_SHOW_STACKS, {
    name: "Draw overlapping light bands brighter",
    hint:
      "Where two lights' outer bands overlap they raise the light level a further step. This " +
      "controls only whether that is drawn. The level is computed either way, so the readout, " +
      "what creatures can see, and every other rule still use it.",
    scope: "world",
    // Console only: `game.pf1Lighting.settings`.
    config: false,
    type: Boolean,
    default: true,
    onChange: () => rebuild({ force: true }),
  });

  game.settings.register(MODULE_ID, SETTING_RENDER, {
    name: "Render the lighting model",
    hint:
      "Draws the scene using this module's model instead of Foundry's: light clipped at darkness " +
      "boundaries, five brightness tiers, darkness-spell semantics. Requires 'Disable native " +
      "darkness suppression' to also be on.",
    scope: "world",
    // Console only: `game.pf1Lighting.settings`.
    config: false,
    type: Boolean,
    default: true,
    onChange: (value) => (value ? rebuild({ force: true }) : reset()),
  });
}

export function registerHooks() {
  // `refreshToken` keeps a walking torch current; an unchanged field makes each cheap.
  Hooks.on("initializeLightSources", schedule);
  Hooks.on("refreshToken", schedule);
  // A plain light does not request `initializeLighting` (`placeables/light.mjs:328`).
  Hooks.on("refreshAmbientLight", schedule);
  // A light re-initialized through its placeable (PF1's low-light resize) ends only in
  // `lightingRefresh` (§9.12).
  Hooks.on("lightingRefresh", schedule);

  // The scene's ambience (global illumination, darkness level, ambient colors), signaled at the end
  // of `EnvironmentCanvasGroup#initialize`. Per frame of a darkness animation it bails on the
  // field compare.
  Hooks.on("initializeCanvasEnvironment", schedule);

  // Deletion, which `refreshToken` cannot carry: a token's light and point of view both go.
  Hooks.on("deleteToken", schedule);

  Hooks.on("canvasReady", () => {
    lastField = null;
    if (!active()) return;
    rebuild({ force: true });
    // Again next tick: on a page load the first pass can precede the light sources.
    canvas.app?.ticker?.addOnce(() => rebuild({ force: true }));
  });

  Hooks.on("canvasTearDown", () => {
    lastField = null;
    lastStats = null;
    pool.dispose();
    // Drop references to meshes that go with the old canvas.
    darknessTexture.dispose();
  });
}

/**
 * Debug readout.
 *
 * Always reports whether the renderer is switched on.
 */
export function stats() {
  return {
    enabled: active(),
    nativeSuppressionDisabled: isNativeSuppressionDisabled(),
    ...(lastStats ?? { note: "no rebuild has run" }),
  };
}
