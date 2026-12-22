/**
 * Getting global illumination out of the way. DESIGN.md §7.0.
 *
 * Global illumination composites with `MAX_COLOR`, so nothing could be darkened below it: a
 * darkness on a lit map drew nothing (§6.2.3), an umbra did not paint (§4.3 stage B), and an
 * ordinary darkness had no mesh to animate (§6.2.6).
 *
 * The shader already discards global light outside a darkness band (`base-lighting.mjs:383`), and
 * `computedDarknessLevel` is per fragment, sampled from the texture `render/darkness-texture.mjs`
 * writes. So narrowing the upper threshold to {@link globalLightCutoff} makes global light discard
 * itself wherever the model says darker than Dim, with no polygon.
 *
 * The uniform, not `data.darkness`: the latter also decides whether the global source reveals the
 * map at all (`visibility.mjs:637-640`).
 */

import { MODULE_ID } from "../constants.mjs";
import {
  applyLightWeights,
  darknessTable,
  globalLightCutoff,
  restoreLightWeights,
} from "./levels.mjs";
import * as field from "../model/field.mjs";
import { flag } from "../settings-cache.mjs";

/**
 * Is §7.0 step 6 drawing lights into the texture? By setting key: `render/light-ramps.mjs` is
 * downstream of this file.
 */
function lightsInTexture() {
  return flag("lightsInTexture");
}

export const SETTING_AMBIENT = "ambientTakeover";

const PATCH_MARK = "pf1LightingAmbientPatched";

/** Is the takeover active? Its own setting, as a bisection switch. */
export function isEnabled() {
  // Cached: read every pass.
  return flag(SETTING_AMBIENT);
}

export function registerSettings() {
  game.settings.register(MODULE_ID, SETTING_AMBIENT, {
    name: "Model global illumination",
    hint:
      "Paints the model's five brightness tiers into Foundry's darkness-level texture, so a " +
      "darkness actually darkens a brightly lit map and every area reads at its true tier — " +
      "including under true seeing and god's eye. Quantises ambient brightness to the five " +
      "tiers. Requires the renderer.",
    scope: "world",
    // Console only: `game.pf1Lighting.settings`.
    config: false,
    type: Boolean,
    default: true,
    onChange: () => {
      if (!canvas?.ready) return;
      syncLightWeights();
      // The threshold is a uniform; the renderer's rebuild drops the meshes.
      canvas.perception.update({ initializeLighting: true, refreshLighting: true, refreshVision: true });
    },
  });
}

/**
 * Put light sources on the same brightness ladder as the ambient, or take them off it
 * (`levels.deriveWeights`). `CONFIG.Canvas.lightLevels` is global, so off restores it untouched.
 */
export function syncLightWeights() {
  if (isEnabled()) applyLightWeights();
  else restoreLightWeights();
}

export function registerHooks() {
  // Weights are solved against per-scene ambient colors.
  Hooks.on("canvasReady", () => syncLightWeights());
}

/* -------------------------------------------- */
/*  The mixin                                   */
/* -------------------------------------------- */

/**
 * Mix over whatever global light source class is installed. At `init`: the source is built,
 * non-writable, in `Canvas#initialize()` (`environment.mjs:29-30`, `board.mjs:582`), before
 * `canvasInit`. {@link status} reports the CONFIG slot and the instance separately.
 */
export function applyMixin() {
  const Base = CONFIG.Canvas.globalLightSourceClass;
  if (!Base || Base[PATCH_MARK]) return;

  CONFIG.Canvas.globalLightSourceClass = class extends Base {
    static [PATCH_MARK] = true;

    /**
     * @override
     * @remarks
     * `super` resets both thresholds every time (`global-light-source.mjs:74-80`), so nothing needs
     * restoring. Only the upper bound moves; the lower is the GM's.
     */
    _updateCommonUniforms(shader) {
      super._updateCommonUniforms(shader);
      if (!isEnabled()) return;

      const u = shader.uniforms;
      if (!u.globalLightThresholds) return;

      // Under §7.0 step 6 it contributes nothing: an inverted band discards every fragment. The
      // reveal half reads the source's shape, not this uniform (`visibility.mjs:637-640`).
      if (lightsInTexture()) {
        u.globalLightThresholds[0] = 1;
        u.globalLightThresholds[1] = 0;
        return;
      }

      u.globalLightThresholds[1] = Math.min(u.globalLightThresholds[1], globalLightCutoff());
    }
  };

  Object.defineProperty(CONFIG.Canvas.globalLightSourceClass, "name", {
    value: "PF1LightingGlobalLightSource",
  });
}

/* -------------------------------------------- */
/*  Diagnostics                                 */
/* -------------------------------------------- */

/**
 * Is the takeover live, and if it is doing nothing, why? The last fields tell a broken feature
 * from a scene with no ambient to cut.
 */
export function status() {
  const source = canvas?.environment?.globalLightSource;

  let ambientCells = null;
  let darkCells = null;
  let ambientB = null;
  try {
    const current = field.get();
    ambientCells = current.cells.filter((cell) => cell.kind === "ambient").length;
    darkCells = current.cells.filter((cell) => cell.kind === "dark").length;
    ambientB = current.stats.ambientB ?? null;
  } catch {
    /* canvas not ready */
  }

  const report = {
    enabled: isEnabled(),
    // Which branch `_updateCommonUniforms` takes: `true` inverts the band (§6.2.10), `false` only
    // narrows it, washing over Dim and brighter. Older worlds can have `false` stored.
    lightsInTexture: lightsInTexture(),
    cutoff: globalLightCutoff(),
    table: { ...darknessTable() },
    // The solved light weights; `bright: 1` means not installed.
    lightLevels: { ...(CONFIG.Canvas.lightLevels ?? {}) },
    // The CONFIG slot: necessary, not sufficient.
    patched: CONFIG.Canvas.globalLightSourceClass?.[PATCH_MARK] === true,
    // The live singleton, which a late patch misses (see {@link applyMixin}).
    instancePatched: source?.constructor?.[PATCH_MARK] === true,
    active: source?.active ?? null,
    // The band as authored; the uniform differing is expected.
    band: source?.data?.darkness ? { ...source.data.darkness } : null,

    // --- Does this scene give the takeover anything to do? ---
    globalLightEnabled: canvas?.scene?.environment?.globalLight?.enabled ?? null,
    darknessLevel: canvas?.environment?.darknessLevel ?? null,
    // 0: global illumination contributes nothing to cut.
    ambientB,
    ambientCells,
    darkCells,
  };
  console.error("PF1 Lighting | ambient takeover", report);
  return report;
}
