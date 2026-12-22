/**
 * Making a darkness source answer to the observer. DESIGN.md §6.2.5.
 *
 *   - Desaturation: grey vision keeps grey terrain inside a darkness bubble. Dormant under §6.2.11
 *     (the default), which zeroes the vision mode's `saturation`; the fallback with
 *     `regionalGreyscale` off.
 *   - Withholding: for blindsight the bubble is not drawn at all.
 *
 * A darkness source composites from the raw `canvas.primary.renderTexture`
 * (`point-darkness-source.mjs:217`), bypassing the vision mode's sprite shader
 * (`groups/primary.mjs:192-205`). Every darkness shader, animated ones included, ends on
 * {@link FRAGMENT_END}, so one substitution wraps them all. `saturation` is already a declared
 * uniform (`base-lighting.mjs:92`). Luma is inline: only the default shader includes
 * `perceivedBrightness`.
 */

import { MODULE_ID } from "../constants.mjs";

export const SETTING_DESATURATE = "desaturateDarkness";

/** The line every darkness shader ends on. */
const FRAGMENT_END = "gl_FragColor = vec4(finalColor, 1.0) * depth;";

/** Rec. 709 luma, matching Foundry's color-adjustment shader. */
const DESATURATE = `
  float pf1Luma = dot(finalColor, vec3(0.2126, 0.7152, 0.0722));
  finalColor = mix(finalColor, vec3(pf1Luma), clamp(saturation, 0.0, 1.0));
`;

/** One wrapped class per base class. */
const wrapped = new WeakMap();

export function isEnabled() {
  try {
    return game.settings.get(MODULE_ID, SETTING_DESATURATE) === true;
  } catch {
    return true;
  }
}

export function registerSettings() {
  game.settings.register(MODULE_ID, SETTING_DESATURATE, {
    name: "Darkness respects grey vision (fallback)",
    hint:
      "Desaturates what a darkness source draws, so a creature seeing in black and white does not " +
      "get full-colour terrain inside a darkness bubble. **Does nothing while 'Greyscale follows " +
      "the brightness map' is on**, which is the default: that takes over greyscale entirely and " +
      "greys the darkness disc along with everything else. This is the fallback for worlds that " +
      "turn the takeover off.",
    scope: "world",
    // Console only: `game.pf1Lighting.settings`.
    config: false,
    type: Boolean,
    default: true,
    onChange: () => {
      if (!canvas?.ready) return;
      // The shader class is chosen at initialization.
      for (const source of canvas.effects.darknessSources) source.object?.initializeLightSource?.();
      canvas.perception.update({ initializeLighting: true, refreshLighting: true });
    },
  });
}

/**
 * Wrap a darkness shader class so it honors `saturation`.
 *
 * @param {typeof AdaptiveDarknessShader} Base
 * @returns {typeof AdaptiveDarknessShader}
 */
export function withDesaturation(Base) {
  if (!Base) return Base;
  if (wrapped.has(Base)) return wrapped.get(Base);

  // Built once to check the substitution has something to bite on.
  let source;
  try {
    source = Base._createFragmentShader();
  } catch {
    source = null;
  }

  // Nothing to bite on: leave the class alone rather than ship a shader that fails to compile.
  if (typeof source !== "string" || !source.includes(FRAGMENT_END)) {
    console.warn(
      `${MODULE_ID} | ${Base.name} does not end on the expected fragment; leaving it unwrapped.`
    );
    wrapped.set(Base, Base);
    return Base;
  }

  const Wrapped = class extends Base {
    /** @override */
    static _createFragmentShader(options) {
      return super._createFragmentShader(options).replace(FRAGMENT_END, `${DESATURATE}${FRAGMENT_END}`);
    }

    static get defaultUniforms() {
      return { ...super.defaultUniforms, saturation: 0 };
    }
  };

  Object.defineProperty(Wrapped, "name", { value: `PF1Lighting${Base.name}` });
  wrapped.set(Base, Wrapped);
  wrapped.set(Wrapped, Wrapped);
  return Wrapped;
}

/**
 * How grey the observer's eyes are, as 0..1 (vision modes use -1..0), from the vision source
 * Foundry picks for canvas tinting (`visibility.mjs:196`). 0 for darkvision under §6.2.11.
 */
export function currentSaturation() {
  if (!isEnabled()) return 0;
  const source = canvas?.visibility?.visionModeData?.source;
  const saturation = source?.visionModeOverrides?.saturation ?? 0;
  return Math.clamp(-saturation, 0, 1);
}

/**
 * Should the darkness mesh be withheld entirely for the current observer? Blindsight only: the
 * bubble must match the ground around it, and no expression in the darkness shader reproduces the
 * vision source's paint, so the mesh is withheld ({@link HIDDEN}) and the ordinary pipeline draws.
 *
 * @remarks
 * Per source (§4.5.3), by intersection: any part of the disc within blindsight withholds the whole
 * mesh. With no source, answers whether the observer has blindsight at all.
 *
 * @param {PointDarknessSource} [darknessSource] - The source whose mesh is being decided
 * @returns {boolean}
 */
export function observerIgnoresDarkness(darknessSource) {
  // Not gated on `desaturateDarkness`: withholding is a correctness rule.
  const source = canvas?.visibility?.visionModeData?.source;
  if (!source) return false;

  const reach = blindsightReach?.(source) ?? 0;
  if (reach <= 0) return false;
  if (!darknessSource) return true;

  const dx = (darknessSource.x ?? 0) - source.x;
  const dy = (darknessSource.y ?? 0) - source.y;
  const radius = darknessSource.radius ?? darknessSource.data?.radius ?? 0;
  return Math.hypot(dx, dy) <= reach + radius;
}

/**
 * How far the observer's blindsight reaches, in pixels. Injected by `module.mjs`: `render/` does
 * not import `vision/`. Null is "no reach", so nothing is withheld.
 *
 * @type {((source: object) => number)|null}
 */
let blindsightReach = null;

/** Wire the vision layer's blindsight range in. Called once at `init`. */
export function setBlindsightReach(fn) {
  blindsightReach = fn;
}

/**
 * Last answer seen, so a refresh is only requested when it changes. Includes the observer's origin
 * (whole pixels): the verdict is position-dependent.
 */
let lastIgnores = null;

/** The change key: the observer-level verdict, plus where it is being asked from. */
function ignoreKey() {
  const ignores = observerIgnoresDarkness();
  if (!ignores) return "no";
  const source = canvas?.visibility?.visionModeData?.source;
  return `yes:${Math.round(source?.x ?? 0)},${Math.round(source?.y ?? 0)}`;
}

/**
 * Refresh lighting when the observer's answer changes: a selection triggers only a vision refresh,
 * and `_drawMesh` runs on a lighting one. Never requests vision, so it cannot feed back.
 */
export function registerHooks() {
  const check = () => {
    const key = ignoreKey();
    if (key === lastIgnores) return;
    lastIgnores = key;
    if (canvas?.ready) canvas.perception.update({ refreshLighting: true });
  };

  Hooks.on("initializeVisionSources", check);
  Hooks.on("initializeVisionMode", check);
  Hooks.on("canvasReady", () => {
    lastIgnores = null;
    check();
  });
}
