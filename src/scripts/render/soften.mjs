/**
 * Soft edges on sources. DESIGN.md §3.2.1, §6.4.
 *
 * Two mechanisms, both on a light or darkness source rather than the ground: Foundry's polygon
 * inset, widened and made live ({@link edgeOffset}), and the padding band on a drawn darkness's rim
 * ({@link darknessPadding}). The ground's one transition is `transitionWidth` in
 * `render/transition.mjs`, delivered by `render/texture-blur.mjs` (§6.4.4).
 */

import { HARD_EDGES, HIDDEN, MODULE_ID, isSynthetic } from "../constants.mjs";

export const SETTING_EDGE_SOFTNESS = "edgeSoftness";
export const SETTING_DARKNESS_SOFTNESS = "darknessSoftness";

/** Foundry's own value, `RenderedEffectSource.EDGE_OFFSET`. The setting's "unchanged" point. */
const FOUNDRY_EDGE_OFFSET = 8;

const read = (key, fallback) => {
  try {
    return game.settings.get(MODULE_ID, key) ?? fallback;
  } catch {
    return fallback;
  }
};

/**
 * The polygon inset a soft-edged source feathers across, as a negative offset. Installed as
 * `EDGE_OFFSET` by `render/clip.mjs` and scaled by grid size (`point-effect-source.mjs:176`).
 *
 * @remarks
 * Linear cost: `PolygonMesher` runs `ceil(|offset| / 3)` offset passes (`polygon-mesher.mjs:20`).
 * No effect below Medium performance mode (`board.mjs:876-884`) or on an unobstructed circle
 * (`point-effect-source.mjs:118`).
 *
 * @returns {number} Negative, in pixels per 100px of grid
 */
export const edgeOffset = () => -Math.abs(read(SETTING_EDGE_SOFTNESS, 0.3)) * 100;

/**
 * How far a darkness source's disc fades at its rim, in pixels: a padding band.
 *
 * @remarks
 *
 * ```glsl
 * // darkness-lighting.mjs:94
 * depth *= (1.0 - smoothstep(borderDistance, 1.0, dist));
 * // point-darkness-source.mjs:118
 * borderDistance = radius / (radius + _padding)
 * ```
 *
 * A fixed number of pixels, so core's `0.5 × grid` looks harder the larger the darkness. Only the
 * picture grows: `shape` keeps the true radius (`point-darkness-source.mjs:131-140`). Costs a wider
 * wall sweep.
 *
 * @returns {number} Padding in pixels
 */
export const darknessPadding = () =>
  Math.max(0, read(SETTING_DARKNESS_SOFTNESS, 1.5)) * (canvas?.grid?.size ?? 100);

/* -------------------------------------------- */

export function registerSettings() {
  game.settings.register(MODULE_ID, SETTING_EDGE_SOFTNESS, {
    name: "Light edge softening",
    hint:
      `How far a light's cut or clipped edge fades, in grid squares. Foundry's own value is ` +
      `${FOUNDRY_EDGE_OFFSET / 100}. Applies only where a light is not a plain circle — walls, ` +
      `clips, band overlaps — because Foundry fades an unobstructed disc with attenuation ` +
      `instead. Since lights became brightness regions this governs the light's **colour** edge ` +
      `rather than its brightness edge: how far the coloured wash feathers. Brightness fades ` +
      `over Brightness transition width instead. Costs a polygon-offsetting pass per 3 pixels.`,
    scope: "world",
    // Console only (§10.6.2): `game.pf1Lighting.settings(key, value)`.
    config: false,
    type: Number,
    range: { min: 0.05, max: 1, step: 0.05 },
    // The tightest feather: only the color wash's edge is left on this mesh (§7.0 step 6).
    default: 0.05,
    onChange: () => {
      // Baked into each source's geometry.
      if (canvas?.ready) {
        canvas.perception.update({ initializeLighting: true, refreshLighting: true });
      }
    },
  });

  game.settings.register(MODULE_ID, SETTING_DARKNESS_SOFTNESS, {
    name: "Darkness edge softening",
    hint:
      "How far a darkness source's own disc fades at its rim, in grid squares. Foundry's " +
      "value is 0.5, which is a fixed distance and so looks progressively harder the larger " +
      "the darkness is. Widens only the picture, never the area the spell covers.",
    scope: "world",
    // Console only (§10.6.2): `game.pf1Lighting.settings(key, value)`.
    config: false,
    type: Number,
    range: { min: 0.5, max: 6, step: 0.5 },
    default: 0.5,
    onChange: () => {
      if (canvas?.ready) {
        canvas.perception.update({ initializeLighting: true, refreshLighting: true });
      }
    },
  });


}

/**
 * How to push a changed source-edge setting onto what is already drawn. Injected by `module.mjs`,
 * since `render/darkness-texture.mjs` imports this file.
 *
 * @param {() => void} fn
 */
export function setGroundRefresh(fn) {
  groundRefresh = typeof fn === "function" ? fn : () => {};
}

let groundRefresh = () => {};

/**
 * Debug readout: what real sources meshed with, not the settings, since every mechanism has a gate
 * between setting and pixel.
 */
export function status() {
  /** What a source's edge treatment resolved to, as against what was asked for. */
  const sample = (source) => {
    if (!source) return null;
    const shape = source.shape;
    return {
      cls: source.constructor?.name,
      patched: source.constructor?.pf1LightingClipPatched === true,
      edgeOffset: source.constructor?.EDGE_OFFSET,
      // What reached `PolygonMesher` (`point-effect-source.mjs:176`), or 0 if Foundry declined.
      meshedOffset:
        (source._flags?.renderSoftEdges ? source.constructor?.EDGE_OFFSET ?? 0 : 0) *
        ((canvas?.grid?.size ?? 100) / 100),
      renderSoftEdges: source._flags?.renderSoftEdges === true,
      // The usual reason a light has no feather: Foundry fades a complete circle by `attenuation`.
      completeCircle: shape?.isCompleteCircle?.() === true,
      hardEdges: source[HARD_EDGES] === true,
      padding: source._padding,
      // The darkness fade band, as the shader computes it; 1.0 is no fade.
      borderDistance:
        Number.isFinite(source.radius) && source.radius > 0
          ? +(source.radius / (source.radius + (source._padding ?? 0))).toFixed(4)
          : 1,
      visualShape: !!source._visualShape,
      drawn: source.active === true,
    };
  };

  // Skip the global light source: unpatched and never soft-edged (`global-light-source.mjs:54`).
  const globalSource = canvas?.environment?.globalLightSource;
  const lights = [...(canvas?.effects?.lightSources?.values() ?? [])].filter(
    (s) => !isSynthetic(s) && s !== globalSource
  );
  const darks = [...(canvas?.effects?.darknessSources?.values() ?? [])].filter((s) => !isSynthetic(s));
  const synthetics = [...(canvas?.effects?.lightSources?.values() ?? [])].filter((s) => isSynthetic(s));

  return {
    settings: {
      edgeOffset: edgeOffset(),
      darknessPadding: darknessPadding(),
      // Ground softening: `game.pf1Lighting.render.blur()`.
    },


    // Foundry's global gate for light edges.
    softEdgesAvailable: canvas?.performance?.lightSoftEdges === true,
    performanceMode: canvas?.performance?.mode,
    gridSize: canvas?.grid?.size,

    // Several: a feather applies per source.
    lights: lights.slice(0, 3).map(sample),
    // Pooled fills, which must feather.
    synthetics: synthetics.slice(0, 3).map(sample),
    darkness: sample(darks[0]),


    // With the takeover only Supernatural Dark draws a source; others are `dark` texture regions.
    darknessSourcesDrawn: darks.filter((s) => s.active && !s[HIDDEN]).length,
    darknessSourcesTotal: darks.length,
  };
}
