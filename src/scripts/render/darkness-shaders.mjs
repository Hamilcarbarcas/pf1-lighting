/**
 * The shaders the darkness-level texture is painted with. DESIGN.md §7.0 step 5.
 *
 * Core's `AdjustDarknessLevelRegionShader` paints one uniform level per mesh. Two classes extend it:
 *
 * | Class | Writes | Used for |
 * | --- | --- | --- |
 * | {@link sortable} | `modifier`, a constant | ordinary ground cells: a region boundary is a step |
 * | {@link gradient} | `aLevel`, per vertex | ramps (`render/gradient.mjs`) |
 *
 * A third, `illumination`, is core's erasing shader with a roof-only switch for the sky (§6.2.12).
 *
 * `darknessLevel` is a sort key here, not a color: the container sorts by it descending
 * (`illumination-effects.mjs:106-110`). Core derives it from the painted `modifier`. A spill
 * gradient sits under the flat meshes so umbra pieces paint flat on top without re-cutting it.
 *
 * Both classes separate the meanings: `sortLevel` is where the mesh sits,
 * `modifier` / `aLevel` is what it paints. The ladder:
 *
 * ```
 *   7      the sky                  (bottom; shows only where a roof skips the ground, §6.2.12)
 *   6      the seam backstop        (retired, see darkness-texture.backstopFor)
 *   4‥5    §3.4 spill gradients     (brighter spill sorts later, so it wins an overlap)
 *   2‥3    ordinary ground cells    (a partition, so their order among themselves is moot)
 *   1      light contributions      MIN_COLOR: brightest wins
 *   0.5    ground halos             MIN_COLOR: the brighter cell's edge bleeds outward
 *   0      clamps                   MAX_COLOR: darkest wins, drawn last
 * ```
 *
 * Every darkness level is ≤ 1 (`AlphaField`), so a flat mesh stays in its band. Below the ground the
 * order is composition (§7.0 step 6, §6.4.3): soften, then light, then clamp.
 */

import { MODULE_ID } from "../constants.mjs";

/** Cached once the canvas exists: `PIXI.settings` is read at class definition. @type {object|null} */
let built = null;

/**
 * Where the gradient meshes sit in the container's sort: `[GRADIENT_SORT, GRADIENT_SORT + 1)`, plus
 * each mesh's brightest level. The whole ladder is defined here.
 */
export const GRADIENT_SORT = 4;
export const BACKSTOP_SORT = 6;

/**
 * The sky: a scene-wide mesh at the outdoor ambient level, drawn first. Visible only under a roof,
 * where every ground mesh fails the depth test (§6.2.12).
 */
export const SKY_SORT = 7;

/**
 * The elevation band a mesh claims, as core's depth test reads it (`adjust-darkness-level.mjs:86-88`,
 * as a light does at `base-lighting.mjs:394`). §6.2.12. The field is planar (§3.6): ground is the
 * viewed level's floor, read at draw time.
 */
export const GROUND_ELEVATION = Object.freeze({
  bottom: -Infinity,
  get top() {
    return groundElevation();
  },
});

/** The viewed level's floor: its bottom, or the lower of its top and 0 when it has none. */
export function groundElevation() {
  const base = canvas?.level?.elevation?.base;
  return Number.isFinite(base) ? base : 0;
}

/** The sky's band: outdoors, so it reaches every roof. */
export const SKY_ELEVATION = Object.freeze({ bottom: -Infinity, top: Infinity });

/**
 * A light's band: its own elevation at both ends, which is exactly core's light test.
 *
 * @param {number} elevation
 * @returns {{bottom: number, top: number}}
 */
export const elevationBand = (elevation) =>
  Number.isFinite(elevation) ? { bottom: elevation, top: elevation } : GROUND_ELEVATION;

/** The ordinary ground cells' band, added to the level they paint. They partition space (§6.1). */
export const GROUND_SORT = 2;

/** Light contributions, after every ground mesh, `MIN_COLOR`: brightest wins (§3.2.1). */
export const LIGHT_SORT = 1;

/** Ground halos, after the flat cells they soften, before the lights. */
export const HALO_SORT = 0.5;

/**
 * Clamps (umbra and unseen ground), drawn last, `MAX_COLOR`: darkest wins (§4.3). After the lights,
 * so a torch behind a wall cannot shine through fog (§4.3.1, §6.2.7).
 */
export const CLAMP_SORT = 0;

function build() {
  const shaders = foundry.canvas?.rendering?.shaders;
  const Adjust = shaders?.AdjustDarknessLevelRegionShader;
  if (!Adjust || !shaders?.IlluminationDarknessLevelRegionShader) {
    console.error(`${MODULE_ID} | darkness shaders: core's darkness-level region shaders are missing.`);
    return null;
  }

  /**
   * Core's shader with the sort key detached from the painted value. `_preRender` paints
   * `this.darknessLevel`, so the uniform is put back from `modifier` (`MODES.OVERRIDE`).
   */
  class SortableDarknessRegionShader extends Adjust {
    /** Sort position override, or `null` to sort by the level painted, as core does. */
    sortLevel = null;

    /** @override The sort key. */
    get darknessLevel() {
      return this.sortLevel ?? this.modifier;
    }

    /** @override */
    _preRender(mesh, renderer) {
      super._preRender(mesh, renderer);
      this.uniforms.darknessLevel = this.modifier;
    }
  }

  /**
   * One mesh, a level per vertex, interpolated across every triangle by the rasterizer.
   *
   * @remarks
   * `RegionShader`'s vertex program with `aLevel` added and unused varyings dropped (PIXI skips the
   * absent uniforms). `uniforms.darknessLevel` is only for `getDarknessLevel`
   * (`effects.mjs:391-396`), at the ramp's nominal level; `evaluate()` is the authority.
   */
  class GradientDarknessRegionShader extends Adjust {
    /** @override */
    static _createVertexShader() {
      return `
    precision ${PIXI.Program.defaultVertexPrecision} float;

    attribute vec2 aVertexPosition;
    attribute float aLevel;

    uniform mat3 translationMatrix;
    uniform mat3 projectionMatrix;
    uniform vec2 screenDimensions;

    varying vec2 vScreenCoord;
    varying float vLevel;

    void main() {
      vec3 tPos = translationMatrix * vec3(aVertexPosition, 1.0);
      vScreenCoord = tPos.xy / screenDimensions;
      vLevel = aLevel;
      gl_Position = vec4((projectionMatrix * tPos).xy, 0.0, 1.0);
    }
  `;
    }

    /** @override */
    static _createFragmentShader() {
      return `
    precision ${PIXI.Program.defaultFragmentPrecision} float;

    uniform sampler2D depthTexture;
    uniform float top;
    uniform float bottom;
    uniform vec4 tintAlpha;

    varying vec2 vScreenCoord;
    varying float vLevel;

    void main() {
      vec2 depthColor = texture2D(depthTexture, vScreenCoord).rg;
      // Core's depth test (adjust-darkness-level.mjs), half a step of tolerance on the roof.
      float depth = step(depthColor.g - (0.5 / 255.0), top) * step(bottom, (254.5 / 255.0) - depthColor.r);
      // Discarded, not multiplied by zero as core does. Light and halo meshes blend MIN_COLOR, and
      // min(0, dst) is 0, the brightest level: a fragment the roof test rejected painted the roof at
      // full brightness (§6.2.12).
      if ( depth < 0.5 ) discard;
      gl_FragColor = vec4(clamp(vLevel, 0.0, 1.0), 0.0, 0.0, 1.0) * tintAlpha;
    }
  `;
    }

    /** Where this mesh sits in the container's sort; see the header's ladder. */
    sortLevel = GRADIENT_SORT;

    /** What `getDarknessLevel` should report for a point inside this ramp. */
    nominal = 0;

    /** @override The sort key. */
    get darknessLevel() {
      return this.sortLevel;
    }

    /** @override */
    _preRender(mesh, renderer) {
      super._preRender(mesh, renderer);
      this.uniforms.darknessLevel = this.nominal;
    }
  }

  /**
   * Core's erasing illumination shader, with a switch to draw on roofs only. §6.2.12.
   *
   * @remarks
   * The sky's erase mesh: nothing un-erases, so `roofOnly` keeps it to unfaded-roof pixels, where
   * every ground erase fails the depth test. A uniform, not a class: a fresh shader drops `mode`.
   */
  const Illumination = shaders.IlluminationDarknessLevelRegionShader;
  class RoofAwareIlluminationShader extends Illumination {
    /** @override */
    static _createFragmentShader() {
      return `
    precision ${PIXI.Program.defaultFragmentPrecision} float;

    uniform sampler2D depthTexture;
    uniform float top;
    uniform float bottom;
    uniform float ground;
    uniform bool roofOnly;
    uniform vec4 tintAlpha;
    varying vec2 vScreenCoord;

    void main() {
      vec2 depthColor = texture2D(depthTexture, vScreenCoord).rg;
      float depth = roofOnly
        ? step(ground + (0.5 / 255.0), depthColor.g)
        : step(depthColor.g - (0.5 / 255.0), top) * step(bottom, (254.5 / 255.0) - depthColor.r);
      gl_FragColor = vec4(1.0) * tintAlpha * depth;
    }
  `;
    }

    /** @override */
    static defaultUniforms = {
      ...super.defaultUniforms,
      ground: 0,
      roofOnly: false,
    };

    /** Draw only where a roof above ground covers the pixel. */
    roofOnly = false;

    /** @override */
    _preRender(mesh, renderer) {
      super._preRender(mesh, renderer);
      this.uniforms.ground = canvas.masks.depth.mapElevation(GROUND_ELEVATION.top);
      this.uniforms.roofOnly = this.roofOnly;
    }
  }

  return {
    sortable: SortableDarknessRegionShader,
    gradient: GradientDarknessRegionShader,
    illumination: RoofAwareIlluminationShader,
  };
}

/**
 * The shader classes, built on first use, once `foundry.canvas` is populated.
 *
 * @returns {{sortable: Function, gradient: Function, illumination: Function}|null}
 */
export function classes() {
  return (built ??= build());
}
