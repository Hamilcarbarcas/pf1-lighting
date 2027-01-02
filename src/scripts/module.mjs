/**
 * pf1-lighting: entry point. Hook wiring, in dependency order, and the `game.pf1Lighting` debug
 * surface.
 */

import { MODULE_ID } from "./constants.mjs";
import { evaluate, gatherEmitters, gatherSuppressors, contest } from "./model/evaluate.mjs";
import { brightnessAt, contributionAt, emissionOf } from "./model/ramp.mjs";
import * as registry from "./model/registry.mjs";
import * as field from "./model/field.mjs";
import * as areas from "./model/areas.mjs";
import * as spill from "./model/spill.mjs";
import * as geodesic from "./model/geodesic.mjs";
import * as geodesicOverlay from "./ui/geodesic-overlay.mjs";
import * as spillConfig from "./ui/spill-config.mjs";
import * as tiers from "./model/tiers.mjs";
import { stack as stackEmitters } from "./model/contest.mjs";
import * as suppression from "./suppression.mjs";
import * as settingsCache from "./settings-cache.mjs";
import * as perception from "./vision/perception.mjs";
import * as detection from "./vision/detection.mjs";
import * as blindness from "./vision/blindness.mjs";
import * as llv from "./vision/llv.mjs";
import * as senses from "./vision/senses.mjs";
import * as sightless from "./vision/sightless.mjs";
import * as observer from "./vision/observer.mjs";
import * as motion from "./vision/motion.mjs";
import * as umbra from "./vision/umbra.mjs";
import * as umbraEdges from "./vision/umbra-edges.mjs";
import * as publish from "./vision/publish.mjs";
import * as umbraMask from "./vision/umbra-mask.mjs";
import * as withheld from "./withheld.mjs";
import * as revealed from "./revealed.mjs";
import * as unexplored from "./unexplored.mjs";
import * as sunken from "./model/sunken.mjs";
import * as readout from "./ui/readout.mjs";
import * as cellOverlay from "./ui/cell-overlay.mjs";
import * as lightConfig from "./ui/light-config.mjs";
import * as sceneConfig from "./ui/scene-config.mjs";
import * as publicApi from "./api.mjs";
// Self-registering on roll-bonuses' ready hook; inert without that module (§13).
import "./roll-bonuses-target.mjs";
import * as presets from "./model/presets.mjs";
import * as presetEditor from "./ui/preset-editor.mjs";
import * as companion from "./model/companion.mjs";
import * as lightingSocket from "./socket.mjs";
import * as tokenHud from "./ui/token-hud.mjs";
import * as tileHud from "./ui/tile-hud.mjs";
import * as inventoryLight from "./ui/inventory-light.mjs";
import * as tileConfig from "./ui/tile-config.mjs";
import * as emitterPip from "./ui/emitter-pip.mjs";
import * as lightItems from "./model/light-items.mjs";
import * as carry from "./model/carry.mjs";
import * as buffDriver from "./model/buff-driver.mjs";
import * as itemDescriptor from "./ui/item-descriptor.mjs";
import * as lightItemEditor from "./ui/light-item-editor.mjs";
import * as testVision from "./ui/test-vision.mjs";
import * as effectsWindow from "./ui/effects-window.mjs";
import * as visuals from "./ui/visuals.mjs";
import * as clip from "./render/clip.mjs";
import * as pool from "./render/pool.mjs";
import * as renderer from "./render/renderer.mjs";
import * as desaturate from "./render/desaturate.mjs";
import * as colorationBlend from "./render/coloration-blend.mjs";
import * as greyscale from "./render/greyscale.mjs";
import * as darknessMask from "./render/darkness-mask.mjs";
import * as obstructed from "./render/obstructed.mjs";
import * as attenuatedRender from "./render/attenuated.mjs";
import * as ambient from "./render/ambient.mjs";
import * as soften from "./render/soften.mjs";
import * as darknessTexture from "./render/darkness-texture.mjs";
import * as gradient from "./render/gradient.mjs";
import * as transition from "./render/transition.mjs";
import * as fieldBlur from "./render/texture-blur.mjs";
import * as wallMask from "./render/wall-mask.mjs";
import * as lightRamps from "./render/light-ramps.mjs";
import * as tierPaint from "./render/paint.mjs";
import * as levels from "./render/levels.mjs";
import { spikeFile } from "./spike-loader.mjs";

// `spike/` loads on first use (`spike-loader.mjs`).
const synthetic = spikeFile("./spike/synthetic.mjs");
const bench = spikeFile("./spike/bench.mjs");
const churn = spikeFile("./spike/churn.mjs");
const subdivide = spikeFile("./spike/subdivide.mjs");
const probe = spikeFile("./spike/probe.mjs");
const darknessLevel = spikeFile("./spike/darkness-level.mjs");

Hooks.once("init", () => {
  // The API goes up first, at `init` rather than `ready` (§11.2).
  // Published in `ready`, it would race every consumer's own `ready` on module load order.
  publicApi.publish();

  // Before any `registerSettings` call: invalidation must be listening before anything writes.
  settingsCache.registerHooks();

  // Before anything reads a tier. The region behavior's data model and icon; its label comes from
  // `lang/en.json` (`areas.registerBehavior`).
  areas.registerBehavior();

  suppression.registerSettings();
  readout.registerSettings();
  readout.registerKeybindings();
  cellOverlay.registerSettings();
  renderer.registerSettings();
  desaturate.registerSettings();
  // Overlapping lights take the strongest tint rather than adding (§6.4.9). Patched at `init`,
  // before any light source builds its meshes.
  colorationBlend.registerSettings();
  colorationBlend.install();
  // Greyscale as a region rather than a screen (§6.2.11): Foundry's five desaturation routes zeroed,
  // one pass on `canvas.environment` in their place. Registered before `visuals`, which reads the fog
  // dial by name.
  greyscale.registerSettings();
  darknessMask.registerSettings();
  obstructed.registerSettings();
  ambient.registerSettings();
  // The tier → darkness-level table, as four world settings (§10.5). Registered before
  // anything reads a tier so the stored table is in force from the first query.
  levels.registerSettings();
  // The preset table (§10.2). A stored object rather than a row in the flat list, so its control
  // surface is a menu.
  presets.registerSettings();
  // The light-item table and the fuel-use switch (§12.8). After `presets`, since an entry names a
  // preset and `resolve` drops one whose preset the world has deleted.
  lightItems.registerSettings();
  // The badge on a token carrying a light effect (§12.9.2). Per user.
  emitterPip.registerSettings();
  // Both menus, after both keys. Foundry lists menus in registration order, so this pair is also the
  // order they appear in: the light sources a table actually touches ahead of the presets behind
  // them. Splitting the menus from their keys is what lets that order be chosen freely.
  lightItemEditor.registerSettings();
  presetEditor.registerSettings();
  // The appearance numbers, edited in their own window (§10.6). Registered after the
  // modules that own the keys, so the menu never opens on a key that does not exist yet.
  soften.registerSettings();
  // One width for every brightness boundary (§6.4.3), before the producers that read it.
  transition.registerSettings();
  // Whether that width is delivered by blurring the whole field or by a gradient per region
  // (§6.4.4).
  fieldBlur.registerSettings();
  // Observer-relative *drawing*: ground the viewer cannot see is painted Dark, the same
  // treatment an umbra already gets (§4.3.1). Registered here, where `paint` reads it.
  tierPaint.registerSettings();
  // A light's zones painted at a fixed brightness per tier rather than relative to the ground
  // beneath them (§6.2.9). Registered here, where `_updateCommonUniforms` reads it.
  clip.registerSettings();
  clip.patchColoration();
  // The step past that: a light's brightness drawn as a region in the same map the ground uses,
  // instead of as Foundry's radial falloff (§7.0 step 6).
  lightRamps.registerSettings();
  perception.registerSettings();
  blindness.registerSettings();
  llv.registerSettings();
  senses.registerSettings();
  umbra.registerSettings();
  observer.registerSettings();
  motion.registerSettings();
  // §3.4's six numbers, and the window that edits them (§10.10). Same rule as the menus below:
  // the keys are registered here, by the module that reads them, before the menu that edits them
  // by name.
  spill.registerSettings();
  // §3.4.1's one number, registered before the window that edits it by name.
  geodesic.registerSettings();
  spillConfig.registerSettings();
  // Last of the menus, after `levels`, `soften`, and `blindness`: it reads their keys by name.
  visuals.registerSettings();
  observer.registerKeybindings();
  observer.registerSceneControls();
  // Hides its client-scoped settings row from players at `ready`.
  observer.registerHooks();
  motion.registerHooks();

  // The vision layer's verdicts, injected so the dependency runs one way (`setVisionModel`).
  suppression.setVisionModel({
    blinds: blindness.modelBlinds,
    darkSightRadius: blindness.darkSightRadius,
    // Narrower: only blindsight survives the blinded condition (`blindness.blindsightRadius`).
    blindsightRadius: blindness.blindsightRadius,
    darkSightBrightness: blindness.darkSightBrightness,
    // §4.5.4: no visual sense at all, so both radii go and blindsight is what is left.
    sightless: sightless.sourceIsSightless,
    perceptionActive: perception.isPerceptionEnabled,
  });

  // The other direction of the same seam. `umbra` already imports `perception` for
  // `darkSightRange`, so perception cannot import it back without a cycle between peers.
  perception.setUmbraModel({ clampAt: umbra.clampAt });

  // §4.5.3: blindsight withholding is bounded by the sense's range; `render/` must not import
  // from `vision/`.
  desaturate.setBlindsightReach(perception.blindsightRange);

  // §4.4c: is PF1's low-light multiplier in play for this client? `model/` never imports `vision/`.
  registry.setLowLightProbe(llv.isActive);
  // Its own hooks rather than the renderer's: controlling a token changes what the ambient is worth
  // without moving a light, a wall or a region, so nothing else on the canvas restales the field.
  llv.registerHooks();

  // Injected: `render/darkness-texture.mjs` reads from `soften`.
  soften.setGroundRefresh(darknessTexture.refreshFilters);
  // The transition width is read when a ramp's levels are built, so a change repaints.
  transition.setRefresh(() => tierPaint.repaint({ force: true }));

  registry.registerHooks();
  // §12 light effects. After `registry`, so a rebuild it triggers finds the registry's
  // invalidation hooks already listening.
  companion.registerHooks();
  // The GM relay (§12.5). Operations are registered before the channel opens at `ready`, so a
  // request cannot arrive for a handler that is not there yet.
  companion.registerOperations();
  lightingSocket.registerHooks();
  // The Token HUD light button (§12.9) and the fuel clock (§12.8).
  tokenHud.registerHooks();
  tileHud.registerHooks();
  inventoryLight.registerHooks();
  tileConfig.registerHooks();
  emitterPip.registerHooks();
  // Injected: `light-items` is read *by* `companion`'s consumers and must not import it back.
  lightItems.setRecordReader(companion.list);
  lightItems.registerHooks();
  // A lit item handed over, dropped or looted keeps burning on its new bearer (§12.8.1).
  carry.registerHooks();
  // The per-item descriptor (§12.7): its section on the item sheet's Advanced tab, and the driver
  // that turns a buff's active state into a light. Its `canvasReady` hook follows `companion`'s.
  itemDescriptor.registerHooks();
  buffDriver.registerHooks();
  // No on-use trigger, by design (DESIGN.md §12.13 step 10): a spell's targets are lit by
  // `api.lights.apply` or a delivered buff carrying a descriptor.
  // The management window (§12.10), as a button on the Lighting scene controls. `order: 6.5` places
  // it, after the four tier buttons and before core's reset and clear, in any registration order.
  effectsWindow.registerSceneControls();
  testVision.registerSceneControls();
  // A region's *shape* changes on `updateRegion` and its *values* on `updateRegionBehavior`,
  // which does not touch the region document, so both.
  areas.registerHooks();
  // After `areas`: `spill.registerHooks` calls `areas.registerProvider`, and a provider's bands fold
  // after the drawn regions, the only order in which an `AT_LEAST` spill survives an `AT_MOST` room
  // clamp (§3.4).
  spill.registerHooks();
  readout.registerHooks();
  cellOverlay.registerHooks();
  lightConfig.registerHooks();
  sceneConfig.registerHooks();
  // Swaps core's two ten-second transition buttons for one per tier (§10.5.2).
  sceneConfig.registerSceneControls();
  renderer.registerHooks();
  // Solves the light weights against the scene's ambient colors, per canvas.
  ambient.registerHooks();
  // The observer-relative repaint (§6.4). Its own hooks: an observer moving must not drag source
  // re-initialization behind it (§9.5).
  tierPaint.registerHooks();
  umbraEdges.registerHooks();
  desaturate.registerHooks();
  // §6.2.11's single desaturation pass, on `canvas.environment`. That group is rebuilt on every
  // canvas draw, so the filter is re-attached at `canvasReady` rather than installed once.
  greyscale.registerHooks();
  // §6.4.7: the segments the field blur must not cross. Its own hooks: walls and doors change the
  // mask without changing a brightness.
  wallMask.registerHooks();

  // A prototype patch, so it neither races the canvas group's construction nor the class's owners.
  detection.patchEffectsGroup();

  // `init`: `EnvironmentCanvasGroup` builds the global light source in its constructor as a
  // non-writable value (`environment.mjs:29-30`), in `Canvas#initialize()` (`board.mjs:582`), long
  // before `canvasInit` (`board.mjs:1024`).
  ambient.applyMixin();

  // The clip reaches Foundry's visibility mask as well as the mesh (§6.2.4). Self-gating on
  // `RENDER_SHAPE`, so inert with the renderer off.
  clip.patchVisibility();

  // The observer-relative half of the same idea: an umbra removes a region from what one creature's
  // light perception reveals (§4.3). Separate from `clip.patchVisibility` because `render/` must not
  // import from `vision/`.
  umbraMask.applyPatch();
  // §4.3.5: obstructed ground's mask, fed by the carve above and read by the two filters below.
  obstructed.registerHooks();
  // §3.6.1: sunken ground, read again on each scene.
  sunken.registerHooks();
  // §4.3.6: attenuated ground, composited into the vision mask.
  attenuatedRender.registerHooks();

  // Fog explores the global-light erase's hard boundary, not its blurred rim (§6.4.5).
  darknessTexture.patchFogCommit();

  // And with the current observer's erase set, not one a frame stale (§6.4.5).
  tierPaint.patchVisibility();

  // And with lights already sized for the current selection's low-light vision (§4.4d). Installed
  // last so it runs first: the repaint above has to see the new radii.
  llv.patchVisibility();
  // §9.14: a held refresh runs none of the above.
  publish.applyPatch({ beforePublish: () => renderer.rebuild() });

  // The darkness layer is the one effects layer core never vision-masks, so a darkness source
  // draws through walls. A prototype patch on the layer's `_draw`, at `init` because the canvas
  // groups are built inside `Canvas#initialize()` and the class has no CONFIG slot to swap.
  darknessMask.applyPatch();

  // Core paints unseen ground from the darkness-level texture, where this module writes its model
  // (§7.0). A CONFIG class swap, before the first canvas draw.
  darknessMask.applyFilterPatch();
  // The third darkening of unseen ground: Foundry's fog overlay, hard-coded at half black.
  darknessMask.applyFowPatch();

  // §4.5.3: blindsight stops masquerading as darkvision. A prototype patch at `init`: embedded
  // TokenDocuments are constructed in `Game#initializeDocuments` (`game.mjs:739`), before `setup`.
  senses.applyPatch();

  // §4.5.4's Senses-window checkbox. The hook only listens; the form wrap goes in at `setup`.
  sightless.registerHooks();
});

/**
 * Detection modes, exactly once and exactly here.
 *
 * `setup` is the only correct window: PF1 replaces its modes during `init`, and `limits` re-mixes
 * them at every `canvasInit` with a cache that stays valid only if nothing re-parents the instance
 * underneath it afterwards. See `vision/detection.mjs`.
 */
Hooks.once("setup", () => {
  detection.mixinDetectionModes();

  // `setup`: after PF1's `LLVMixin` (`init`), and once, so the chain does not grow per draw.
  llv.applyMixin();
  llv.gatePf1Reinit();

  // After `llv.applyMixin()`: both wrap `CONFIG.Token.objectClass`; order decides the chain.
  observer.applyMixin();

  // `setup`, because PF1 assigns `CONFIG.Canvas.visionModes.darkvision` during `init`
  // (`pf1.mjs:261`) and anything earlier is overwritten. Zeroes Foundry's five desaturation routes
  // so §6.2.11's single pass is the only one.
  greyscale.neutralise();

  // §4.5.4. `setup`, because both reach into `pf1.applications`, which PF1 populates during its own
  // `init`: the Senses window's save handler, and the sense tag on the Attributes tab.
  sightless.applyFormPatch();
  sightless.applySheetPatch();
});

// Must run after `limits` applies its own source-class mixins, so these sit on top.
Hooks.on("canvasInit", () => {
  suppression.applyMixin();
  clip.applyMixin();
});

Hooks.once("ready", () => {
  game.pf1Lighting = {
    motionSwitches: motion.switches,
    // The supported surface (DESIGN.md §11); everything else here is a debug readout that changes
    // shape freely. A console alias: another module uses `game.modules.get("pf1-lighting").api`.
    //
    //   game.pf1Lighting.api.perceivedBy(token, { sample: "min" })
    //   game.pf1Lighting.api.brightnessOf([a, b, c], { observer })
    //   game.pf1Lighting.api.setSceneTier(game.pf1Lighting.api.TIER.DIM)
    api: publicApi.build(),

    // Model
    evaluate,
    gatherEmitters,
    gatherSuppressors,
    contest,
    brightnessAt,
    contributionAt,
    emissionOf,
    // §3.2.1's resolution rule on its own: set levels contend, relative bands sum. Takes the same
    // shape `evaluate().emitters` returns, so a suspect reading can be re-run by hand.
    //
    // Not `stack`: `probe.stack()` is the sources under the cursor.
    stackEmitters,
    tiers,

    // Every setting this module owns, including the ones with no control surface.
    //
    //   game.pf1Lighting.settings()                              // list them all
    //   game.pf1Lighting.settings("renderEnabled")               // read one
    //   game.pf1Lighting.settings("renderEnabled", true)         // write one
    //
    // `hidden: true` marks the ones with no menu row (§10.6), which this is the only route to.
    settings: (key, value) => {
      const all = [...game.settings.settings.values()].filter((s) => s.namespace === MODULE_ID);

      if (key === undefined) {
        const report = {};
        for (const setting of all) {
          report[setting.key] = {
            // Localized here: a keyed `setting.name` (§10.11) is resolved only when a row renders.
            name: game.i18n.localize(setting.name),
            scope: setting.scope,
            hidden: setting.config !== true,
            value: game.settings.get(MODULE_ID, setting.key),
            default: setting.default,
          };
        }
        console.error(`${MODULE_ID} | settings`, report);
        return report;
      }

      if (!all.some((s) => s.key === key)) {
        const names = all.map((s) => s.key).sort().join(", ");
        console.error(`${MODULE_ID} | no such setting "${key}". Known keys: ${names}`);
        return undefined;
      }

      if (value === undefined) return game.settings.get(MODULE_ID, key);
      return game.settings.set(MODULE_ID, key, value);
    },

    // Named configurations (DESIGN.md §10.2). `applyPreset(name)` returns the flat update a
    // document needs, so a macro can do
    //
    //   light.document.update(game.pf1Lighting.presets.apply("deeperDarkness"))
    //
    // No matcher: the stored `preset` records where the numbers came from.
    presets: {
      // A function: the table is a world setting, and a snapshot would go stale.
      table: presets.table,
      apply: presets.applyPreset,
      choices: presets.presetChoices,
      label: presets.presetLabel,
      builtIn: presets.BUILT_IN,
      // The editor. `customised: false` means this world still tracks the module's own table.
      edit: presetEditor.open,
      status: presetEditor.status,
      reset: presets.resetTable,
    },

    // §12 light effects: a spell or a lantern that follows its bearer. Writes go through the GM
    // relay (§12.5).
    //
    //   game.pf1Lighting.effects.status()
    //   game.pf1Lighting.effects.apply(token, { preset: "darkness", label: "Darkness" })
    //   game.pf1Lighting.effects.clear(token, { source: item.uuid })
    //   game.pf1Lighting.effects.place({ x: 1000, y: 800 }, { preset: "torch" })
    effects: {
      apply: companion.apply,
      clear: companion.clear,
      clearAll: companion.clearAll,
      list: companion.list,
      // A real AmbientLight, owned by the scene, not an effect (§12.11).
      place: companion.place,
      // Reconcile by hand. Needing this is a bug.
      sync: companion.sync,
      status: companion.status,
      // Upkeep, GM-only and automatic; by hand for the report (§12.5.2).
      reap: companion.reap,
      sweep: companion.sweep,
      // The GM relay (§12.5). `declared: false` means emits are discarded in silence.
      socket: lightingSocket.status,

      // The management window (§12.10): what is lit on this scene, and why.
      window: effectsWindow.open,
      onScene: effectsWindow.status,
      // The token badge (§12.9.2). `fontReady: false` means nothing can draw yet.
      pips: emitterPip.status,

      // Buffs that emit light (§12.7). `status()` lists this driver's `emit:<itemId>` records on the
      // scene; `reconcile(actor)` runs the comparison, for a buff active with no light.
      //
      //   game.pf1Lighting.effects.buffs.status()
      //   game.pf1Lighting.effects.buffs.reconcile(token.actor)
      buffs: {
        reconcile: buffDriver.reconcile,
        status: buffDriver.status,
      },

      // The name-keyed light-source table (§12.8). `customised: false`: still the built-ins.
      //
      //   game.pf1Lighting.effects.items.status()
      //   game.pf1Lighting.effects.items.edit()
      items: {
        table: lightItems.table,
        resolve: lightItems.resolve,
        carriedBy: lightItems.carriedBy,
        edit: lightItemEditor.open,
        status: lightItemEditor.status,
        // Charge every lit source for the time that has passed, by hand. GM only.
        burn: lightItems.burn,
      },
    },

    // Resolved snapshot of everything affecting light level (DESIGN.md §8.2 step 1)
    registry: {
      emitters: registry.emitters,
      suppressors: registry.suppressors,
      emittersAt: registry.emittersAt,
      suppressorsAt: registry.suppressorsAt,
      invalidate: registry.invalidate,
      version: registry.version,
      stats: registry.stats,
    },

    // Regions that move the ambient light level (DESIGN.md §10.7). `declared` is the module.json
    // half (a world relaunch, not an F5); an area changes the picture only with Model global
    // illumination on (§7.0).
    areas: {
      status: areas.status,
      list: areas.areas,
      tierAt: areas.ambientTierAt,
      invalidate: areas.invalidate,
    },

    // Light spill through windows and open doors (DESIGN.md §3.4)
    spill: {
      stats: spill.stats,
      at: spill.at,
      list: spill.spillAreas,
      rebuild: spill.rebuild,
      config: spillConfig.open,
    },

    // §3.4.1's geodesic distance, which `spill` contours: the field the contour was cut from.
    //
    //   game.pf1Lighting.geodesic.draw()                       // the ladder, flat per tier
    //   game.pf1Lighting.geodesic.draw({ mode: "distance" })   // the raw field the contour cuts
    //   game.pf1Lighting.geodesic.draw({ graze: 0.45 })        // with a cone, not what ships
    //   game.pf1Lighting.geodesic.draw({ widths: { bright: 40, normal: 20, dim: 10 } })
    //   game.pf1Lighting.geodesic.clear()
    //
    // Per aperture, where `spill` marches per room; the two agree for a room with one window.
    //
    // Red is the severed cell-to-cell links: a continuous hatch is a sealed wall, a break a leak.
    geodesic: {
      draw: geodesicOverlay.draw,
      compare: geodesicOverlay.compare,
      clear: geodesicOverlay.clear,
      fill: geodesic.fill,
      ladder: geodesic.ladder,
      cellSize: geodesic.cellSize,
    },

    // The read-through cache over `game.settings.get`. `hitRate` should be near 1.
    //
    //   game.pf1Lighting.settingsCache()            // hit rate, keys held, invalidations
    //   game.pf1Lighting.settingsCache.invalidate() // drop it; the next read re-fetches
    settingsCache: Object.assign(settingsCache.stats, { invalidate: settingsCache.invalidate }),

    // Whole-scene cell decomposition: the renderer's input (DESIGN.md §6.1)
    field: {
      get: field.get,
      compute: field.compute,
      stats: field.stats,
      explain: field.explain,
      invalidate: field.invalidate,
      // §9.12: recomputes, and identical re-initializations the content check absorbed.
      cacheStats: field.cacheStats,
    },

    // The renderer (DESIGN.md §6)
    render: {
      rebuild: () => renderer.rebuild({ force: true }),
      reset: renderer.reset,
      stats: renderer.stats,
      pool: pool.stats,
      // Global illumination: the shader threshold that gets it out of the way (DESIGN.md §7.0)
      ambient: ambient.status,
      // The model's tiers, painted into Foundry's darkness-level texture (DESIGN.md §7.0).
      // Takes an optional point; defaults to the cursor and reads the level back.
      texture: darknessTexture.status,
      // Which mesh claims a point, and what the rendered texture says there.
      meshAt: darknessTexture.meshAt,
      // Is this edge hard in the brightness field, or drawn over it? Hover the edge and call it.
      transect: darknessTexture.transect,
      // Which layer owns a visible edge: "coloration", "darkness", "lights", "visibility". No
      // argument restores everything.
      isolate: darknessTexture.isolate,
      // The observer-relative half: cells clamped where this observer looks through a darkness,
      // then painted (DESIGN.md §4.3).
      paint: tierPaint.stats,
      repaint: () => tierPaint.repaint({ force: true }),
      // The last repaint request, quietly: when, observers seen, skipped as unchanged or not.
      lastRepaint: tierPaint.lastRepaint,
      // The last 40 repaint requests and the select, release, and lighting-refresh events around them.
      repaintLog: tierPaint.repaintLog,
      // §4.3.1's clamp as a point query: `true` where unseen ground is drawn Dark.
      unseenAt: tierPaint.unseenAt,

      // §3.4's falloffs as one interpolated mesh each (DESIGN.md §7.0 step 5). `ramps` below
      // `spill.stats().windows` means a window failed to triangulate.
      gradient: gradient.stats,
      regradient: () => gradient.sync([], { force: true }),
      // §6.4.3: the one transition width every brightness boundary fades over.
      transitionWidth: transition.width,
      // §6.4.4: the field blur, and the wall mask (§6.4.7). `wall.segments: 0` on a walled scene
      // means every edge passes light.
      blur: fieldBlur.status,
      cornerBlur: fieldBlur.setCornerPass,
      // §6.4.7 on its own: the walls the blur stops at, and how wide the barrier lines are drawn.
      walls: wallMask.status,
      // §6.4.9: which blend each coloration mesh carries. Any `SCREEN` with the switch on means a
      // mesh was built before the patch.
      coloration: colorationBlend.status,

      // §6.2.9: what each light's zones resolved to, in luminance, against the ladder.
      zones: clip.zones,

      // Whether darkness sources are withheld outside the viewer's vision. Inert on a scene with
      // token vision off.
      darknessMask: darknessMask.status,

      // §6.2.11: the single desaturation pass. Takes a point (defaults to the cursor); `pixel` is
      // the level the filter samples there. Every entry under `routes` should be zero or empty.
      greyscale: greyscale.status,


      // Soft edges on sources (the light-polygon inset, a darkness disc's rim). `softEdgesAvailable:
      // false`: performance mode below Medium. The ground is `render.blur()`.
      soften: soften.status,

      // Every gate between a darkness source and its animation reaching the screen, plus the
      // observer's senses. Compare it across selected tokens.
      darknessGates: probe("darknessGates"),


      // A/B for a hard-rimmed darkness disc: turn off the global-light `ERASE` and repaint. If the
      // rim softens, that boundary is the cause.
      //
      //   game.pf1Lighting.render.noErase(true)    // then look
      //   game.pf1Lighting.render.noErase(false)   // put it back
      //
      // Not a setting: with it off, a darkness on a globally lit map stops being dark.
      noErase: (off = true) => {
        darknessTexture.setEraseDisabled(off);
        tierPaint.repaint({ force: true });
        canvas.perception.update({ refreshLighting: true, refreshVision: true });
        console.error(`${MODULE_ID} | global-light erase ${off ? "DISABLED" : "restored"}`);
        return darknessTexture.isEraseDisabled();
      },

      // Tier → darkness level, retunable against a live scene (§7.0):
      //
      //   game.pf1Lighting.render.levels("bands")   // tier ceilings: dark scenes stay dark
      //   game.pf1Lighting.render.levels("even")    // Supernatural Dark gets its own level
      //   game.pf1Lighting.render.levels(null)      // back to the four saved settings
      //
      // Rebuilds immediately and persists nothing. The four `tierLevel*` world settings are the
      // stored answer (§10.5); `null` reloads them, as does changing one.
      levels: (next) => {
        const table = next == null ? levels.applyTierTable() : levels.setDarknessTable(next);
        // The light weights are solved from the table, so they move with it.
        ambient.syncLightWeights();
        renderer.rebuild({ force: true });
        canvas.perception.update({ initializeLighting: true, refreshLighting: true, refreshVision: true });
        console.error(`${MODULE_ID} | darkness table`, table);
        return table;
      },
      presets: () => levels.DARKNESS_PRESETS,

      // Which scenes carry a light-level tier, and whether their stored darkness still matches it.
      // `matches: false` on an unlocked scene: the sync did not run (usually no active GM here).
      scenes: sceneConfig.status,
      resyncScenes: sceneConfig.syncAllScenes,
      // What the four lighting-control buttons do, callable from a macro:
      // `game.pf1Lighting.render.setSceneTier(2)` for Dim. Tier values are in `TIER`.
      setSceneTier: sceneConfig.setSceneTier,

      // The same pair for lights' activation ranges (§10.4.1), derived from the tier table alike.
      lights: lightConfig.status,
      resyncLights: lightConfig.syncAllLights,

      // The appearance settings, in their own window (§10.6).
      visuals: visuals.open,
    },

    // Debug overlay drawing the field's cells on the canvas
    overlay: {
      // The brightness map: the ground regions and tiers the renderer draws from. A transition on
      // screen not on a line here was invented by the renderer.
      levels: cellOverlay.levels,
      // The field's own cells, against what `levels()` shows painted: a model fault or a drawing one.
      // A bare call toggles; `draw(true)` / `draw(false)` are explicit. A persisted setting.
      draw: cellOverlay.show,
      clear: cellOverlay.clear,
      toggle: cellOverlay.toggle,
    },

    // Vertical slice harnesses
    spike: {
      spawn: synthetic("spawn"),
      destroy: synthetic("destroy"),
      clear: synthetic("clear"),
      list: synthetic("list"),
      refresh: synthetic("refresh"),
      ngon: synthetic("ngon"),
      bench: bench("bench"),
      compare: bench("compare"),
      churn: churn("run"),
      subdivide: subdivide("run"),
      emitterPaths: subdivide("emitterPaths"),
      suppressorPaths: subdivide("suppressorPaths"),
      // §7.0 spike: can the darkness-level texture carry the five tiers?
      darknessBands: darknessLevel("bands"),
      darknessPaint: darknessLevel("paint"),
      darknessClear: darknessLevel("clear"),
      darknessAt: darknessLevel("sample"),
    },

    // Native darkness suppression (DESIGN.md §4.1.1)
    suppression: {
      isDisabled: suppression.isNativeSuppressionDisabled,
      reinitialise: suppression.reinitialiseSources,
    },

    // Vision as perception: what a creature can see, given the light level (§4.8)
    perception: {
      isEnabled: perception.isPerceptionEnabled,
      tierAt: perception.perceivedTier,
      sees: perception.perceives,
      darkvisionSees: perception.darkvisionSees,
      status: detection.status,
      refresh: perception.refresh,
      blinds: blindness.modelBlinds,
      darkSightRange: perception.darkSightRange,
      // The tier as the current view sees it: `max` over active observers (§5.3), null in god's eye.
      viewerTier: perception.viewerTier,
    },

    // Low-light vision (DESIGN.md §4.4). The radius half is still PF1's, guarded here against
    // enlarging darkness (§4.4/§4.4a) and against shrinking light (§4.4b); `status()` is the ambient
    // half (§4.4c): whether PF1 considers the multiplier in play for this client, and why.
    //
    //   game.pf1Lighting.lowLight.status()
    lowLight: {
      status: llv.status,
      isActive: llv.isActive,
      invalidate: llv.invalidate,
    },

    // Sight *through* magical darkness (DESIGN.md §4.3)
    umbra: {
      for: umbra.umbraFor,
      all: umbra.all,
      stats: umbra.stats,
      draw: umbra.draw,
      clear: umbra.clear,
      edges: umbraEdges.stats,
      resync: () => umbraEdges.sync({ force: true }),
      // The consumption half: what a point is clamped to for a given observer.
      clampAt: umbra.clampAt,
      regionsFor: umbra.regionsFor,
      isEnabled: umbra.isUmbraPerceptionEnabled,
      mask: umbraMask.status,
      // The last refresh's counters, quietly; safe to call every frame.
      lastPass: umbraMask.lastPassReport,
      // §4.3.2: registered withheld-region providers.
      withheld: withheld.list,
      // §4.3.3: registered revealed-region providers.
      revealed: revealed.list,
      // §4.3.4: registered unexplored-region providers.
      unexplored: unexplored.list,
      // §3.6.1: sunken-ground providers and their areas.
      sunken: sunken.stats,
      // §4.3.5: obstructed ground, its mask, and a red overlay of it.
      obstructed: obstructed.status,
      showObstructed: obstructed.show,
      // §4.3.6: attenuated ground's providers, layers and counters.
      attenuated: attenuatedRender.status,
      invalidate: umbra.invalidate,
      // `stats().rebuildMs` is the cold path by construction; this is the only readout that
      // exercises the one `perceivedTier` actually calls.
      cache: umbra.cacheProbe,
    },

    // Whose field is being computed (DESIGN.md §5)
    observer: {
      status: observer.status,
      isGmObserverMode: observer.isGmObserverMode,
      toggle: observer.toggleGmObserverMode,
      refresh: observer.refreshVision,
    },

    // Readouts
    probe: {
      at: probe("at"),
      tokens: probe("tokens"),
      stack: probe("stack"),
      sources: probe("sources"),
      geometry: probe("geometry"),
      vision: probe("vision"),
      darkness: probe("darkness"),
      perception: probe("perception"),
      // What is *painting* at a point, as against what the model says is there (§7.0)
      paintersAt: probe("paintersAt"),
      // Which of `field()`'s cells cover a point: the picture's answer, next to `evaluate()`'s.
      cellsAt: probe("cellsAt"),
      // Which of Foundry's reveal paths is painting a point for each observer: for wrong-color or
      // wrong-brightness terrain, as against a wrong tier.
      reveals: probe("reveals"),
      mark: probe("mark"),
      clearMark: probe("clearMark"),
    },
  };

  // No ready banner: console output here is a requested readout or a real failure, nothing else.
});
