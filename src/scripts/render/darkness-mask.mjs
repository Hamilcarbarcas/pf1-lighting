/**
 * What the viewer is shown where they cannot see. Two corrections, one concern.
 *
 * Both are about the same leak — the model becoming visible through fog — and they live in
 * different places, which is why there are two and why the first alone did not fix the report.
 *
 * 1. {@link applyPatch} — the darkness layer is the one effects layer core never vision-masks, so a
 *    darkness source mesh draws through walls.
 * 2. {@link applyFilterPatch} — the illumination filter's replacement colour for unseen areas is
 *    sampled from the darkness-level texture, which since §7.0 is where this module writes its
 *    model, so fog reproduces every darkness disc and umbra painted.
 *
 * The second is the one that mattered. Kept together because a reader chasing the model showing in
 * fog will land on one and needs to know about the other.
 *
 * 1. Vision-masking the darkness layer.
 *
 * Three of the four effect layers install a `VisualEffectsMaskingFilter` in their `_draw`:
 *
 * | Layer | Filter |
 * | --- | --- |
 * | `background-effects.mjs:58` | masking filter, `FILTER_MODES.BACKGROUND` |
 * | `illumination-effects.mjs:119` | masking filter, `FILTER_MODES.ILLUMINATION` |
 * | `coloration-effects.mjs:45` | masking filter, `FILTER_MODES.COLORATION` |
 * | `darkness-effects.mjs:27` | a plain `VoidFilter` |
 *
 * That filter's core is one `mix` (`effects-masking.mjs:173`):
 *
 * ```glsl
 * finalColor = mix(getReplacementColor(), finalColor, texture2D(visionTexture, vMaskTextureCoord).r);
 * ```
 *
 * Where the vision mask reads zero, the layer contributes its replacement colour instead of what it
 * drew. Light and colour get that treatment; darkness does not, so a `PointDarknessSource`
 * composites its darkened copy of the map everywhere it reaches, seen or not.
 *
 * In stock Foundry that barely surfaces, a darkness source being rare set dressing. In a module
 * built on them it is a live information leak: reported 2026-08-27 as players watching darkness
 * bubbles move through rooms they had no vision into.
 *
 * It looked like two different bugs. Umbras appeared to behave and darkness circles did not, which
 * sent the first round of diagnosis wrongly at `vision/umbra-mask.mjs`. The split is a rendering
 * one: with the §7.0 takeover on, `darkeningStrength` withholds the source mesh for every tier but
 * Supernatural Dark, so an ordinary darkness is a `dark` region in the illumination texture, already
 * masked, while a supernatural one is drawn as a source mesh on this layer and is not.
 *
 * That also explains why it only showed at normal or bright scene darkness: the leak is a darkened
 * copy of the map, distinguishable from its surroundings only when the surroundings are bright.
 *
 * `BACKGROUND` is the mode because `getReplacementColor` returns `vec4(0.0)` for mode 0
 * (`effects-masking.mjs:154`) — contribute nothing where unseen — which is right for a layer drawn
 * at `BLEND_MODES.NORMAL`. `ILLUMINATION` would substitute the ambient colour and `COLORATION` its
 * own replacement, both painting something into the dark rather than withholding it.
 *
 * Registering in `canvas.effects.visualEffectsMaskingFilters` is not bookkeeping: core owns the
 * `enableVisionMasking` uniform through `toggleMaskingFilters` (`groups/effects.mjs:425`), so a
 * scene with token vision disabled switches this off exactly as it switches off the other three.
 * Without the registration the darkness layer would stay masked on a scene where nothing else was —
 * a worse asymmetry than the one being fixed.
 *
 * This changes core behaviour for every darkness source, including other modules'. The argument for
 * doing it anyway is consistency: darkness starts behaving the way light already does. Decided
 * 2026-08-27 with that stated.
 *
 * It follows observer mode for free, `canvas.masks.vision` being whatever the current viewer's mask
 * is — so with GM sees through the selected token on, darkness outside that token's vision stops
 * being drawn for the GM too.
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
    // No control surface, matching the module's other corrections of core behaviour. Reachable from
    // the console — see `game.pf1Lighting.settings`.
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
    // No control surface, matching the module's other corrections of core behaviour.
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
    // No control surface, matching the module's other corrections of core behaviour.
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
 * Make the fog-of-war overlay's *explored* dimming adjustable. Core hard-codes it at 0.5.
 *
 * @remarks
 * A third, separate darkening of unseen ground, stacking on the other two. The texture is already
 * clamped to Dark there (§4.3.1) and the masking filter already replaces the colour (§6.2.10); then
 * `VisibilityFilter` composites a fog overlay on top of the finished scene, its explored branch
 * being `vec4(…, 0.5)` — half black, on ground already at the model's darkest tier. Reported
 * 2026-08-27 as too dark next to dark terrain, which is what three darkenings in a row look like.
 *
 * Unexplored is deliberately untouched. It is `vec4(unexploredColor, 1.0)`, solid black, and the one
 * distinction the fog overlay carries that nothing else does: never been there against cannot see
 * right now. Flattening the two would lose real information.
 *
 * A targeted substitution rather than a copy of the whole program — the opposite of
 * {@link applyFilterPatch}'s choice — because `_createFragmentShader` is a method here rather than a static
 * template. Copying it would mean reproducing both option branches and re-deriving them on every
 * Foundry release, while substituting into its output inherits whatever core does. The match is
 * checked and reported, so a version bump moving the literal shows up in {@link status} rather than
 * silently doing nothing.
 */
export function applyFowPatch() {
  if (fowPatched) return;
  const Base = CONFIG.Canvas?.visibilityFilter;
  if (!Base || Base[FOW_MARK]) return;
  fowPatched = true;

  CONFIG.Canvas.visibilityFilter = class extends Base {
    static [FOW_MARK] = true;

    /**
     * A getter, as core's is: core returns fresh objects (a matrix) for each filter.
     *
     * Textures default to `null`, as core's own `visionTexture` does, and `apply` fills them every
     * frame. Not `PIXI.Texture.EMPTY`: the masking filter's `create` spreads the defaults into the
     * update and merges it back over them, and v14's `mergeObject` recurses into any class instance
     * found on both sides, so a texture there is walked into and the effects group fails to draw.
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
      // The persistent-vision variant has no explored branch, so a miss there is correct rather
      // than a breakage — only report one when the branch is present.
      const expected = source.includes("exploredColor");
      const patched = source
        .replace("vec3(1.0)), 0.5)", "vec3(1.0)), pf1ExploredAlpha)")
        .replace("uniform vec3 unexploredColor;", "uniform vec3 unexploredColor;\n    uniform float pf1ExploredAlpha;");

      const took = patched !== source;

      // §4.3.5: obstructed ground keeps core's explored fog, thinned by the memory setting, so it is
      // lighter than ordinary fog but never brighter than the ground seen directly. An untinted map
      // laid over it instead (the first build) outshone Dark ground at night. `v` is core's vision
      // sample, declared earlier in the same branch.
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
      // the mix must leave core's overlay be. Weighted by `v` alone it squared core's `1 − v` on every
      // partly seen fragment (a vision edge, ground a fog region dims) whenever any umbra was on screen,
      // thinning the fog there (found in play 2026-12-05).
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
 * Swap the darkness layer's `VoidFilter` for a vision-masking one.
 *
 * @remarks
 * A prototype patch on `_draw` rather than a `CONFIG` class swap, there being no CONFIG slot for
 * this layer — `groups/effects.mjs:125` constructs `CanvasDarknessEffects` directly.
 *
 * The original is called first and its filter discarded rather than reimplemented. `_draw` is three
 * lines today, and reimplementing it would silently drop anything a future version adds; one wasted
 * `VoidFilter.create()` per canvas draw is not worth avoiding.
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
        // Mode 0. Its replacement colour is transparent, so an unseen area gets nothing from this
        // layer rather than a substituted colour — see the file header.
        mode: Masking.FILTER_MODES.BACKGROUND,
      });
      // The `VoidFilter` this replaces was `NORMAL`: the darkness layer alters the primary texture
      // by drawing over it rather than multiplying into it as illumination does.
      filter.blendMode = PIXI.BLEND_MODES.NORMAL;

      this.filter = filter;
      this.filterArea = canvas.app.renderer.screen;
      this.filters = [filter];
      canvas.effects.visualEffectsMaskingFilters.add(filter);

      lastPass = { applied: true, mode: Masking.FILTER_MODES.BACKGROUND };
    } catch (error) {
      // A filter fault must never stop the canvas drawing. Failing open leaves core's `VoidFilter`
      // in place, which is the pre-patch picture rather than a broken one.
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
 * 2. The replacement colour for unseen areas.
 *
 * The one that mattered; the first patch above changed almost nothing, being one layer too high.
 * Confirmed 2026-08-27 by switching `ambientTakeover` off and watching the discs leave the fog.
 *
 * Core paints unseen areas from `getReplacementColor()` (`effects-masking.mjs:153-158`):
 *
 * ```glsl
 * vec4 getReplacementColor() {
 *   if ( mode == 0 ) return vec4(0.0);
 *   if ( mode == 2 ) return vec4(replacementColor, 1.0);
 *   float darknessLevel = texture2D(darknessLevelTexture, vMaskTextureCoord).r;
 *   return vec4(mix(ambientDaylight, ambientDarkness, darknessLevel), 1.0);
 * }
 * ```
 *
 * and `illumination-effects.mjs:120` supplies `darknessLevelTexture:
 * canvas.effects.illumination.renderTexture`, which is `darknessLevelMeshes.renderTexture` — the
 * container `render/darkness-texture.mjs` writes the model into.
 *
 * So fog is not failing to hide the model; it is rendering it deliberately, per fragment, from a
 * texture that in stock Foundry only ever holds static region data. Every `dark` cell — every
 * darkness bubble, every umbra clamp — is reproduced faithfully in the dark.
 *
 * That explains two things that never fitted a simpler story. The circles were texture regions
 * rather than meshes — §6.4.1 measured one darkness source drawn out of seven with the takeover on,
 * `darkeningStrength` withholding the mesh for every tier but Supernatural Dark — so patch 1 had
 * almost nothing to act on. And it only showed at normal or bright scene darkness because the
 * replacement is `mix(ambientDaylight, ambientDarkness, darknessLevel)`: at high darkness both ends
 * of that mix are nearly the same colour and the discs vanish into it.
 *
 * The fix reads the scene's own darkness level instead of the texture, so unseen ground renders at
 * the scene's ambient — both the stock behaviour and the correct one (2026-08-27): areas with no
 * vision still take their brightness from the ambient level, so those behind walls being brighter is
 * normal.
 *
 * A `CONFIG.Canvas.visualEffectsMaskingFilter` swap rather than a prototype patch, that being a real
 * config slot (`config.mjs:701`) every layer reads fresh in `_draw`. Built from whatever is
 * currently installed rather than from the core class, so a module that got there first keeps its
 * behaviour — the same discipline as `render/pool.mjs`.
 *
 * The accepted consequence: §10.7's ambient regions stop showing through fog too, so an unlit cellar
 * reads at scene brightness in unexplored area (decided 2026-08-27). Separating them would mean a
 * second darkness-level texture holding only the static half, a great deal of machinery to reveal
 * architecture the map already shows.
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
 * The header is copied from core with one line changed rather than assembled by string surgery on
 * the original. `fragmentHeader` is a static template literal interpolating `${this.CONSTANTS}` and
 * `${this.PERCEIVED_BRIGHTNESS}` at class-definition time, so a subclass gets those for free; but a
 * textual `replace()` against it would fail silently the first time core reformatted a line, and a
 * shader that silently stops masking looks exactly like one that works. A copy breaks loudly on a
 * version bump instead — see the `SATURATION` note in `render/desaturate.mjs` for the other half of
 * this trade.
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
        // `null`, filled by `apply`: see the note on the darkness mask's defaults above.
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
      // §4.3.5: the illumination and coloration layers draw obstructed ground partly seen, and only
      // while the model is kept out of fog everywhere else.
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
        // Read live, per frame. Foundry animates darkness transitions without firing a document
        // update, so a value cached at filter creation is correct only until someone drags the
        // slider — the trap `registry.ambientTier` is read live to avoid.
        //
        // `-1` is not a darkness level but the sentinel the shader reads as use-the-texture, which
        // makes the setting a live toggle rather than a redraw.
        //
        // The model's Dark, not the scene's darkness (2026-08-27): a cell the model calls dark
        // should be the same pixel colour regardless of illumination settings. This line used to
        // read `canvas.environment.darknessLevel`, which made every unseen fragment on the map —
        // most of a player's view — render at whatever the scene's global-illumination slider said.
        // The largest of the remaining leaks, and this module's own, introduced by §6.2.8 for a
        // reason since solved better: §4.3.1 already clamps unseen ground to Dark in the texture, so
        // no darkness discs are left in it to bleed through, and the constant here is the same
        // answer arrived at from the other side.
        this.uniforms.pf1SceneDarkness = fogIgnoresModel() ? darknessTable()[TIER.DARK] : -1;
      } else if (
        this.uniforms.mode === this.constructor.FILTER_MODES.COLORATION &&
        fogIgnoresModel()
      ) {
        // The coloration layer blends `ADD` (`coloration-effects.mjs:47`), and core replaces its
        // unseen fragments with `canvas.colors.background` (`effects.mjs:239`), which is
        // `mix(darkness, daylight, 1 − sceneDarkness)`. So every pixel a viewer cannot see had a
        // grey added to it in proportion to the scene's global-illumination slider. Third of the
        // three leaks in the 2026-08-27 report, and the only one that is core's.
        //
        // Black is not a tuning choice but the identity for an additive layer: no coloured light
        // reaches ground nobody can see. Assigned per frame because `refreshLighting` rewrites the
        // uniform from `colors.background` whenever the environment changes.
        const c = this.uniforms.replacementColor;
        if (c) c[0] = c[1] = c[2] = 0;
      }
      super.apply(filterManager, input, output, clear, currentState);
    }
  };
}

/**
 * Whether either correction is actually in force.
 *
 * @remarks
 * `applied: true` with `enableVisionMasking: false` is the expected state on a scene with token
 * vision off — core toggles the uniform across every registered filter — and the one way the layer
 * mask correctly does nothing.
 *
 * `fogFilter: false` with `fogIgnoresModel: true` means the CONFIG swap did not happen, which on a
 * live world means another module replaced the class after `init`.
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
    // What the unseen replacement resolves to. Must equal the model's Dark level rather than the
    // scene's darkness — a value tracking `canvas.environment.darknessLevel` is the 2026-08-27 leak
    // returning. `null` means the illumination layer has no filter, a much larger problem.
    unseenLevel: illumination?.uniforms?.pf1SceneDarkness ?? null,
    modelDark: darknessTable()[TIER.DARK],
    sceneDarkness: canvas?.environment?.darknessLevel ?? null,
    // Zero on all three channels is the additive coloration layer contributing nothing where the
    // viewer cannot see. Anything above zero is a grey wash scaling with the scene's slider.
    colorationReplacement: [...(canvas?.effects?.coloration?.filter?.uniforms?.replacementColor ?? [])],
    // The fog overlay's explored dimming. `fowMatched: false` means core's shader moved and the
    // substitution found nothing, so the setting reads correctly and does nothing.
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
