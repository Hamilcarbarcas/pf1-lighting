/**
 * Observer resolution: whose point of view the field is computed for. DESIGN.md §5, §8.2 step 5.
 *
 * Zero active vision sources already means god's eye to `CanvasVisibility` (`visibility.mjs:497`,
 * `:738`), so the §5.1 table is one override of `Token#_isVisionSource()`, evaluated client-side.
 * PF1's version (`pf1/module/canvas/token.mjs:43-64`) already covers:
 *
 * | User | Selection | Wanted | PF1 |
 * | --- | --- | --- | --- |
 * | GM | none | god's eye | yes: `if (isGM) return false` |
 * | GM | token | that token | yes: `if (this.controlled) return true` |
 * | Player | none | union of owned/observed | yes: `guaranteedVision` |
 * | Player | token | that token only | no: vision sharing defeats it |
 *
 * This adds the GM observer toggle and fixes the last row.
 */

import { MODULE_ID, setSettingVisibility } from "../constants.mjs";
import { t } from "../i18n.mjs";
import { read } from "../settings-cache.mjs";
import { resync as resyncLowLight } from "./llv.mjs";
import * as motion from "./motion.mjs";

export const SETTING_GM_OBSERVER = "gmObserverMode";
export const SETTING_GM_MULTI_SELECT = "gmMultiSelectVision";

/** What a GM sees with two or more sighted tokens selected. §9.14. */
export const MULTI_SELECT = Object.freeze({ GODS_EYE: "godsEye", FIRST: "first", ALL: "all" });

const PATCH_MARK = "pf1LightingObserverPatched";

/** The token whose `_onAnimationUpdate` is running. */
let animating = null;

/** The token whose step is updating its sources. */
let stepping = null;

const multiSelectMode = () => read(SETTING_GM_MULTI_SELECT, MULTI_SELECT.GODS_EYE);

/** The sighted tokens this client controls: the first, and whether there is a second. */
function sightedSelection(layer) {
  let first = null;
  for (const token of layer.controlledObjects.values()) {
    if (!token.hasSight) continue;
    if (first) return { first, several: true };
    first = token;
  }
  return { first, several: false };
}

/** Does the multi-select rule take this controlled token out of a GM's view? §9.14. */
function excludedFromSelection(token) {
  const mode = multiSelectMode();
  if (mode === MULTI_SELECT.ALL) return false;
  const { first, several } = sightedSelection(token.layer);
  if (!several) return false;
  return (mode === MULTI_SELECT.GODS_EYE) || (token !== first);
}

/** Is this GM in god's eye only because several tokens are selected? */
export function multiSelectGodsEye() {
  if (!game.user?.isGM || (multiSelectMode() !== MULTI_SELECT.GODS_EYE)) return false;
  const layer = canvas?.tokens;
  return !!layer?.controlledObjects && sightedSelection(layer).several;
}

/**
 * Does a GM's selected token become the observer? Client-scoped, so two GMs can differ without
 * writing to the scene. Defaults on, as PF1 behaves.
 */
export function isGmObserverMode() {
  try {
    return game.settings.get(MODULE_ID, SETTING_GM_OBSERVER) === true;
  } catch {
    return true;
  }
}

/** Flip the toggle and re-resolve vision. No document writes; see {@link refreshVision}. */
export async function toggleGmObserverMode() {
  const next = !isGmObserverMode();
  await game.settings.set(MODULE_ID, SETTING_GM_OBSERVER, next);
  return next;
}

/**
 * Re-run vision resolution. `initializeVision` alone does not re-decide membership
 * (`groups/visibility.mjs:173-177`); that lives in `Token#initializeVisionSource()`. Rebuild only
 * tokens whose state contradicts `_isVisionSource()`, core's own idiom (`placeables/token.mjs:4160`).
 * Client-side only: no scene round-trip.
 */
export function refreshVision() {
  if (!canvas?.ready) return;
  for (const token of canvas.tokens.placeables) {
    if (!token.vision === token._isVisionSource()) token.initializeVisionSource();
  }
  // Observer mode decides whether a GM's selection has eyes, so low-light radii move with it (§4.4e).
  resyncLowLight();
  canvas.perception.update({ initializeVision: true, refreshVision: true });
}

export function registerSettings() {
  game.settings.register(MODULE_ID, SETTING_GM_OBSERVER, {
    name: "PF1LIGHTING.Setting.gmObserverMode.Name",
    hint: "PF1LIGHTING.Setting.gmObserverMode.Hint",
    // Client-scoped but GM-only: registered visible, hidden from players at `ready`, when
    // `game.user` exists.
    scope: "client",
    config: true,
    type: Boolean,
    default: true,
    onChange: () => refreshVision(),
  });

  game.settings.register(MODULE_ID, SETTING_GM_MULTI_SELECT, {
    name: "PF1LIGHTING.Setting.gmMultiSelectVision.Name",
    hint: "PF1LIGHTING.Setting.gmMultiSelectVision.Hint",
    scope: "client",
    config: true,
    type: String,
    choices: {
      [MULTI_SELECT.GODS_EYE]: "PF1LIGHTING.Setting.gmMultiSelectVision.GodsEye",
      [MULTI_SELECT.FIRST]: "PF1LIGHTING.Setting.gmMultiSelectVision.First",
      [MULTI_SELECT.ALL]: "PF1LIGHTING.Setting.gmMultiSelectVision.All",
    },
    default: MULTI_SELECT.GODS_EYE,
    onChange: () => refreshVision(),
  });
}

/** Hide the rows from players, at `ready`: `game.user` is assigned in `Game#setupGame`. */
export function registerHooks() {
  Hooks.once("ready", () => {
    setSettingVisibility(SETTING_GM_OBSERVER, game.user?.isGM === true);
    setSettingVisibility(SETTING_GM_MULTI_SELECT, game.user?.isGM === true);
  });
}

export function registerKeybindings() {
  game.keybindings.register(MODULE_ID, "toggleGmObserverMode", {
    name: "PF1LIGHTING.Keybind.toggleGmObserverMode.Name",
    hint: "PF1LIGHTING.Keybind.toggleGmObserverMode.Hint",
    editable: [{ key: "KeyO", modifiers: ["Alt"] }],
    restricted: true,
    onDown: () => {
      toggleGmObserverMode().then((active) => {
        ui.controls?.render();
        ui.notifications.info(t(active ? "Notify.ObserverOn" : "Notify.ObserverOff"));
      });
      return true;
    },
  });
}

/**
 * Add the toggle to the token controls. `controls` is a Record keyed by name, not an array
 * (`applications/ui/scene-controls.mjs:326-336`).
 */
export function registerSceneControls() {
  Hooks.on("getSceneControlButtons", (controls) => {
    if (!game.user.isGM) return;
    const tokens = controls.tokens;
    if (!tokens?.tools) return;

    tokens.tools.pf1LightingObserver = {
      name: "pf1LightingObserver",
      order: 90,
      // A key: `scene-controls-tools.hbs:5` localizes it.
      title: "PF1LIGHTING.Control.ObserverView",
      icon: "fa-solid fa-eye",
      toggle: true,
      active: isGmObserverMode(),
      onChange: (_event, active) => {
        // The setting's onChange calls refreshVision.
        game.settings.set(MODULE_ID, SETTING_GM_OBSERVER, active);
      },
    };
  });
}

/* -------------------------------------------- */
/*  The override                                */
/* -------------------------------------------- */

/** §9.14: door icons test a few per frame while something moves, as idle tokens do. */
function applyDoorMixin() {
  const Base = CONFIG.Canvas.doorControlClass;
  CONFIG.Canvas.doorControlClass = class extends Base {
    /** @override */
    get isVisible() {
      return motion.queueDoor(this) ? this.visible : super.isVisible;
    }
  };
}

/**
 * Mix over the installed `Token` class (PF1's), keeping its `guaranteedVision`. Once, at `setup`.
 */
export function applyMixin() {
  applyDoorMixin();
  const Base = CONFIG.Token.objectClass;
  if (!Base || Base[PATCH_MARK]) return;

  CONFIG.Token.objectClass = class extends Base {
    static [PATCH_MARK] = true;

    /**
     * @override
     * Two narrowing corrections to PF1's version:
     *
     * 1. GM toggle: with observer mode off (or the multi-select rule), a GM's controlled tokens are
     *    not sources, so the count stays zero and god's eye follows.
     * 2. Vision sharing returns `true` before PF1's "no other controlled sighted token" check
     *    (`pf1/module/canvas/token.mjs:57` vs `:63`); the same check is applied to that branch.
     */
    _isVisionSource() {
      if (game.user.isGM && this.controlled && (!isGmObserverMode() || excludedFromSelection(this))) return false;

      if (!super._isVisionSource()) return false;

      if (!this.controlled && this.actor?.sharesVision === true) {
        return !this.layer.controlled.some((t) => !t.document.hidden && t.hasSight);
      }
      return true;
    }

    /** @override §9.14: idle tokens test a few per frame while something moves. */
    _refreshVisibility() {
      if (motion.queueVisibility(this)) return;
      return super._refreshVisibility();
    }

    /** @override §9.14: marks source updates that come from an animation frame. */
    _onAnimationUpdate(changed, context) {
      const outer = animating;
      animating = this;
      try {
        return super._onAnimationUpdate(changed, context);
      } finally {
        animating = outer;
      }
    }

    /** @override §9.14: an animation frame's update waits for the next perception step. */
    initializeSources(options) {
      if ((animating === this) && motion.defer(this)) return;
      const outer = stepping;
      stepping = ((animating === this) || motion.isFlushing()) ? this : null;
      try {
        return super.initializeSources(options);
      } finally {
        stepping = outer;
      }
    }

    /** @override §9.14: a step's light goes out with its held visuals. */
    initializeLightSource(options) {
      const waits = (stepping === this) && !options?.deleted && this.light && this._isLightSource();
      if (waits && motion.oweLight(this)) return;
      return super.initializeLightSource(options);
    }
  };
}

/* -------------------------------------------- */
/*  Diagnostics                                 */
/* -------------------------------------------- */

/**
 * Who is the field being computed for, and why? Reports the active source count (zero is god's
 * eye) and each sighted token's verdict.
 */
export function status() {
  const report = {
    isGM: game.user.isGM,
    gmObserverMode: isGmObserverMode(),
    controlled: canvas.tokens.controlled.map((t) => t.name),
    activeVisionSources: canvas.effects.visionSources.filter((s) => s.active).length,
    // Zero means god's eye.
    resolvedMode:
      canvas.effects.visionSources.filter((s) => s.active).length === 0
        ? "god's eye"
        : "observer",
    tokens: canvas.tokens.placeables
      .filter((t) => t.hasSight)
      .map((t) => ({
        name: t.name,
        controlled: t.controlled,
        hidden: t.document.hidden,
        sharesVision: t.actor?.sharesVision === true,
        isVisionSource: t._isVisionSource(),
      })),
  };
  console.error("PF1 Lighting | observer resolution", report);
  return report;
}
