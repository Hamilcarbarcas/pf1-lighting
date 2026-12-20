/**
 * The renderer — DESIGN.md §6, §8.2 step 3.
 *
 * Takes `field()`'s cells and puts them on the screen. One job per cell kind:
 *
 *   `clip`     narrow the real source to the cell, so flicker, colour and falloff survive (§6.1).
 *              The point of the whole design.
 *   `reduced`  a pooled synthetic at the emitter's origin with its set tier lowered inward, so
 *              suppressed light keeps its gradient (§6.2.2).
 *   `dark`     the tier into the darkness-level texture (§7.0), plus the real darkness source
 *              clipped to the region for Supernatural Dark's violet and animation.
 *   `ambient`  the same texture, at the scene's own tier.
 *
 * Sources carry light, the texture carries the ground. A light source can only add, and composites
 * with `MAX_COLOR`, so nothing built out of one can express "one step dimmer than everything
 * around it". The texture is a number per fragment that every lighting and vision shader reads,
 * which is both weaker and exactly right — see `render/darkness-texture.mjs`.
 *
 * Everything is pooled (§9.5) and driven off the field's own staleness detection, so a frame in
 * which nothing changed costs one reference comparison.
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
import { TIER, stepTier, tierOf } from "../model/tiers.mjs";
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
 * The mirror of `render/paint.PAINTED_HOOK`, added 2026-08-28 for the same reason: a profiler needs
 * the cost per occurrence, and sampling `stats()` from a ticker cannot give it — a fresh object
 * every call, so no identity to compare and no way to tell a rebuild that ran from one that bailed
 * on the field compare.
 *
 * A hook rather than a callback because the listener is external by nature. Fired only on a real
 * rebuild, so a quiet frame stays free.
 */
export const REBUILT_HOOK = `${MODULE_ID}.rebuilt`;

/**
 * Draw band overlaps, or only *model* them.
 *
 * @remarks
 * §3.2.1's stacking is a rule about light levels and the model applies it unconditionally — the
 * readout, perception, the umbra and every mechanical consumer see a two-torch overlap as Normal
 * whatever this says. This controls only whether the renderer shows it, by cloning the participating
 * emitters at a raised level.
 *
 * Off by default (2026-08-24): the overlaps read oddly, and a light level that can be queried but
 * not seen is normal for this module — the whole §4.8 perception layer is built on it. Separating
 * the two costs one branch.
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
 * The hooks driving the renderer fire far above frame rate — `refreshAmbientLight` once per light
 * per refresh, and the lighting layer refreshes constantly while it is the active control layer.
 * Calling `rebuild` directly from each meant a full rebuild many times per frame whenever anything
 * changed, which is where the lag came from.
 *
 * Nothing is lost by deferring: the render only has to be right by the time the frame is drawn.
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
 * DESIGN.md §6.2.1, "Holes instead of cuts" (2026-12-06). The pieces of one ring share a domain and
 * so a base, which is what makes the first piece's zones right for the whole.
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
 * How hard a darkness source should darken, 0..1 — currently all-or-nothing.
 *
 * @remarks
 * A `PointDarknessSource` is not a dimmer, and using it as one failed. The attempt was to scale
 * `colorationAlpha` so a darkness on a lit map would take the area down exactly one tier. Three
 * things defeat it, none of them a tuning problem:
 *
 *   1. The shader darkens relative to what is already rendered, not relative to ambient. On ground
 *      already dim, any subtraction goes below the ambient floor, so the area reads darker than
 *      surrounding unlit ground rather than one step down.
 *   2. `enableVisionMasking` includes `|| !game.user.isGM` (`point-darkness-source.mjs:211`), so the
 *      same source renders differently for the GM than for a player. No alpha value reconciles that.
 *   3. It carries a padded `_visualShape` and a mesh scaled to the padded radius, built for
 *      rendering supernatural darkness specifically.
 *
 * So darkness sources do the one job they were designed for — Supernatural Dark — and every other
 * tier is expressed by clipping light away and writing the tier into the darkness-level texture
 * (§7.0). Both are exact rather than scaled approximations of an effect built for another purpose.
 *
 * The `ambientTier` parameter is kept because the signature reads as though it should matter and a
 * future two-band source (§3.3.1) may make it so; today it does not.
 *
 * Except for animation — §6.2.6 revisited, 2026-08-24. §6.2.6 recorded that an ordinary darkness
 * cannot animate: strength 0 withholds the mesh, and an animation is a fragment shader on a mesh. It
 * concluded a workaround was not worth a second source fighting the first over the same ground.
 *
 * That objection expired when §7.0 landed. The texture owns the ground's brightness, so there is no
 * fight: the source is not being asked to darken, only to draw. And the darkness shader has the dial
 * needed — the animation modifies `finalColor` before the intensity scale is applied
 * (`darkness-lighting.mjs:119`):
 *
 * ```glsl
 * finalColor *= (mix(color, color * 0.33, darknessLevel) * colorationAlpha);
 * ```
 *
 * So a small non-zero strength draws the mesh faintly: the animation plays, and the extra darkening
 * on top of the tier the texture already set is a tint rather than a second opinion.
 *
 * Opt-in per source, by the GM's own choice of animation. A darkness with no animation configured
 * stays as it was — no mesh, no cost, no tint — which is what makes a faint deliberate inaccuracy
 * acceptable here.
 */
function darkeningPlan(ambientTier, targetTier, source) {
  void ambientTier;
  // The one tier a darkness source is actually good at, at its authored strength.
  if (targetTier === TIER.SUPERNATURAL_DARK) return { strength: 1, animationOnly: false };
  // Nothing to animate, or the GM has not asked for one: no mesh, exactly as before.
  if (!source?.data?.animation?.type || !animateDarkness()) {
    return { strength: 0, animationOnly: false };
  }
  // Draw it, contributing nothing but the animation. `strength` is the tint toward the source's
  // authored colour; 0 leaves the ground exactly at the tier the texture set.
  return { strength: 0, animationOnly: true };
}

const animateDarkness = () => flag(SETTING_DARKNESS_ANIMATION);


/**
 * A light's two zones as Foundry lighting levels — DESIGN.md §3.2.1.
 *
 * @remarks
 * The whole content of the two-zone model on the render side. The inner zone provides a set tier and
 * maps straight across; the band raises the prevailing level, so its tier depends on what it sits on
 * and has to be computed rather than looked up.
 *
 * Both go through {@link levelForTier} rather than a table lookup, because Foundry's levels are
 * relative to the background and the background is no longer always Dark (§7.0). A torch on a
 * Normal-lit map, capped at Normal, has to resolve to `UNLIT` — paint the ground exactly as it is —
 * where a table lookup would ask for `BRIGHT` and overshoot.
 *
 * `base` is the scene's ambient tier rather than a per-pixel value, which is the approximation here:
 * the shader has one uniform per zone per source, so a band crossing two differently lit areas
 * paints one level throughout. It matters only where a band overlaps another light's inner zone, and
 * the model stays exact there regardless — §6.3's standing bargain, mechanics from the model and
 * appearance from the shader.
 *
 * @param {object|null} emission
 * @param {number} base - The ambient tier the band raises from
 * @returns {{inner: number|undefined, band: number|undefined}} Foundry lighting levels
 */
function levelsFor(emission, base) {
  if (!emission) return { inner: undefined, band: undefined, tiers: undefined };
  const bandTier = Math.max(
    base,
    Math.min(stepTier(base, emission.steps ?? 1), emission.cap ?? emission.tier)
  );
  return {
    inner: levelForTier(emission.tier, base),
    band: levelForTier(bandTier, base),
    // The same two zones as tiers, not a duplicate of the two above (§6.2.9). A Foundry lighting
    // level is an instruction — brighten relative to the ground — and the approximation named in
    // this function's note follows from that: `base` is one scalar per cell, so a level is only as
    // absolute as the background it is measured against. A tier is the answer outright, and
    // `clip.applyAbsoluteZones` turns it into the same pixel value the ground at that tier is
    // painted.
    tiers: { inner: emission.tier, band: bandTier, base },
  };
}

/**
 * Withhold a light's *illumination* contribution, leaving colour and animation.
 *
 * @remarks
 * §7.0 step 6. Once a light's brightness is a region in the darkness-level texture, the source
 * drawing it a second time is not a duplicate but a different shape. A Foundry light is a radial
 * falloff by construction (`FALLOFF` and `SWITCH_COLOR`, `base-lighting.mjs:341-347`), reaching its
 * nominal level only at the centre and interpolating toward the background everywhere else; painting
 * that over a flat tier region puts the falloff straight back and undoes the whole step.
 *
 * Nothing is hidden and nothing is patched. The zones are set equal to the ground the light stands
 * on, which is §6.2.9's `UNLIT` case: all three colours equal, `FRAGMENT_END` mixes toward the
 * background, the mesh paints exactly what the texture already said. The coloration layer is a
 * separate mesh with its own shader and is untouched, so a torch keeps its warmth and its flicker;
 * `canvas.visibility` reads a light's polygon rather than its illumination mesh, so what a creature
 * can see by is untouched too.
 *
 * With the takeover off — or step 6 off — this returns the zones unchanged and the light is drawn
 * exactly as Foundry would.
 */
function withheld(zones, base) {
  if (!lightRamps.isEnabled()) return zones;
  void base;
  // `tiers: undefined` is the whole of the fix (2026-08-27, found by bisecting the layers: hiding
  // the light illumination meshes removed a hard line the brightness field did not contain).
  //
  // The first version passed `{inner: base, band: base, base}`, which looks like the same statement
  // — this light is no brighter than its ground — and is not. §6.2.9's absolute path answers it by
  // setting `computeIllumination = false` and handing the shader three constant colours, so the mesh
  // painted `tierColor(base)` flat across the light's whole footprint. The ground under it is not
  // flat: a darkness overlapping the light is Dark in the texture, illumination composites
  // `MAX_COLOR`, and a constant at the ambient level beats it. The light was re-lighting the very
  // region the model had darkened, cut off hard at its clip boundary — exactly where the line was.
  //
  // Leaving `tiers` unset keeps `computeIllumination = true`, so `computedBackgroundColor` is
  // sampled per fragment from the darkness-level texture. `getCorrectedColor(UNLIT)` then returns
  // that same per-fragment value for all three zones and `FRAGMENT_END` mixes it with itself: the
  // mesh paints what the texture already said, everywhere, contributing nothing at any brightness.
  // The colour still follows the light's real zones (`clip.setColorTiers`).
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
    // Only on an explicit call. The hooks fire constantly and would drown the console.
    if (force) {
      ui.notifications?.warn(t("Notify.RendererOff"));
    }
    return null;
  }

  if (!isNativeSuppressionDisabled()) {
    // Without this, Foundry clips light at darkness boundaries before the model ever sees it, so the
    // rendered cells are computed from already-suppressed geometry.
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

  pool.begin();

  // --- `clip` — group by emitter, since a cell may have been split into several rings
  //     (§6.2.1) and a source can only hold one shape. ---
  const byEmitter = new Map();
  for (const cell of current.cells) {
    if (cell.kind !== "clip" || !cell.emitter) continue;
    const list = byEmitter.get(cell.emitter) ?? [];
    list.push(cell);
    byEmitter.set(cell.emitter, list);
  }

  let clones = 0;
  const touched = new Set();
  const restage = new Set();

  for (const [emitter, cells] of byEmitter) {
    const source = emitter.source;
    touched.add(source);

    // Largest piece to the real source; the rest become clones carrying the same animation config,
    // so a split torch still flickers as one torch (§6.2.4). A piece of a holed ring is drawn as the
    // ring, holes and all, so a tent or a darkness inside a light no longer cuts it (§6.2.1).
    const units = drawUnits(cells);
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
    // The other half of the hide below: a source put out on one rebuild and lit again on the next
    // has to be told, or it stays dark for the rest of the session. Every per-source flag this file
    // sets needs both directions — the same rule as `pool.fill`'s. Restaged on change, since a
    // hidden light's reveal is withheld too and core's light cache redraws only on a new `updateId`.
    if (clip.setHidden(source, false)) restage.add(source);
    // A split cell's pieces must abut with no fade, or the seam shows — a dark line if they meet, a
    // bright one if they overlap (coloration blends additively).
    if (clip.setHardEdges(source, split)) restage.add(source);

    // §3.2.1's two zones, onto Foundry's two level-correction uniforms. The inner zone paints its
    // set tier; the band paints one rung up from the ambient it sits on, ceiling `cap`. Where two
    // bands overlap the shader cannot sum — `MAX_COLOR` — and the `stack` cells handle it through
    // the darkness texture instead.
    //
    // Per cell, not per emitter, since §10.7. `levelForTier` returns `UNLIT` whenever the light's
    // tier is no better than the ground it stands on, so a torch is correctly invisible at noon —
    // and a torch in a room a region has made Dark is not, even though the scene outside is still
    // Bright. `cell.base` is the ambient where that piece of the cell actually is; `sceneTier` is
    // the answer on every scene with no ambient region, which is most of them.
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
      const clone = pool.fill({
        kind: "light",
        polygon,
        holes,
        x: source.x,
        y: source.y,
        elevation: source.elevation ?? 0,
        emission: emitter.emission,
        // The three the clone was missing, each with its own artefact (2026-08-25: a seam on the
        // light, and the far side of the annulus brighter).
        //
        // Without `level`/`bandLevel` the clone painted at Foundry's stock lighting levels instead
        // of §3.2.1's corrected ones, so the cloned piece read a rung brighter than the piece the
        // real source kept — showing up on the side away from the light, that being the larger
        // remainder when a darkness sits off-centre.
        //
        // Without `attenuation` its falloff curve was a different function from the original's, so
        // the two pieces did not meet: the seam. `SWITCH_COLOR` and `FALLOFF` both read it
        // (`base-lighting.mjs:312-318`), which is why the `stack` clones below already pass it.
        level: zones.inner,
        bandLevel: zones.band,
        // §6.2.9 — the absolute half of the same two zones. A clone carrying only the levels would
        // paint relative while the piece the real source kept painted absolute: the seam this list
        // of properties exists to prevent.
        tiers: zones.tiers,
        colorTiers: zones.colorTiers ?? zones.tiers,
        attenuation: source.data?.attenuation,
        color: source.data?.color ?? null,
        // The comment above claimed this for months and the code never did it. A split cell's
        // clones were built with no `animation`, so an animated light stopped animating at the cut —
        // the one place §6.2.1's invisible seam stops being true, a static piece next to a
        // flickering one being two different lights rather than a seam (2026-08-23: the annulus
        // split is invisible until the light animates).
        //
        // `seed` rides along so the pieces stay in phase; without it each clone starts its own cycle
        // and the cut shows as a beat rather than a line.
        animation: source.data?.animation,
        seed: source.data?.seed,
        // Coloration, luminosity and the rest: without them the clone drew at the class defaults and
        // the cut showed as an arc on any light set otherwise (2026-12-06). See `pool.LOOK_KEYS`.
        look: source.data,
        // Passed in, not set afterwards. `_initializeSoftEdges` runs inside `initialize()`, so the
        // old `clip.setHardEdges(clone, true)` here landed a rebuild too late — and on a pooled
        // source it then never cleared. See the note in `pool.fill`.
        hardEdges: true,
      });
    }
  }

  // An emitter with no `clip` cell contributes nowhere — standing inside a darkness that puts it
  // out (§3.3.1), or covered by a suppressor across every inch it reaches. It has no cells, so it is
  // not reachable from `current.cells`; the registry is the only place it still exists.
  //
  // Clearing the clip is not enough, and on its own is the opposite of the fix: a null clip means
  // unclipped, so a light that should contribute nothing rendered its full circle, which is how a
  // torch inside a darkness went on lighting the ground beyond the bubble (2026-08-25). The clip is
  // cleared so no stale polygon lingers, and the mesh is then withheld, which is the only thing that
  // stops a source drawing.
  //
  // `allEmitters` is the full list on purpose: an emitter just put out has to be reached in order to
  // be hidden, and `activeEmitters` no longer contains it.
  for (const entry of allEmitters()) {
    if (entry.isGlobal || touched.has(entry.source)) continue;
    if (clip.assign(entry.source, null)) restage.add(entry.source);
    // Restaged on change: see the matching line above.
    if (clip.setHidden(entry.source, true)) restage.add(entry.source);
  }

  // --- `reduced` — the emitter's own geometry at a lowered set tier (§3.2.1). ---
  //
  // Was a radius shift (§6.2.2) until the two zones stopped meaning the same thing. Reduction is now
  // a change of level, so the light keeps both radii and paints dimmer: closer to the rule and one
  // fewer transformation to get wrong.
  let reduced = 0;
  for (const cell of current.cells) {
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
      // Same reason as the `clip` clones above: attenuation drives both `SWITCH_COLOR` and
      // `FALLOFF`, so omitting it gives the fill a different curve from the light it stands in for.
      // Harmless while `reduced` stays unreachable under the `darkness` preset.
      attenuation: cell.emitter.source.data?.attenuation,
      color: cell.emitter.source.data?.color ?? null,
      look: cell.emitter.source.data,
    });
  }

  // --- `stack` — a band overlap, drawn by cloning the lights that made it. §3.2.1. ---
  //
  // Not a fill, and the reason is the shape of a light rather than its brightness. The first version
  // wrote the overlap into the darkness-level texture as a flat region at the summed tier, which is
  // what the model says is there and looked wrong anyway: `SWITCH_COLOR` blends a light's two zones
  // across 72% of its ratio at the default attenuation (`base-lighting.mjs:312-318`) and `FALLOFF`
  // ramps the outer half on top, so a Foundry light is very nearly all gradient. A plateau butted
  // against that reads as a step however accurate its value — 2026-08-23, twice, before the cause
  // was traced to the flatness rather than the number.
  //
  // So the overlap is drawn with the same curve it has to meet: one clone per participating emitter,
  // at that emitter's own origin, radii and attenuation, clipped to the region and with its band
  // level raised to the resolved tier. `MAX_COLOR` across the clones gives `max(falloff_i)` with the
  // rung added, the same function as `max(falloff_i)` just outside the boundary — so the two sides
  // differ by a level and not by a shape, and the soft edge has something to blend.
  //
  // One clone per emitter, not one per region: a single clone would only match wherever that light
  // happened to be the strongest of them.
  //
  // Superseded by `render/light-ramps.stackRampFor` once the lights are in the texture (2026-08-27),
  // those areas being incorporated into `render.texture` rather than illuminated individually.
  //
  // The clones below draw on the illumination layer with a constant tier colour, the exact path
  // §6.4.6's `withheld()` found re-lights a region and cuts off hard at its clip boundary — and they
  // were not revisited when §7.0 step 6 moved every other light into the field. Running both would
  // also paint the overlap twice by two mechanisms that disagree about shape.
  //
  // Kept for the `lightsInTexture: false` path, where the note above about flat fills reading as a
  // step against a Foundry falloff still holds and these clones are still the right answer.
  let stacked = 0;
  const drawStacks = showStacks() && !lightRamps.isEnabled();
  for (const cell of current.cells) {
    if (!drawStacks) break;
    if (cell.kind !== "stack" || !cell.emitters?.length) continue;
    const base = cell.base ?? sceneTier;
    const band = levelForTier(cell.tier, base);
    for (const emitter of cell.emitters) {
      const source = emitter.source;
      stacked++;
      pool.fill({
        kind: "light",
        polygon: cell.polygon,
        x: source.x,
        y: source.y,
        elevation: source.elevation ?? 0,
        emission: emitter.emission,
        level: levelForTier(emitter.emission?.tier ?? TIER.NORMAL, base),
        bandLevel: band,
        // The overlap's resolved tier is the band's; the inner zone stays the emitter's own, so a
        // clone keeps the two-zone shape it is cloning. §6.2.9.
        tiers: { inner: emitter.emission?.tier ?? TIER.NORMAL, band: cell.tier, base },
        color: source.data?.color ?? null,
        // The three that make the clone's curve identical to the original's. Attenuation drives both
        // `SWITCH_COLOR` and `FALLOFF`, so a default here would reintroduce the step this removes.
        attenuation: source.data?.attenuation,
        softEdges: true,
        // A flickering torch's contribution to the overlap has to flicker with it, or the region
        // reads as a static patch pinned over moving light — the same failure the split cell's
        // clones had before they carried `animation`.
        animation: source.data?.animation,
        seed: source.data?.seed,
        look: source.data,
      });
    }
  }

  // `ambient` and `dark` cells do not belong to this pass: they say how bright the ground is, which
  // goes to the darkness-level texture and is observer-relative once umbra is painted (§4.3). That
  // runs on a different clock — see `render/paint.mjs`, called once at the end.
  const takeover = ambientTakeover.isEnabled();

  // --- `dark` — the region a suppressor governs. Two things happen to it. ---
  //
  // Its tier goes to the darkness-level texture, collected below into `paint`. That is what makes
  // the ground read as Dim, Dark or anything else.
  //
  // Its darkness source is separately clipped to the region, for the one job a darkness source is
  // good at: Supernatural Dark's violet, and the animation the GM chose. It is not a dimmer and
  // cannot be made into one — see {@link darkeningPlan} — so every other tier withholds the mesh and
  // leaves the paint to the texture.
  const bySuppressor = new Map();
  for (const cell of current.cells) {
    if (cell.kind !== "dark" || !cell.suppressor) continue;
    const list = bySuppressor.get(cell.suppressor) ?? [];
    list.push(cell);
    bySuppressor.set(cell.suppressor, list);
  }

  let fills = 0;
  let darkClones = 0;
  let darkCells = 0;
  let blanked = 0;
  const litSuppressors = new Set();
  const ambientTier = sceneTier;

  // Every piece a darkness source draws. The violet fades at its edge but not where another piece
  // carries it on, so each is told the rest (`clip.setFade`).
  const violet = [];
  for (const [suppressor, cells] of bySuppressor) {
    for (const cell of cells) {
      const { strength, animationOnly } = darkeningPlan(ambientTier, cell.tier ?? TIER.DARK, suppressor.source);
      if (animationOnly || (strength > 0)) violet.push(cell.polygon);
    }
  }
  const others = (polygon) => violet.filter((other) => other !== polygon);

  for (const [suppressor, cells] of bySuppressor) {
    const source = suppressor.source;
    litSuppressors.add(source);

    cells.sort((a, b) => area(b.polygon) - area(a.polygon));
    const [primary, ...rest] = cells;
    const plan = darkeningPlan(ambientTier, primary.tier ?? TIER.DARK, source);
    const drawn = plan.animationOnly || plan.strength > 0;

    // Strength 0 is the way to render nothing — no degenerate geometry needed. An earlier version
    // blanked the shape instead, which was unnecessary and unsafe (see the aliasing note in
    // `clip._createShapes`).
    //
    // Almost everything lands here: only Supernatural Dark is drawn by a darkness source. Every
    // other tier is painted by the darkness-level texture (§7.0), which darkens by a number rather
    // than by scaling an effect built to darken to black.
    if (!drawn) blanked++;
    else fills++;

    if (clip.assign(source, primary.clipped ? primary.polygon : null)) restage.add(source);
    clip.setFade(source, drawn ? others(primary.polygon) : null);
    clip.setStrength(source, plan.strength, plan.animationOnly);
    // Alpha alone does not stop a darkness source drawing (measured 2026-08-22), and lowering it
    // makes the darkness harder rather than fainter, so not drawing is the only off.
    clip.setHidden(source, !drawn);

    for (const cell of rest) {
      const clonePlan = darkeningPlan(ambientTier, cell.tier ?? TIER.DARK, source);
      // Decide before filling, not after. Almost every `dark` cell resolves to not drawn, and a
      // pooled darkness source that is not drawn is not a cheap no-op but a black disc, since
      // neither strength nor alpha turns a darkness source off (§6.2.3). The earlier version filled
      // unconditionally and set only the strength, so every piece of a split `dark` cell but the
      // largest rendered at full darkness. A darkness enclosing another darkness is an annulus, an
      // annulus is always split, so it always showed the cut (2026-08-25).
      if (!(clonePlan.animationOnly || clonePlan.strength > 0)) continue;

      darkClones++;
      const bounds = cell.polygon.getBounds();
      const clone = pool.fill({
        kind: "darkness",
        polygon: cell.polygon,
        x: bounds.x + bounds.width / 2,
        y: bounds.y + bounds.height / 2,
        // A split cell's pieces have to carry the animation too, or the darkness roils on one side
        // of the cut and sits still on the other — the same failure the light clones had.
        animation: source.data?.animation,
        seed: source.data?.seed,
        fade: others(cell.polygon),
      });
      clip.setStrength(clone, clonePlan.strength, clonePlan.animationOnly);
    }

    // Counted here only for the readout; the painting itself is `render/paint.mjs`.
    if (takeover) darkCells += cells.filter((cell) => cell.tier !== undefined).length;
  }

  // A suppressor with no `dark` cell was wholly cancelled — by a daylight, or by light it cannot
  // touch covering all of it. Stop it painting, without touching its geometry.
  for (const entry of registrySuppressors()) {
    if (litSuppressors.has(entry.source)) continue;
    if (clip.assign(entry.source, null)) restage.add(entry.source);
    clip.setFade(entry.source, null);
    clip.setStrength(entry.source, 0);
    clip.setHidden(entry.source, true);
  }

  pool.finish();

  // §7.0 / §4.3 — the ground's tiers, clamped for whoever is looking. Forced, because the
  // field just changed and `repaint` compares against the field it last painted.
  const painted = tierPaint.repaint({ force: true })?.painted ?? 0;

  // Re-run `_createShapes` on exactly the sources whose clip changed, by calling `initialize()` with
  // no data — that skips the data update but still rebuilds the shape
  // (`base-effect-source.mjs:206-224`).
  //
  // Deliberately not `perception.update({initializeLighting: true})`, the obvious way to do it: that
  // fires the `initializeLightSources` hook, which calls this function, which re-initialises
  // sources, which allocates fresh unclipped polygons, which changes the field signature, which
  // recomputes the field, which rebuilds — forever. Re-initialising directly stays inside the tick.
  const tBuild = performance.now();
  for (const source of restage) source.initialize();
  const tRestage = performance.now();
  // `initialize` reallocates every one of those sources' `shape`, and shapes are the field's
  // signature, so without this the field recomputes next frame purely because of the re-mesh,
  // restages again, and the two chase each other at frame rate on an idle scene. See `field.resync`.
  if (restage.size) field.resync();
  // `refreshVision` because the texture's second mesh per region lives in the visibility mask
  // (`vision.light.global.meshes`), and its `ERASE` blend is assigned by
  // `#refreshDynamicIllumination`, which only runs inside a visibility refresh. Without it a newly
  // painted region darkens but stays revealed by global light.
  canvas.perception.update({ refreshLighting: true, refreshVision: takeover });

  lastStats = {
    ms: +(performance.now() - t0).toFixed(2),
    clipped: byEmitter.size,
    clones,
    reduced,
    // §3.2.1 — synthetic clones drawn for band overlaps. Counts clones, not regions: a two-band
    // overlap contributes two, both curves being needed to match the boundary.
    stacked,
    fills,
    darkClones,
    // §7.0. `dark` cells handed to the texture — above zero is the observable proof that a darkness
    // on a lit map is being drawn rather than merely computed.
    darkCells,
    // Cells handed to the darkness-level texture — `ambient` plus `dark`. Zero with the
    // takeover on means the field produced neither, which is a model question, not a paint one.
    painted,
    blanked,
    // The §9.5 line: how much of a rebuild is `source.initialize()`. Source construction measured as
    // the dominant cost in the whole module, and `restaged` is the count that predicts it — a
    // rebuild whose `restageMs` dwarfs `buildMs` is paying for re-meshing rather than for any of the
    // boolean algebra above. Split out 2026-08-28, when fixing the paint pass exposed this as the
    // next thing in the way.
    restaged: restage.size,
    restageMs: +(tRestage - tBuild).toFixed(2),
    buildMs: +(tBuild - t0).toFixed(2),
    pool: pool.stats(),
  };
  Hooks.callAll(REBUILT_HOOK, lastStats);
  return lastStats;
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

  // Hand the scene's own darkness level back to Foundry. Meshes left painted would outlive the
  // renderer being switched off, and they are the one piece of state here living in a container
  // whose owner never asked for it.
  tierPaint.invalidate();
  gradient.clear();
  darknessTexture.clear();

  // Safe to use the broad signal here: with the renderer off the hook's `rebuild()` call returns
  // immediately, so there is no cycle to fall into.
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
    // No control surface since 2026-08-29: it does nothing visually with no animation set.
    // {@link darkeningPlan} tests `source.data.animation.type` before it tests this, so a darkness
    // with no animation configured already yields `strength: 0, animationOnly: false` and no mesh is
    // built. The switch is a second way to decline a feature the GM opts into per source by picking
    // an animation — the row §10.6 removed eight others for.
    //
    // Kept as a switch rather than deleted, because the `animationOnly` path builds a mesh per
    // animated darkness and clones it per cell (see below), which is real per-frame cost. That makes
    // it an escape hatch worth having after §9.8's performance pass, reachable from the console —
    // `game.pf1Lighting.settings("darknessAnimationStrength", false)`.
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
    // No control surface (2026-08-26): the switch was a development bisection aid.
    // Functionality stays, reachable from the console — see `game.pf1Lighting.settings`.
    config: false,
    type: Boolean,
    // `true` since 2026-08-27, when the overlap moved into the brightness field. It defaulted to
    // `false` for as long as the only implementation was the illumination clones below, which is why
    // two lights never visibly brightened each other and why the model and the picture disagreed for
    // months without a bug being hit — the feature was simply switched off.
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
    // No control surface (2026-08-26): the switch was a development bisection aid.
    // Functionality stays, reachable from the console — see `game.pf1Lighting.settings`.
    config: false,
    type: Boolean,
    // Flipped from `false` with the control. See `suppression.mjs` for the reasoning.
    default: true,
    onChange: (value) => (value ? rebuild({ force: true }) : reset()),
  });
}

export function registerHooks() {
  // Same signals as the overlay, for the same reason: `initializeLightSources` does not fire for an
  // ordinary light-bearing token moving, so `refreshToken` keeps a walking torch's cells current.
  // Both are cheap because `field.get()` returns the same object when nothing changed and `rebuild`
  // bails on that.
  Hooks.on("initializeLightSources", schedule);
  Hooks.on("refreshToken", schedule);
  // Needed because a plain light does not request `initializeLighting` — only one that creates edges
  // does (`placeables/light.mjs:328`). Without this, dropping a dragged light left the render
  // showing its old position until something unrelated fired.
  Hooks.on("refreshAmbientLight", schedule);
  // A light re-initialised through its placeable (`initializeLightSource`, which is how PF1 resizes
  // every light for low-light vision after a selection change) fires none of the hooks above; it
  // only requests `refreshLighting`, which ends in `lightingRefresh`. Without it a GM deselecting a
  // token kept the selected token's low-light radii in the render until something unrelated fired
  // (DESIGN.md §9.12; masked until then by the repeat recomputes that section removed).
  Hooks.on("lightingRefresh", schedule);

  // The scene's own ambience — global illumination, darkness level, ambient colours. None of the
  // three above fire for it, and the render was only ever kept current by accident: a scene change
  // ends in `canvas.environment.initialize()`, which requests `refreshVision`, which reaches
  // `CanvasVisibility#restrictVisibility`, which sets a render flag on *every token placeable* — so
  // `refreshToken` fired once per token and the schedule above caught it.
  //
  // On a scene with no tokens that loop is empty and nothing fires at all, which is the bug
  // (2026-09-15: turning global illumination on or off did nothing until a token was dropped). The
  // path is doubly unreliable: `Scene##onUpdate` tests `changedKeys.has("globalLight")`, but a v13
  // scene's flat key is `environment.globalLight.enabled`, so the `canvas.perception.initialize()`
  // that would have fired `initializeLightSources` is never reached either.
  //
  // `initializeCanvasEnvironment` is the direct signal, called at the end of
  // `EnvironmentCanvasGroup#initialize` for every one of those changes. It also fires per frame of a
  // darkness animation, which costs nothing: `ambientBrightness()` is quantised to a tier, so the
  // field signature only moves on a crossing and every other frame bails on the reference compare.
  Hooks.on("initializeCanvasEnvironment", schedule);

  // Deletion, which is the one token change `refreshToken` structurally cannot carry: the placeable
  // is torn down before anything could set a render flag on it, so the hook that wakes this for
  // every other token event fires for the last time *before* the token is gone.
  //
  // Both halves of a rebuild move when a token goes. A token carrying a light drops an emitter, so
  // the field changes; a token that was the observer drops a vision source, so `render/paint.mjs`'s
  // clamp changes. `model/registry.mjs` already invalidates on this hook — it is only the asking
  // that was missing, the same shape as the `initializeCanvasEnvironment` gap above.
  //
  // The symptom was deleting the last token on a scene leaving that token's own point of view
  // painted, and nothing shifting it until another token was placed or the scene reloaded
  // (2026-09-15). `paint`'s signature is `[field, ...los]`, so the vanished source *is* detectable —
  // the pass simply never ran again.
  Hooks.on("deleteToken", schedule);

  Hooks.on("canvasReady", () => {
    lastField = null;
    if (!active()) return;
    rebuild({ force: true });
    // Again on the next tick. On a page load the first pass can land before Foundry has finished
    // creating light sources, and if nothing subsequently fires one of the module's hooks the render
    // stays unapplied until the setting is toggled — which is what happened on F5.
    canvas.app?.ticker?.addOnce(() => rebuild({ force: true }));
  });

  Hooks.on("canvasTearDown", () => {
    lastField = null;
    lastStats = null;
    pool.dispose();
    // The containers the meshes live in belong to the old canvas and go with it, so this is about
    // dropping the module's references: a pooled entry pointing at a destroyed mesh would be handed
    // straight back out on the next scene.
    darknessTexture.dispose();
  });
}

/**
 * Debug readout.
 *
 * Always reports whether the renderer is switched on. `null` alone could not distinguish disabled
 * from ran-and-did-nothing, which cost a diagnostic round trip.
 */
export function stats() {
  return {
    enabled: active(),
    nativeSuppressionDisabled: isNativeSuppressionDisabled(),
    ...(lastStats ?? { note: "no rebuild has run" }),
  };
}
