/**
 * Softening the brightness field by blurring the field. DESIGN.md §6.4.4.
 *
 * A blurred mesh only reveals what lies beneath it, but the composited scalar field is a different
 * matter: a step convolved with a kernel is a ramp in the value, and the consumer maps it to color by
 * `mix(ambientDaylight, ambientDarkness, level)`. The container takes a filter in the plain case:
 * `CachedContainer#render` binds the cached texture before `super.render` pushes the filter.
 *
 * One screen-space pass softens every boundary at one width without looking at geometry. It gives
 * up plateau control (corners round slightly) and selectivity. Taps land on a ramp, and the 8-bit
 * texture has ~85 codes between tiers.
 *
 * The alternative to `render/halo.mjs`, switched by one setting.
 */

import { MODULE_ID } from "../constants.mjs";
import { flag } from "../settings-cache.mjs";
import { width } from "./transition.mjs";
import * as wallMask from "./wall-mask.mjs";

export const SETTING_BLUR = "blurTransitions";
export const SETTING_SHARP_WALLS = "sharpWalls";

const MARK = "pf1LightingFieldBlur";

/**
 * How far apart the blur's samples may land, in screen pixels. DESIGN.md §6.4.8.
 *
 * @remarks
 * `PIXI.BlurFilter`'s taps are spaced `blur / quality` apart, so a wide blur at low quality is a
 * comb and a step becomes a staircase, visible as banding along straight boundaries. `quality`
 * (passes per direction) decides the cost; `kernelSize` only widens the kernel.
 */
const TAP_SPACING = 2;

/** Never fewer passes than PIXI's own default, and never more than this. */
const MIN_QUALITY = 4;
const MAX_QUALITY = 24;

/**
 * Passes needed to keep the taps within {@link TAP_SPACING} of each other, from the running blur,
 * which zoom rescales (`board.mjs:1657-1670`). More passes keep the visible width.
 */
function qualityFor(strength) {
  const blur = strength * (canvas?.stage?.scale?.x ?? 1);
  const needed = Math.ceil(blur / TAP_SPACING);
  return Math.min(MAX_QUALITY, Math.max(MIN_QUALITY, needed));
}

let filter = null;
let lastStrength = null;

/** Blur the composited field instead of enumerating its boundaries? When on, halos emit nothing. */
export function isEnabled() {
  // Cached: asked per light cell per pass.
  return flag(SETTING_BLUR);
}

/**
 * Keep the field hard where a light-blocking wall runs? DESIGN.md §6.4.7.
 */
export function sharpWalls() {
  return isEnabled() && flag(SETTING_SHARP_WALLS);
}

/* -------------------------------------------- */
/*  The wall-stopping blur – §6.4.7b            */
/* -------------------------------------------- */

let composite = null;

/**
 * Most taps the wall-stopping blur takes on each side, per direction. A GLSL loop bound must be a
 * constant, so this is compiled in; past it the spacing widens instead.
 */
const MAX_TAPS = 48;

/**
 * Standard deviation of PIXI's 15-tap kernel, in taps: its center weight is 0.197448, and
 * `1 / (√(2π) × 0.197448) ≈ 2.02`.
 */
const PIXI_KERNEL_SIGMA = 2.02;

/** Extra screen pixels on the barrier beyond the tap spacing, for `LINEAR` sampling's soft rim. */
const BARRIER_MARGIN = 2;

/**
 * The corner pass's rays and the samples along each. Compiled in, like {@link MAX_TAPS}.
 *
 * @remarks
 * Around a wall's end the separable passes cut some paths and not their neighbors, leaving
 * axis-aligned seams. The corner pass redoes the blur there as rays that stop at the first wall, so
 * the blur reaches around a wall's end as far as the point can see.
 *
 * 24 rays put the samples about 3 screen pixels apart at one σ, where a Gaussian ring carries the
 * most weight. 16 samples to 3σ keep the step under the barrier line's width.
 */
const CORNER_RAYS = 24;
const CORNER_SAMPLES = 16;

/**
 * How fast the corner pass takes over as the separable passes lose weight to walls. The share
 * lost is near 0.5 beside a wall and falls to nothing at the kernel's reach, so at 20 the corner
 * pass is the whole picture within about 1.5σ of a wall and fades out well before the reach ends,
 * where the two passes agree.
 */
const CORNER_BLEND = 20;

/** Corner pass on? A debug switch for comparing; see {@link setCornerPass}. */
let cornerPass = true;

/**
 * The wall-stopping blur's kernel at the current zoom, matched to what `PIXI.BlurFilter` draws.
 *
 * @remarks
 * Matched, so the picture away from walls is the same either way: Gaussians compound in quadrature,
 * so the visible σ is `2.02 × blur / √quality`, read off the live filter.
 *
 * @returns {{sigma: number, spacing: number, taps: number}} Screen pixels, except `taps`
 */
function kernel() {
  const blur = Math.max(0, filter?.blur ?? 0);
  const quality = Math.max(1, filter?.quality ?? 1);
  const sigma = (PIXI_KERNEL_SIGMA * blur) / Math.sqrt(quality);
  const reach = 3 * sigma;
  const spacing = Math.max(1, reach / MAX_TAPS);
  const taps = Math.min(MAX_TAPS, Math.ceil(reach / spacing));
  return { sigma, spacing, taps };
}

/**
 * A separable Gaussian whose taps stop at the first wall they reach.
 *
 * @remarks
 * Each tap walks outward and stops for good at the first barrier pixel, with weights renormalized
 * over what was sampled: a fragment beside a wall blurs its own side only, and a boundary crossing
 * the wall ramps all the way in.
 */
function buildComposite() {
  const Base = foundry.canvas.rendering.filters.AbstractBaseMaskFilter;

  return class WallStoppingBlurFilter extends Base {
    static defaultUniforms = {
      wallTexture: null,
      fieldTexture: null,
      screenDimensions: [1, 1],
      direction: [1, 0],
      spacing: 1,
      sigma: 1,
      taps: 0,
      // 0: one separable pass, as before. 1 and 2: the separable passes, also writing how much
      // weight walls cut off into green. 3: the corner pass.
      mode: 0,
      cornerStep: 1,
    };

    /** @override */
    static _createFragmentShader() {
      return `
    precision ${PIXI.Program.defaultFragmentPrecision} float;
    varying vec2 vTextureCoord;
    varying vec2 vMaskTextureCoord;
    uniform sampler2D uSampler;
    uniform sampler2D wallTexture;
    uniform sampler2D fieldTexture;
    // highp to match the vertex shader, which declares these two at its default precision. A uniform
    // declared in both stages at different precisions fails to link.
    uniform highp vec4 inputSize;
    uniform highp vec2 screenDimensions;
    uniform vec4 inputClamp;
    uniform vec2 direction;
    uniform float spacing;
    uniform float sigma;
    uniform float taps;
    uniform float mode;
    uniform float cornerStep;

    // One screen pixel is inputSize.zw in the field's coordinates and 1 / screenDimensions in the
    // mask's (AbstractBaseMaskFilter's vertex shader maps one onto the other at that ratio).
    bool blocked(in vec2 offset) {
      return texture2D(wallTexture, vMaskTextureCoord + offset / screenDimensions).r > 0.5;
    }

    vec4 field(in vec2 offset) {
      return texture2D(uSampler, clamp(vTextureCoord + offset * inputSize.zw, inputClamp.xy, inputClamp.zw));
    }

    float source(in vec2 offset) {
      return texture2D(fieldTexture, clamp(vTextureCoord + offset * inputSize.zw, inputClamp.xy, inputClamp.zw)).r;
    }

    // Rays out from the fragment over the unblurred field, each stopping at the first wall, blended
    // in by how much weight the separable passes lost to walls here (green).
    vec4 corner() {
      vec4 separable = texture2D(uSampler, vTextureCoord);
      float k = clamp(separable.g * ${CORNER_BLEND}.0, 0.0, 1.0);
      if ( k <= 0.0 ) return vec4(separable.r, 0.0, 0.0, 1.0);
      float falloff = -0.5 / (sigma * sigma);
      float sum = 0.0;
      float sampled = 0.0;
      for ( int a = 0; a < ${CORNER_RAYS}; a++ ) {
        float angle = (float(a) + 0.5) * ${(2 * Math.PI / CORNER_RAYS).toFixed(8)};
        vec2 ray = vec2(cos(angle), sin(angle));
        for ( int j = 0; j < ${CORNER_SAMPLES}; j++ ) {
          float r = (float(j) + 0.5) * cornerStep;
          vec2 offset = ray * r;
          if ( blocked(offset) ) break;
          // A ring's area grows with its radius, so each sample stands for r times its share.
          float w = exp(r * r * falloff) * r;
          sum += w * source(offset);
          sampled += w;
        }
      }
      float rays = sampled > 0.0 ? sum / sampled : source(vec2(0.0));
      return vec4(mix(separable.r, rays, k), 0.0, 0.0, 1.0);
    }

    void main() {
      if ( mode > 2.5 ) {
        gl_FragColor = corner();
        return;
      }
      vec4 sum = texture2D(uSampler, vTextureCoord);
      float total = 1.0;
      float full = 1.0;
      bool forward = true;
      bool backward = true;
      float falloff = -0.5 / (sigma * sigma);
      for ( int i = 1; i <= ${MAX_TAPS}; i++ ) {
        if ( float(i) > taps || !(forward || backward) ) break;
        float d = float(i) * spacing;
        float w = exp(d * d * falloff);
        full += 2.0 * w;
        vec2 offset = direction * d;
        if ( forward ) {
          if ( blocked(offset) ) forward = false;
          else { sum += w * field(offset); total += w; }
        }
        if ( backward ) {
          if ( blocked(-offset) ) backward = false;
          else { sum += w * field(-offset); total += w; }
        }
      }
      vec4 result = sum / total;
      // The share of this pass's kernel a wall cut off. The second pass also carries the first's,
      // averaged over the taps it took, so green is the share of the whole gather that was lost.
      float lost = 1.0 - total / full;
      if ( mode > 1.5 ) result.g = max(result.g, lost);
      else if ( mode > 0.5 ) result.g = lost;
      gl_FragColor = result;
    }`;
    }

    /**
     * @override
     * @remarks
     * Horizontal into a scratch target, then vertical into the output. `getFilterTexture()` matches
     * the current filter frame, so `vTextureCoord` and the mask coordinate mean the same place in
     * both passes. The PIXI blur is still what `canvas.addBlurFilter` rescales on zoom; this reads
     * its numbers and never runs it.
     */
    apply(filterManager, input, output, clear) {
      const u = this.uniforms;
      u.screenDimensions = canvas.screenDimensions;
      u.wallTexture = wallMask.texture();
      const { sigma, spacing, taps } = kernel();

      // Nothing to blur, or no mask yet: pass the field through untouched.
      if (!u.wallTexture || !(sigma > 0) || !taps) {
        u.taps = 0;
        u.sigma = 1;
        u.direction = [1, 0];
        filterManager.applyFilter(this, input, output, clear);
        return;
      }

      // The line must be at least a step wide; the corner pass steps furthest.
      const cornerStep = (3 * sigma) / CORNER_SAMPLES;
      wallMask.requireWidth(Math.max(spacing, cornerPass ? cornerStep : 0) + BARRIER_MARGIN);

      u.sigma = sigma;
      u.spacing = spacing;
      u.taps = taps;
      u.cornerStep = cornerStep;

      const temp = filterManager.getFilterTexture();
      if (!cornerPass) {
        u.mode = 0;
        u.direction = [1, 0];
        filterManager.applyFilter(this, input, temp, PIXI.CLEAR_MODES.CLEAR);
        u.direction = [0, 1];
        filterManager.applyFilter(this, temp, output, clear);
        filterManager.returnFilterTexture(temp);
        return;
      }

      // The separable passes into scratch targets, then the corner pass into the output. The
      // scratch targets are RGBA, so green carries what walls cut off; the output is the field's
      // own red-only texture.
      const second = filterManager.getFilterTexture();
      u.mode = 1;
      u.direction = [1, 0];
      filterManager.applyFilter(this, input, temp, PIXI.CLEAR_MODES.CLEAR);
      u.mode = 2;
      u.direction = [0, 1];
      filterManager.applyFilter(this, temp, second, PIXI.CLEAR_MODES.CLEAR);
      u.mode = 3;
      u.fieldTexture = input;
      filterManager.applyFilter(this, second, output, clear);
      u.fieldTexture = null;
      filterManager.returnFilterTexture(second);
      filterManager.returnFilterTexture(temp);
    }
  };
}

let CompositeClass = null;

function wallStoppingFilter() {
  CompositeClass ??= buildComposite();
  composite ??= CompositeClass.create();
  composite[MARK] = true;
  composite.padding = 0;
  return composite;
}

export function registerSettings() {
  game.settings.register(MODULE_ID, SETTING_SHARP_WALLS, {
    name: "Keep brightness hard at walls",
    hint:
      "Light stops at a wall, but the softening does not: it spreads brightness about one " +
      "transition width past every hard edge, so a lit room glows through its own walls and a " +
      "dark one picks up the corridor outside. This stops the softening at any wall that " +
      "blocks light, and softens everything else as before.",
    scope: "world",
    // Console only.
    config: false,
    type: Boolean,
    default: true,
    onChange: () => {
      wallMask.invalidate();
      sync({ force: true });
    },
  });

  game.settings.register(MODULE_ID, SETTING_BLUR, {
    name: "Soften brightness boundaries with a blur",
    hint:
      "Blurs the whole brightness map in one pass instead of building a gradient around each " +
      "region. Same width setting, far cheaper, and it softens every boundary rather than only " +
      "the ones the model enumerates. Off uses the per-region gradients instead, which give a " +
      "more controlled ramp shape at a much higher cost.",
    scope: "world",
    // Console only.
    config: false,
    type: Boolean,
    default: true,
    onChange: () => sync({ force: true }),
  });
}

/**
 * Attach, retune or remove the field blur.
 *
 * @remarks
 * Through `canvas.addBlurFilter`, which keeps the strength in world units across zoom
 * (`board.mjs:1657-1670`). `padding` keeps the map's border from darkening.
 *
 * @returns {object|null} What was applied
 */
export function sync({ force = false } = {}) {
  const container = canvas?.effects?.illumination?.darknessLevelMeshes;
  if (!container) return null;

  if (!isEnabled()) {
    if (filter) {
      canvas.blurFilters?.delete(filter);
      container.filters = null;
      filter = null;
      composite = null;
      lastStrength = null;
      container.renderDirty = true;
    }
    return null;
  }

  // A Gaussian's visible extent is about twice its strength.
  const strength = width() / 2;

  if (!(strength > 0)) {
    if (filter) {
      canvas.blurFilters?.delete(filter);
      container.filters = null;
      filter = null;
      composite = null;
    }
    return null;
  }

  if (!filter) {
    filter = new PIXI.BlurFilter(strength, qualityFor(strength), undefined, 15);
    filter[MARK] = true;
    filter.padding = 0;
  }

  // With walls on, the wall-stopping blur (§6.4.7b) reads its kernel off `filter` instead.
  const outer = sharpWalls() ? wallStoppingFilter() : filter;
  if (container.filters?.[0] !== outer) container.filters = [outer];

  // Retuned every sync: zoom moves `filter.blur`.
  filter.quality = qualityFor(strength);

  if (force || lastStrength !== strength) {
    filter._configuredStrength = strength;
    // The `PIXI.BlurFilter` is registered, since zoom rescales its `blur`.
    canvas.addBlurFilter(filter);
    lastStrength = strength;
    container.renderDirty = true;
  }

  if (sharpWalls()) wallMask.sync();

  return {
    strength,
    quality: filter.quality,
    applied: container.filters?.[0] === outer,
    sharpWalls: sharpWalls(),
  };
}

/**
 * Turn the corner pass on or off, for comparing. Not saved: a reload turns it back on.
 *
 * @param {boolean} [on=!cornerPass]
 * @returns {boolean} Whether it is now on
 */
export function setCornerPass(on = !cornerPass) {
  cornerPass = !!on;
  wallMask.invalidate();
  const container = canvas?.effects?.illumination?.darknessLevelMeshes;
  if (container) container.renderDirty = true;
  return cornerPass;
}

/** Scene teardown. The container goes with the canvas; this only drops the local references. */
export function dispose() {
  if (filter) canvas?.blurFilters?.delete(filter);
  filter = null;
  composite = null;
  lastStrength = null;
  wallMask.dispose();
}

/**
 * Debug readout.
 *
 * @remarks
 * `applied: true` with nothing softer: the output is not reaching the cached texture. Compare
 * `render.meshAt()` either side of a boundary; a blurred field reads intermediate values.
 */
export function status() {
  const container = canvas?.effects?.illumination?.darknessLevelMeshes;
  const report = {
    enabled: isEnabled(),
    strength: lastStrength,
    // In world units; `blur` is what PIXI is running, which is this times the stage scale.
    running: filter?.blur ?? null,
    // `tapSpacing` well above `TAP_SPACING` bands (§6.4.8); at `MAX_QUALITY` the width is too wide.
    quality: filter?.quality ?? null,
    tapSpacing: filter ? +(filter.blur / filter.quality).toFixed(2) : null,
    applied: container?.filters?.[0] === filter && !!filter,
    // Above zero means the halos are also running, which would soften everything twice.
    haloesExpected: !isEnabled(),
    // §6.4.7b. `wallKernel` in screen pixels; `spacing` must stay under `wall.drawn`.
    sharpWalls: sharpWalls(),
    composited: container?.filters?.[0] === composite && !!composite,
    cornerPass,
    wallKernel: sharpWalls() ? Object.fromEntries(Object.entries(kernel()).map(([k, v]) => [k, +v.toFixed(2)])) : null,
    wall: wallMask.status(),
    children: container?.children?.length ?? null,
  };
  console.error(`${MODULE_ID} | field blur`, report);
  return report;
}
