/**
 * What the viewer is shown where they cannot see: keeping the model from showing through fog.
 *
 * 1. {@link applyPatch}: the darkness layer is the one effects layer core never vision-masks
 *    (`darkness-effects.mjs:27` installs a plain `VoidFilter`), so a darkness source mesh draws
 *    through walls. It gets a `VisualEffectsMaskingFilter` in `BACKGROUND` mode, whose replacement
 *    is `vec4(0.0)` (`effects-masking.mjs:154`), registered in
 *    `canvas.effects.visualEffectsMaskingFilters` so core's `toggleMaskingFilters` switches it with
 *    the other three. Changes core behavior for every darkness source, for consistency with light.
 * 2. {@link applyFilterPatch}: the masking filter's replacement color for unseen areas samples the
 *    darkness-level texture, which since §7.0 holds the model.
 * 3. {@link applyFowPatch}: the fog overlay's explored dimming, made adjustable.
 */

import { MODULE_ID } from "../constants.mjs";
import { flag, number } from "../settings-cache.mjs";
import { TIER, darknessTable } from "../model/tiers.mjs";
import * as obstructed from "./obstructed.mjs";
import { greyInputs } from "./greyscale.mjs";

export const SETTING_DARKNESS_MASK = "maskDarknessByVision";

const PATCH_MARK = "pf1LightingDarknessMasked";

let patched = false;
let lastPass = null;

export function isEnabled() {
  try {
    return game.settings.get(MODULE_ID, SETTING_DARKNESS_MASK) === true;
  } catch {
    return true;
  }
}

export function registerSettings() {
  game.settings.register(MODULE_ID, SETTING_DARKNESS_MASK, {
    name: "Darkness is hidden where a creature cannot see",
    hint:
      "Stops a darkness source from being drawn in areas outside the viewer's vision. Foundry " +
      "masks its light and colour layers this way and does not mask darkness, so a darkness " +
      "bubble is otherwise visible — and visibly moving — through walls.",
    scope: "world",
    // Console only.
    config: false,
    type: Boolean,
    default: true,
    onChange: () => {
      // The filter is built in `_draw`, so the switch takes effect on the next canvas draw.
      if (canvas?.ready) canvas.draw();
    },
  });

  game.settings.register(MODULE_ID, SETTING_FOG_IGNORES_MODEL, {
    name: "Unseen areas read as Dark",
    hint:
      "Foundry paints areas a creature cannot see from the darkness-level texture, which this " +
      "module writes its light levels into — so every darkness bubble and umbra shows through " +
      "fog. With this on, unseen ground reads at the model's Dark level instead: one fixed " +
      "brightness, the same on every scene. It also stops the coloration layer adding a wash " +
      "there, which Foundry scales by the scene's global illumination.",
    scope: "world",
    // Console only.
    config: false,
    type: Boolean,
    default: true,
    // No redraw: the shader keeps both branches and `apply` picks between them every frame.
    onChange: () => {},
  });

  game.settings.register(MODULE_ID, SETTING_UNSEEN_DIMMING, {
    name: "Dimming of explored ground you cannot see",
    hint:
      "How far explored ground outside the viewer's current vision is taken toward black, on top " +
      "of already being drawn at Dark. Foundry hard-codes this at 0.5, which stacks badly on dark " +
      "terrain. Unexplored ground stays solid black either way — that distinction is the one " +
      "thing the fog overlay carries that nothing else does.",
    scope: "world",
    // Console only.
    config: false,
    type: Number,
    range: { min: 0, max: 1, step: 0.05 },
    default: 0.2,
    // Read live in `apply`, so nothing has to be rebuilt.
    onChange: () => {},
  });
}

/* -------------------------------------------- */
/*  3. How dark explored-but-unseen ground goes */
/* -------------------------------------------- */

export const SETTING_UNSEEN_DIMMING = "unseenDimming";

const FOW_MARK = "pf1LightingFowFilter";
let fowPatched = false;

/** How far explored-but-currently-unseen ground is taken toward black, 0..1. */
export function unseenDimming() {
  return Math.min(1, Math.max(0, number(SETTING_UNSEEN_DIMMING, 0.2)));
}

/**
 * Make the fog-of-war overlay's explored dimming adjustable. Core hard-codes it at 0.5, on ground
 * already clamped to Dark (§4.3.1) and replaced by the masking filter (§6.2.10). Unexplored stays
 * solid black.
 *
 * @remarks
 * A substitution into core's `_createFragmentShader` output, a method with option branches; the
 * match is reported in {@link status}.
 */
export function applyFowPatch() {
  if (fowPatched) return;
  const Base = CONFIG.Canvas?.visibilityFilter;
  if (!Base || Base[FOW_MARK]) return;
  fowPatched = true;

  CONFIG.Canvas.visibilityFilter = class extends Base {
    static [FOW_MARK] = true;

    /**
     * A getter, as core's is. Textures default to `null`, filled by `apply`: v14's `mergeObject`
     * recurses into a texture found on both sides and the effects group fails to draw.
     */
    static get defaultUniforms() {
      return {
        ...super.defaultUniforms,
        pf1ExploredAlpha: 0.2,
        pf1HasObstructed: false,
        pf1ObstructedMemory: 0.5,
        pf1HasFeather: false,
        pf1FeatherTexture: null,
        pf1ObstructedTexture: null,
        pf1Grey: 0,
        pf1GreyLevels: [2 / 3, 1],
        pf1GreyFlat: 0,
        pf1LevelTexture: null,
      };
    }

    /** Whether the substitution took, for {@link status}. */
    static pf1Matched = null;

    /** Whether §4.3.5's obstructed-memory substitution took, for {@link status}. */
    static pf1ObstructedMatched = null;

    /** Whether §4.3.5's edge-fade substitution took, for {@link status}. */
    static pf1FeatherMatched = null;


    /** @override */
    static _createFragmentShader(options = {}) {
      const source = super._createFragmentShader(options);
      // The persistent-vision variant has no explored branch to miss.
      const expected = source.includes("exploredColor");
      const patched = source
        .replace("vec3(1.0)), 0.5)", "vec3(1.0)), pf1ExploredAlpha)")
        .replace("uniform vec3 unexploredColor;", "uniform vec3 unexploredColor;\n    uniform float pf1ExploredAlpha;");

      const took = patched !== source;

      // §4.3.5: obstructed ground keeps core's explored fog, thinned by the memory setting, never
      // brighter than the ground seen directly. `v` is core's vision sample.
      const anchor = "vec3(1.0)), pf1ExploredAlpha);";
      const withObstructed = (took && patched.includes(anchor))
        ? patched
          .replace(anchor, `${anchor}
      if ( pf1HasObstructed ) {
        float pf1Obstructed = texture2D(pf1ObstructedTexture, vMaskTextureCoord).r * (1.0 - v);
        explored.a *= 1.0 - (pf1ObstructedMemory * pf1Obstructed);
        // The overlay is drawn after §6.2.11's greyscale, so over obstructed ground, and the edge
        // fade's rim beside it, it is greyed here by the same ramp.
        if ( pf1Grey > 0.0 ) {
          float pf1Region = texture2D(pf1ObstructedTexture, vMaskTextureCoord).g;
          if ( pf1HasFeather ) {
            pf1Region = max(pf1Region, clamp(texture2D(pf1FeatherTexture, vMaskTextureCoord).r * 2.0, 0.0, 1.0));
          }
          float pf1Level = texture2D(pf1LevelTexture, vMaskTextureCoord).r;
          float pf1Ramp = clamp((pf1Level - pf1GreyLevels.x) / (pf1GreyLevels.y - pf1GreyLevels.x), 0.0, 1.0);
          float pf1Luma = dot(explored.rgb, vec3(0.2126, 0.7152, 0.0722));
          explored.rgb = mix(explored.rgb, vec3(pf1Luma), mix(pf1Ramp, 1.0, pf1GreyFlat) * pf1Grey * pf1Region);
        }
      }`)
          .replace("uniform float pf1ExploredAlpha;", `uniform float pf1ExploredAlpha;
    uniform bool pf1HasObstructed;
    uniform float pf1ObstructedMemory;
    uniform sampler2D pf1ObstructedTexture;
    uniform bool pf1HasFeather;
    uniform sampler2D pf1FeatherTexture;
    uniform float pf1Grey;
    uniform vec2 pf1GreyLevels;
    uniform float pf1GreyFlat;
    uniform sampler2D pf1LevelTexture;`)
        : patched;

      // §4.3.5's edge fade: on seen ground (`v`), core draws nothing; draw the explored overlay on the
      // rim, twice the feather's red, at the strength the umbra had at the boundary (its lightness is
      // the feather's green), fading out from it. Weighted by `v` times the rim, not `v` alone: off the rim
      // the mix must leave core's overlay be, or partly seen fragments get core's `1 − v` squared.
      const fadeAnchor = "gl_FragColor = mix(fow, vec4(0.0), v);";
      const withFeather = (withObstructed !== patched) && withObstructed.includes(fadeAnchor)
        ? withObstructed.replace(fadeAnchor, `${fadeAnchor}
      if ( pf1HasFeather ) {
        vec4 pf1Feather = texture2D(pf1FeatherTexture, vMaskTextureCoord);
        float pf1Edge = clamp(pf1Feather.r * 2.0, 0.0, 1.0);
        float pf1RimAlpha = pf1ExploredAlpha * (1.0 - (pf1ObstructedMemory * pf1Feather.g));
        gl_FragColor = mix(gl_FragColor, vec4(explored.rgb, pf1RimAlpha), v * pf1Edge);
      }`)
        : withObstructed;

      if (expected && !took) {
        console.error(
          `${MODULE_ID} | fog dimming: core's VisibilityFilter no longer matches — leaving it alone.`
        );
      }
      if (expected) CONFIG.Canvas.visibilityFilter.pf1Matched = took;
      // The persistent-vision variant has no explored branch, so nothing to match there.
      if (expected && !options.persistentVision) {
        CONFIG.Canvas.visibilityFilter.pf1ObstructedMatched = withObstructed !== patched;
        CONFIG.Canvas.visibilityFilter.pf1FeatherMatched = withFeather !== withObstructed;
        if (withObstructed === patched) {
          console.error(`${MODULE_ID} | obstructed ground: the fog memory substitution did not match – leaving it out.`);
        }
      }
      return took ? withFeather : source;
    }

    /** @override */
    apply(filterManager, input, output, clear, currentState) {
      // Live, so the setting is a slider rather than a redraw.
      if ("pf1ExploredAlpha" in this.uniforms) this.uniforms.pf1ExploredAlpha = unseenDimming();
      if ("pf1HasObstructed" in this.uniforms) {
        const texture = obstructed.activeTexture();
        this.uniforms.pf1HasObstructed = !!texture;
        this.uniforms.pf1ObstructedTexture = texture ?? PIXI.Texture.EMPTY;
        this.uniforms.pf1ObstructedMemory = obstructed.memory();
        const { strength, colour, dark, flat } = greyInputs();
        this.uniforms.pf1Grey = (texture && obstructed.lightShows()) ? strength : 0;
        this.uniforms.pf1GreyLevels = [colour, dark];
        this.uniforms.pf1GreyFlat = flat;
        this.uniforms.pf1LevelTexture = canvas.effects?.illumination?.renderTexture ?? PIXI.Texture.EMPTY;
        const feather = obstructed.featherTexture();
        this.uniforms.pf1HasFeather = !!feather;
        this.uniforms.pf1FeatherTexture = feather ?? PIXI.Texture.EMPTY;
      }
      super.apply(filterManager, input, output, clear, currentState);
    }
  };
}

/**
 * Swap the darkness layer's `VoidFilter` for a vision-masking one. A prototype patch on `_draw`
 * (no CONFIG slot: `groups/effects.mjs:125`); the original runs first and its filter is replaced.
 */
export function applyPatch() {
  if (patched) return;
  const proto = foundry.canvas.layers?.CanvasDarknessEffects?.prototype;
  if (!proto?._draw || proto[PATCH_MARK]) return;
  patched = true;
  proto[PATCH_MARK] = true;

  const original = proto._draw;
  proto._draw = async function pf1LightingDarknessDraw(...args) {
    const result = await original.apply(this, args);
    if (!isEnabled()) {
      lastPass = { applied: false, reason: "disabled" };
      return result;
    }

    try {
      const Masking = CONFIG.Canvas.visualEffectsMaskingFilter;
      const filter = Masking.create({
        visionTexture: canvas.masks.vision.renderTexture,
        darknessLevelTexture: canvas.effects.illumination.renderTexture,
        // Mode 0: an unseen area gets nothing from this layer.
        mode: Masking.FILTER_MODES.BACKGROUND,
      });
      // As the `VoidFilter` was: the darkness layer draws over the primary texture.
      filter.blendMode = PIXI.BLEND_MODES.NORMAL;

      this.filter = filter;
      this.filterArea = canvas.app.renderer.screen;
      this.filters = [filter];
      canvas.effects.visualEffectsMaskingFilters.add(filter);

      lastPass = { applied: true, mode: Masking.FILTER_MODES.BACKGROUND };
    } catch (error) {
      // Fail open: core's `VoidFilter` stays.
      console.error("PF1 Lighting | darkness vision mask failed", error);
      lastPass = { applied: false, reason: error?.message ?? "error" };
    }

    return result;
  };
}

/* -------------------------------------------- */
/*  2. Fog must not read the model                */
/* -------------------------------------------- */

/**
 * 2. The replacement color for unseen areas (`effects-masking.mjs:153-158`) samples
 * `darknessLevelTexture`, which `illumination-effects.mjs:120` binds to the container
 * `render/darkness-texture.mjs` writes the model into. So fog rendered every darkness disc and umbra.
 * The fix reads a constant level instead, so unseen ground renders at the model's Dark.
 *
 * A `CONFIG.Canvas.visualEffectsMaskingFilter` swap (`config.mjs:701`), built from whatever is
 * installed. §10.7's ambient areas stop showing through fog too.
 */
export const SETTING_FOG_IGNORES_MODEL = "fogIgnoresModel";

const FILTER_MARK = "pf1LightingFogFilter";

let filterPatched = false;

export function fogIgnoresModel() {
  return flag(SETTING_FOG_IGNORES_MODEL, true);
}

/**
 * Swap `CONFIG.Canvas.visualEffectsMaskingFilter` for one whose unseen replacement ignores the
 * darkness-level texture.
 *
 * @remarks
 * The header is copied from core with one line changed: a copy breaks loudly on a version bump,
 * where a failed `replace()` would silently stop masking.
 */
export function applyFilterPatch() {
  if (filterPatched) return;
  const Base = CONFIG.Canvas?.visualEffectsMaskingFilter;
  if (!Base || Base[FILTER_MARK]) return;
  filterPatched = true;

  CONFIG.Canvas.visualEffectsMaskingFilter = class extends Base {
    static [FILTER_MARK] = true;

    static get defaultUniforms() {
      return {
        ...super.defaultUniforms,
        pf1SceneDarkness: 0,
        pf1HasObstructed: false,
        // `null`, filled by `apply` (see the defaults note above).
        pf1ObstructedTexture: null,
        pf1HasFeather: false,
        pf1FeatherTexture: null,
      };
    }

    static fragmentHeader = `
    varying vec2 vTextureCoord;
    varying vec2 vMaskTextureCoord;
    uniform float contrast;
    uniform float saturation;
    uniform float exposure;
    uniform vec3 ambientDarkness;
    uniform vec3 ambientDaylight;
    uniform vec3 replacementColor;
    uniform vec3 tint;
    uniform sampler2D uSampler;
    uniform sampler2D visionTexture;
    uniform sampler2D darknessLevelTexture;
    uniform bool enableVisionMasking;
    uniform int mode;
    uniform float pf1SceneDarkness;
    uniform bool pf1HasObstructed;
    uniform sampler2D pf1ObstructedTexture;
    uniform bool pf1HasFeather;
    uniform sampler2D pf1FeatherTexture;
    vec4 baseColor;
    vec4 finalColor;
    ${this.CONSTANTS}
    ${this.PERCEIVED_BRIGHTNESS}

    // §4.3.5's edge fade. \`pf1Vision\` is the vision mask with a rim beside obstructed ground taken
    // out of it, so the replacement reaches past the umbra's edge and fades; \`pf1Seen\` is the mask as
    // core has it, and \`pf1RimLight\` the umbra's lightness at the boundary. Set by \`pf1ReadVision\`.
    float pf1Vision;
    float pf1Seen;
    float pf1RimLight;
    float pf1Edge;
    float pf1Band;

    void pf1ReadVision() {
      pf1Seen = texture2D(visionTexture, vMaskTextureCoord).r;
      pf1Vision = pf1Seen;
      pf1RimLight = 0.0;
      pf1Edge = 0.0;
      pf1Band = 0.0;
      if ( pf1HasFeather ) {
        vec4 feather = texture2D(pf1FeatherTexture, vMaskTextureCoord);
        pf1Edge = clamp(feather.r * 2.0, 0.0, 1.0);
        pf1Vision = pf1Seen * (1.0 - pf1Edge);
        pf1RimLight = feather.g;
        // 1 on the boundary (the blurred region at 0.5), 0 deep inside and past the blur's reach.
        pf1Band = 1.0 - abs((2.0 * feather.r) - 1.0);
      }
    }

    vec4 getReplacementColor() {
      if ( mode == 0 ) return vec4(0.0);
      if ( mode == 2 ) return vec4(replacementColor, 1.0);
      // The only line that differs from core. It samples \`darknessLevelTexture\`, which since §7.0
      // is this module's model, so fog reproduced every darkness disc and umbra in it. A negative
      // \`pf1SceneDarkness\` is the off switch and restores core's behaviour exactly, so the setting
      // needs no second shader.
      float darknessLevel = pf1SceneDarkness >= 0.0
        ? pf1SceneDarkness
        : texture2D(darknessLevelTexture, vMaskTextureCoord).r;
      // §4.3.5's obstructed ground shows its light by being drawn partly seen (\`fragmentCore\`), not by
      // a level here: the same replacement as all unseen ground.
      return vec4(mix(ambientDaylight, ambientDarkness, darknessLevel), 1.0);
    }
    `;

    // Copied from core (`effects-masking.mjs` `fragmentCore`) with the vision sample replaced by
    // §4.3.5's softened one, for the header's reason: a copy breaks loudly on a version bump.
    static fragmentCore = `
    // Get the base color from the filter sampler
    finalColor = texture2D(uSampler, vTextureCoord);

    // Handling vision masking
    if ( enableVisionMasking ) {
      pf1ReadVision();
      float pf1Weight = pf1Vision;
      // §4.3.5 "Drawn partly seen": obstructed ground is mixed toward its own lit pixels by its
      // lightness, the recipe seen ground under a fog region gets from its vision value. Lightness
      // already carries the depth fade and the fog, so where depth reaches 0 it equals the vision of
      // the ground beside it and the two meet without a seam. The mask's lightness is grown over core's
      // blur ramp, so the larger of the two fills it. About the boundary, the feather's eased weight.
      if ( pf1HasObstructed ) {
        pf1Weight = max(texture2D(pf1ObstructedTexture, vMaskTextureCoord).r, pf1Seen);
        if ( pf1HasFeather ) pf1Weight = mix(pf1Weight, pf1RimLight, pf1Band);
      }
      finalColor = mix( getReplacementColor(),
                        finalColor,
                        pf1Weight);
    }
    `;

    /** @override */
    apply(filterManager, input, output, clear, currentState) {
      // §4.3.5: illumination and coloration draw obstructed ground partly seen, while fog ignores the model.
      const { ILLUMINATION, COLORATION } = this.constructor.FILTER_MODES;
      const lit = (this.uniforms.mode === ILLUMINATION) || (this.uniforms.mode === COLORATION);
      const mask = (lit && fogIgnoresModel() && obstructed.lightShows()) ? obstructed.activeTexture() : null;
      this.uniforms.pf1HasObstructed = !!mask;
      this.uniforms.pf1ObstructedTexture = mask ?? PIXI.Texture.EMPTY;
      // Every mode fades: lighting, light color, and the darkness layer all step at the same edge.
      const feather = obstructed.featherTexture();
      this.uniforms.pf1HasFeather = !!feather;
      this.uniforms.pf1FeatherTexture = feather ?? PIXI.Texture.EMPTY;
      if (this.uniforms.mode === this.constructor.FILTER_MODES.ILLUMINATION) {
        // Per frame. The model's Dark, not the scene's darkness, so unseen ground does not track
        // the slider. `-1` is the sentinel for use-the-texture.
        this.uniforms.pf1SceneDarkness = fogIgnoresModel() ? darknessTable()[TIER.DARK] : -1;
      } else if (
        this.uniforms.mode === this.constructor.FILTER_MODES.COLORATION &&
        fogIgnoresModel()
      ) {
        // Coloration blends `ADD` (`coloration-effects.mjs:47`) and core replaces unseen fragments
        // with `canvas.colors.background` (`effects.mjs:239`), a grey. Black is the additive identity.
        // Per frame: `refreshLighting` rewrites the uniform.
        const c = this.uniforms.replacementColor;
        if (c) c[0] = c[1] = c[2] = 0;
      }
      super.apply(filterManager, input, output, clear, currentState);
    }
  };
}

/**
 * Whether the corrections are in force. `enableVisionMasking: false` is expected with token vision
 * off. `fogFilter: false` with `fogIgnoresModel: true`: another module replaced the class.
 */
export function status() {
  const filter = canvas?.effects?.darkness?.filter;
  const illumination = canvas?.effects?.illumination?.filter;
  const report = {
    patched,
    enabled: isEnabled(),
    ...(lastPass ?? { applied: false, reason: "not drawn yet" }),
    registered: canvas?.effects?.visualEffectsMaskingFilters?.has(filter) ?? false,
    enableVisionMasking: filter?.uniforms?.enableVisionMasking ?? null,
    tokenVision: canvas?.scene?.tokenVision ?? null,

    // The half that fixes the model showing through fog.
    fogIgnoresModel: fogIgnoresModel(),
    fogFilter: CONFIG.Canvas?.visualEffectsMaskingFilter?.[FILTER_MARK] === true,
    // Must equal the model's Dark level, not the scene's darkness. `null`: no filter at all.
    unseenLevel: illumination?.uniforms?.pf1SceneDarkness ?? null,
    modelDark: darknessTable()[TIER.DARK],
    sceneDarkness: canvas?.environment?.darknessLevel ?? null,
    // Should be zero on all three channels.
    colorationReplacement: [...(canvas?.effects?.coloration?.filter?.uniforms?.replacementColor ?? [])],
    // `fowMatched: false`: core's shader moved and the setting does nothing.
    unseenDimming: unseenDimming(),
    fowPatched: CONFIG.Canvas?.visibilityFilter?.[FOW_MARK] === true,
    fowMatched: CONFIG.Canvas?.visibilityFilter?.pf1Matched ?? null,
    fowAlpha: canvas?.visibility?.filter?.uniforms?.pf1ExploredAlpha ?? null,
    // §4.3.5. `obstructedMatched: false` means the fog memory substitution found nothing.
    obstructedMatched: CONFIG.Canvas?.visibilityFilter?.pf1ObstructedMatched ?? null,
    obstructedActive: !!obstructed.activeTexture(),
    featherMatched: CONFIG.Canvas?.visibilityFilter?.pf1FeatherMatched ?? null,
    featherActive: !!obstructed.featherTexture(),
  };
  console.error(`${MODULE_ID} | vision masking`, report);
  return report;
}
