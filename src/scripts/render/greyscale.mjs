/**
 * Greyscale, taken over. DESIGN.md §6.2.11.
 *
 * A creature seeing in black and white uses its eyes where there is light, so the boundary between
 * grey and color is a brightness boundary, the one this module already computes and blurs.
 *
 * Every vision-source layer samples the raw `canvas.primary.renderTexture` (`base-lighting.mjs:395`,
 * `point-vision-source.mjs:428`), so no change to the primary sprite can correct it. The five routes
 * greyscale reached the screen by:
 *
 * | # | Route | Applies to | Samples |
 * | --- | --- | --- | --- |
 * | 1 | `visionMode.canvas.shader` + `canvas.uniforms.saturation` | the whole canvas | raw primary texture |
 * | 2 | vision source background layer, `vision.defaults.saturation` | inside the FOV | raw primary texture, overpaints 1 |
 * | 3 | vision source illumination + coloration layers, same uniform | inside the FOV | |
 * | 4 | `lighting.*.postProcessingModes: ["SATURATION"]` via `VisualEffectsMaskingFilter` | whole effects layers | |
 * | 5 | §6.2.5's darkness-shader wrap | inside a darkness disc | raw primary texture |
 *
 * {@link neutralise} zeroes routes 1–4 for darkvision, and route 5 follows. Then
 * {@link buildFilterClass}'s one pass on `canvas.environment` (`primary` and `effects`; the fog
 * overlay, grid, and UI are siblings and stay in color) applies:
 *
 * ```
 * grey = clamp((level − colourLevel) / (darkLevel − colourLevel), 0, 1) × greyness × fogGate
 * ```
 *
 * `level` is the field at `vMaskTextureCoord`; both rungs come from `darknessTable()`, so the edge is
 * as soft as the brightness edge beside it. Tokens grey too, being in `primary`.
 */

import { MODULE_ID } from "../constants.mjs";
import { flag, number } from "../settings-cache.mjs";
import { TIER, darknessTable } from "../model/tiers.mjs";
import * as obstructed from "./obstructed.mjs";

export const SETTING_REGIONAL_GREY = "regionalGreyscale";
export const SETTING_FOG_GREY = "greyscaleInFog";

/** Remembered terrain keeps its color: memory is not a sense with a light level. */
const FOG_GREY_DEFAULT = 0;

/** How grey each vision mode's eyes are, by mode id, captured before {@link neutralise} zeroes it. */
const greynessByMode = new Map();

let filter = null;
let neutralised = false;

/* -------------------------------------------- */
/*  Settings                                    */
/* -------------------------------------------- */

export function isEnabled() {
  return flag(SETTING_REGIONAL_GREY, true);
}

/** How much of the greyscale reaches explored ground outside current vision, 0..1. */
export function fogGrey() {
  return Math.min(1, Math.max(0, number(SETTING_FOG_GREY, FOG_GREY_DEFAULT)));
}

export function registerSettings() {
  game.settings.register(MODULE_ID, SETTING_REGIONAL_GREY, {
    name: "Greyscale follows the brightness map",
    hint:
      "A creature seeing in black and white sees grey only where the model says there is no " +
      "light, and colour everywhere else. Off restores Foundry's five routes, which between them " +
      "grey the whole canvas whenever a darkvision token is selected.",
    scope: "world",
    // Console only.
    config: false,
    type: Boolean,
    default: true,
    onChange: () => {
      sync();
      // Off→on needs F5: `neutralise` runs once at `setup` (Appendix B.5).
      if (canvas?.ready) canvas.perception.update({ refreshLighting: true, refreshVision: true });
    },
  });

  game.settings.register(MODULE_ID, SETTING_FOG_GREY, {
    name: "Greyscale in explored fog",
    hint:
      "How much of the greyscale treatment reaches explored ground you cannot currently see. 0 " +
      "leaves remembered terrain in full colour; 1 treats it exactly like ground in view. The " +
      "middle exists because the boundary is your vision polygon, which moves with you.",
    scope: "world",
    // Console only: `game.pf1Lighting.settings("greyscaleInFog", 0.5)`.
    config: false,
    type: Number,
    range: { min: 0, max: 1, step: 0.05 },
    default: FOG_GREY_DEFAULT,
    // Read live in the filter's `apply`.
    onChange: () => {},
  });
}

/* -------------------------------------------- */
/*  The ramp                                    */
/* -------------------------------------------- */

/**
 * The two rungs the greyscale ramp spans, in darkness-level units: Dim (full color) and Dark, read
 * live. Guarded against equal rungs.
 *
 * @remarks
 * A wrong picture here is usually a right reading of a wrong field.
 */
function rungs() {
  const table = darknessTable();
  const dark = table[TIER.DARK] ?? 1;
  const colour = table[TIER.DIM] ?? 2 / 3;
  return { colour, dark: Math.max(dark, colour + 0.001) };
}

/**
 * How grey the current observer's eyes are, 0..1, from the vision source Foundry picks for canvas
 * tinting (`visibility.mjs:196`), keyed on `visionMode.id` ({@link greynessByMode}).
 *
 * @remarks
 * Blindsight is a second source (§4.5.3), at darkvision's captured greyness: echo is not light. The
 * mode's answer comes first.
 */
export function observerGreyness() {
  if (!isEnabled()) return 0;
  const source = canvas?.visibility?.visionModeData?.source;
  const byMode = greynessByMode.get(source?.visionMode?.id) ?? 0;
  if (byMode > 0) return byMode;

  const blindsight = source?.object?.actor?.system?.traits?.senses?.bs?.total ?? 0;
  if (blindsight > 0) return greynessByMode.get("darkvision") ?? 0;
  return 0;
}

/**
 * Is the observer's greyness flat rather than graded by light level? True when it perceives nothing
 * by light (`lightRadius === 0`: Sightless, blinded, or light perception off; §4.5.4), so the ramp
 * has no lit end. Through the getter, so the `blindness` mode's override counts
 * (`point-vision-source.mjs:154-156`).
 */
export function observerGreyIsFlat() {
  const source = canvas?.visibility?.visionModeData?.source;
  if (!source) return false;
  return (source.lightRadius ?? source.data?.lightRadius ?? 0) <= 0;
}

/**
 * The ramp's inputs for this frame, for this filter and for the fog overlay's copy of it
 * (`darkness-mask.mjs`), so the two grey obstructed ground alike.
 *
 * @returns {{strength: number, colour: number, dark: number, flat: number}}
 */
export function greyInputs() {
  return { strength: observerGreyness(), ...rungs(), flat: observerGreyIsFlat() ? 1 : 0 };
}

/* -------------------------------------------- */
/*  1. Disable every existing route             */
/* -------------------------------------------- */

/**
 * Zero Foundry's desaturation routes for darkvision, at `setup` (PF1 assigns the mode at `init`,
 * `pf1.mjs:261`). Rebuilt from `toObject()` through `mode.constructor`, as PF1 does
 * (`pf1/canvas/vision-modes.mjs:11-15`).
 *
 * @remarks
 * - 1: `canvas.uniforms.saturation`. The shader stays installed for its `tint` path.
 * - 2, 3: `vision.defaults.saturation`.
 * - 4: `postProcessingModes` on all four lighting channels.
 * - 5 follows: `desaturate.currentSaturation()` reads the zeroed saturation.
 *
 * `vision.darkness.adaptive` back to core's `false`. `monochromatic` and `lightAmplification` keep
 * their routes: neither is about where the light is.
 */
export function neutralise() {
  if (neutralised) return;
  if (!isEnabled()) return;

  const mode = CONFIG.Canvas?.visionModes?.darkvision;
  if (!mode) return;
  neutralised = true;

  const data = mode.toObject();

  // Captured before it is zeroed: the vision default, else the canvas uniform.
  const greyness = Math.clamp(
    -(data.vision?.defaults?.saturation ?? data.canvas?.uniforms?.saturation ?? 0),
    0,
    1
  );
  const id = data.id ?? "darkvision";
  greynessByMode.set(id, greyness);
  const oldSaturation = data.vision?.defaults?.saturation;

  if (data.canvas?.uniforms) data.canvas.uniforms.saturation = 0;
  if (data.vision?.defaults) data.vision.defaults.saturation = 0;
  if (data.vision?.darkness) data.vision.darkness.adaptive = false;
  for (const channel of ["background", "coloration", "illumination", "darkness"]) {
    const lighting = data.lighting?.[channel];
    if (lighting) lighting.postProcessingModes = [];
  }

  CONFIG.Canvas.visionModes.darkvision = new mode.constructor(data);
  clearStaleSaturation(id, oldSaturation);
}

/**
 * Documents are prepared before `setup`, so a token that has not been re-prepared since still holds
 * the old mode's saturation from PF1's `_syncSenses`, which route 2 then reads. §6.2.11.
 */
function clearStaleSaturation(id, oldSaturation) {
  if (!oldSaturation) return;
  for (const scene of game.scenes ?? []) {
    for (const token of scene.tokens ?? []) {
      if ((token.sight?.visionMode !== id) || (token.sight.saturation !== oldSaturation)) continue;
      if (token.flags?.pf1?.customVisionRules) continue;
      token.sight.saturation = 0;
    }
  }
}

/* -------------------------------------------- */
/*  2. One pass, at the end                     */
/* -------------------------------------------- */

/**
 * Desaturate the composited scene by the brightness field.
 *
 * @remarks
 * `AbstractBaseMaskFilter` for its vertex shader: `vMaskTextureCoord` is the fragment's screen UV,
 * for the screen-sized cached textures. Unpremultiplied for the luma, or soft edges get a grey halo.
 */
function buildFilterClass() {
  const Base = foundry.canvas.rendering.filters.AbstractBaseMaskFilter;

  return class MonochromeFilter extends Base {
    static defaultUniforms = {
      darknessTexture: null,
      visionTexture: null,
      hasObstructed: false,
      obstructedTexture: PIXI.Texture.EMPTY,
      screenDimensions: [1, 1],
      strength: 0,
      colourLevel: 2 / 3,
      darkLevel: 1,
      // 1 skips the level ramp ({@link observerGreyIsFlat}). `flat` is reserved in GLSL ES 3.00.
      flatGrey: 0,
      // Until the first `apply` writes {@link fogGrey}.
      fogGrey: FOG_GREY_DEFAULT,
    };

    /** @override */
    static _createFragmentShader() {
      return `
  precision ${PIXI.Program.defaultFragmentPrecision} float;
  varying vec2 vTextureCoord;
  varying vec2 vMaskTextureCoord;
  uniform sampler2D uSampler;
  uniform sampler2D darknessTexture;
  uniform sampler2D visionTexture;
  uniform bool hasObstructed;
  uniform sampler2D obstructedTexture;
  uniform float strength;
  uniform float colourLevel;
  uniform float darkLevel;
  uniform float fogGrey;
  uniform float flatGrey;

  void main() {
    vec4 color = texture2D(uSampler, vTextureCoord);

    if ( (strength > 0.0) && (color.a > 0.0) ) {
      float level = texture2D(darknessTexture, vMaskTextureCoord).r;
      float ramp = clamp((level - colourLevel) / (darkLevel - colourLevel), 0.0, 1.0);

      // An observer that perceives nothing by light has no lit half for the ramp to interpolate
      // toward, so the whole of its view is grey. \`mix\` rather than a branch: the value is uniform
      // across the draw, and a uniform-controlled branch is the one kind a driver still has to
      // compile both sides of.
      float grey = mix(ramp, 1.0, flatGrey) * strength;

      // \`step(0.001, …)\` rather than \`> 0.0\` is core's own idiom for this texture
      // (\`darkness-lighting.mjs:93\`), and the epsilon matters: the vision mask is antialiased at
      // its rim, so a strict test flickers along the polygon edge as the observer moves.
      if ( fogGrey < 1.0 ) {
        float seen = step(0.001, texture2D(visionTexture, vMaskTextureCoord).r);
        // §4.3.5's obstructed ground is cut from the vision mask but drawn with its live light, so it
        // is greyed as ground in view, not kept in colour as memory. Green marks the region, at any depth.
        if ( hasObstructed ) seen = max(seen, texture2D(obstructedTexture, vMaskTextureCoord).g);
        grey *= mix(fogGrey, 1.0, seen);
      }

      vec3 straight = color.rgb / color.a;
      float lum = dot(straight, vec3(0.2126, 0.7152, 0.0722));
      color.rgb = mix(color.rgb, vec3(lum) * color.a, grey);
    }

    gl_FragColor = color;
  }`;
    }

    /**
     * @override
     * @remarks
     * Every uniform is written per frame: all of them can change live.
     */
    apply(filterManager, input, output, clear, currentState) {
      const u = this.uniforms;
      const { strength, colour, dark, flat } = greyInputs();
      u.strength = strength;
      u.colourLevel = colour;
      u.darkLevel = dark;
      u.fogGrey = fogGrey();
      u.flatGrey = flat;
      // With light not showing there, obstructed ground is drawn as memory, and keeps memory's color.
      const mask = obstructed.lightShows() ? obstructed.activeTexture() : null;
      u.hasObstructed = !!mask;
      u.obstructedTexture = mask ?? PIXI.Texture.EMPTY;
      u.darknessTexture = canvas?.effects?.illumination?.renderTexture ?? PIXI.Texture.WHITE;
      u.visionTexture = canvas?.masks?.vision?.renderTexture ?? PIXI.Texture.WHITE;
      super.apply(filterManager, input, output, clear, currentState);
    }
  };
}

/**
 * The class, built once on first use.
 *
 * @remarks
 * Lazily, so the base class is not dereferenced at import.
 */
function filterClass() {
  FilterClass ??= buildFilterClass();
  return FilterClass;
}

let FilterClass = null;

/**
 * Attach or remove the pass.
 *
 * @remarks
 * At `canvasReady` (`canvas.environment` is rebuilt each draw). Appends to `filters`. One instance
 * is reused across draws, so no teardown. `filterArea` is the screen, or PIXI would allocate a
 * scene-sized target.
 */
export function sync() {
  const group = canvas?.environment;
  if (!group) return null;

  if (!isEnabled()) {
    if (filter && group.filters?.includes(filter)) {
      group.filters = group.filters.filter((f) => f !== filter);
    }
    return null;
  }

  filter ??= filterClass().create();
  group.filterArea = canvas.app.renderer.screen;
  if (!group.filters?.includes(filter)) group.filters = [...(group.filters ?? []), filter];

  return { attached: true };
}

export function registerHooks() {
  Hooks.on("canvasReady", () => sync());
}

/* -------------------------------------------- */
/*  Readout                                     */
/* -------------------------------------------- */

/**
 * Debug readout.
 *
 * @remarks
 * Nonzero `routes`: something else still desaturates. `attached: false` or `strength: 0` with a
 * darkvision token: the pass is not running. `pixel` is the level the filter samples; low where the
 * ground looks dark means the field is wrong (`render.meshAt()`).
 *
 * @param {number} [x] - Defaults to the cursor
 * @param {number} [y]
 */
export function status(x, y) {
  const mode = CONFIG.Canvas?.visionModes?.darkvision;
  const group = canvas?.environment;
  const point = x === undefined ? (canvas?.mousePosition ?? { x: 0, y: 0 }) : { x, y };
  const { colour, dark } = rungs();

  let pixel = null;
  try {
    const texture = canvas.effects.illumination.renderTexture;
    const screen = canvas.stage.worldTransform.apply(point);
    const frame = new PIXI.Rectangle(Math.round(screen.x), Math.round(screen.y), 1, 1);
    pixel = canvas.app.renderer.extract.pixels(texture, frame)?.[0] / 255;
  } catch (error) {
    console.error(`${MODULE_ID} | texture readback failed`, error);
  }

  const report = {
    enabled: isEnabled(),

    // All five routes should read zero or empty. Anything else is a second thing desaturating.
    neutralised,
    routes: {
      spriteSaturation: mode?.canvas?.uniforms?.saturation ?? null,
      visionSaturation: mode?.vision?.defaults?.saturation ?? null,
      adaptive: mode?.vision?.darkness?.adaptive ?? null,
      postProcess: ["background", "coloration", "illumination", "darkness"]
        .flatMap((c) => mode?.lighting?.[c]?.postProcessingModes ?? []),
      // Route 5, read where it is consumed rather than where it is declared.
      darknessWrap: canvas?.visibility?.visionModeData?.source?.visionModeOverrides?.saturation ?? null,
    },

    // The pass.
    attached: !!filter && (group?.filters?.includes(filter) ?? false),
    // Above zero only while a grey-vision token is the single vision source.
    strength: observerGreyness(),
    capturedModes: Object.fromEntries(greynessByMode),

    // The ramp's rungs, in darkness-level units.
    colour,
    dark,
    // True: the whole view is grey at `strength` (§4.5.4).
    flat: observerGreyIsFlat(),
    fogGrey: fogGrey(),

    // What the filter samples at the point.
    point: { x: Math.round(point.x), y: Math.round(point.y) },
    pixel,
    grey: pixel == null ? null : Math.min(1, Math.max(0, (pixel - colour) / (dark - colour))),
  };
  console.error(`${MODULE_ID} | greyscale`, report);
  return report;
}
