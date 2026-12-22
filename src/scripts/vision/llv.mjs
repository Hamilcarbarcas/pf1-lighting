/**
 * Low-light vision, corrected. DESIGN.md §4.4.
 *
 * - §4.4a: PF1 multiplies light radii by the observer's low-light multiplier in `LLVMixin.getRadius()`
 *   (`pf1/module/canvas/low-light-vision.mjs:66-114`, applied via `_getLightSourceData()`,
 *   `pf1/pf1.mjs:182-183`). Darkness sources take the same path; low-light vision must not enlarge
 *   them.
 * - §4.4b: it can only enlarge. A multiplier below 1 is clamped.
 * - §4.4c: ambient dim light reads as normal for low-light vision ({@link isActive},
 *   `model/registry.lowLightAmbient`).
 * - §4.4d/e: radii kept current with the selection, and no multiplier without an observer.
 */

import { MODULE_ID } from "../constants.mjs";
import { flag } from "../settings-cache.mjs";
import { isGmObserverMode, multiSelectGodsEye } from "./observer.mjs";
import { isSightless } from "./sightless.mjs";

export const SETTING_LLV_GUARD = "guardNegativeLowLight";
export const SETTING_LLV_AMBIENT = "lowLightAmbient";

/** Tracks the last applied value so `onChange` can ignore no-op saves. */
let lastValue = null;

function isGuardEnabled() {
  try {
    return game.settings.get(MODULE_ID, SETTING_LLV_GUARD) === true;
  } catch {
    return true;
  }
}

export function registerSettings() {
  game.settings.register(MODULE_ID, SETTING_LLV_GUARD, {
    name: "Low-light vision does not enlarge darkness",
    hint:
      "Stops PF1's low-light vision multiplier from doubling the radius of darkness sources. " +
      "Low-light vision extends how far a creature can use a light; it has no effect on how far a " +
      "darkness spell reaches. Fixes a PF1 bug, so it is on by default and independent of this " +
      "module's other features.",
    scope: "world",
    // Hidden; console: `game.pf1Lighting.settings`.
    config: false,
    type: Boolean,
    default: true,
    onChange: (value) => {
      if (value === lastValue) return;
      lastValue = value;
      if (canvas?.ready) {
        for (const light of [...canvas.effects.lightSources, ...canvas.effects.darknessSources]) {
          light.object?.initializeLightSource?.();
        }
        canvas.perception.update({ initializeLighting: true, refreshLighting: true });
      }
    },
  });

  game.settings.register(MODULE_ID, SETTING_LLV_AMBIENT, {
    name: "Low-light vision sees ambient dim light as normal",
    hint:
      "A creature with low-light vision reads ambient dim light — a moonlit night, dusk — as " +
      "normal light. Ambient only: a torch's dim ring is left alone, PF1 having already doubled " +
      "its radius for the same creature.",
    scope: "world",
    // Hidden (§10.6); console: `game.pf1Lighting.settings`.
    config: false,
    type: Boolean,
    default: true,
    onChange: () => {
      invalidate();
      // Keep `painted` in step, or the next `controlToken` sees no change.
      painted = isActive();
      refresh();
    },
  });

  lastValue = isGuardEnabled();
}

/* -------------------------------------------- */
/*  §4.4c: is low-light vision in play here?    */
/* -------------------------------------------- */

/**
 * The minimal `this` PF1's `getRadius` needs: it reads only `document.getFlag("pf1",
 * "disableLowLight")` and `object?.document` (`low-light-vision.mjs:66-114`). No `negative`, so the
 * guard below passes it to `super`.
 */
const PROBE_STUB = Object.freeze({ document: { getFlag: () => false } });

/** @type {boolean|null} One frame's answer; `null` means not yet asked. */
let activeMemo = null;
let memoScheduled = false;

/**
 * Ask PF1 whether its low-light multiplier is in play for this client, by calling its own
 * `getRadius` on a stub. Its observer selection is four interlocking rules
 * (`low-light-vision.mjs:72-107`); a copy here could disagree invisibly. The model's radii are
 * already PF1's per-client answers (§4.4a). Throwing counts as "no".
 *
 * @returns {boolean}
 */
function probe() {
  const getRadius = CONFIG.AmbientLight?.objectClass?.prototype?.getRadius;
  if (typeof getRadius !== "function") return false;
  try {
    // Unit radii in, so the result is the multiplier. Either one above 1 counts.
    const { dim, bright } = getRadius.call(PROBE_STUB, 1, 1) ?? {};
    return Math.max(Number(dim) || 0, Number(bright) || 0) > 1;
  } catch {
    return false;
  }
}

/**
 * Is low-light vision in play for this client? DESIGN.md §4.4c. Memoized for one animation frame;
 * `probe` walks every token, so `evaluate()` asks only after cheaper tests pass.
 */
export function isActive() {
  if (!flag(SETTING_LLV_AMBIENT, true)) return false;
  if (activeMemo === null) {
    activeMemo = probe();
    if (!memoScheduled) {
      memoScheduled = true;
      requestAnimationFrame(() => {
        memoScheduled = false;
        activeMemo = null;
      });
    }
  }
  return activeMemo;
}

/** Drop the memo now. For hooks, settings changes and console pokes. */
export function invalidate() {
  activeMemo = null;
}

/** Repaint, so a change of answer shows up without waiting for something else to move. */
function refresh() {
  if (!canvas?.ready) return;
  canvas.perception.update({ initializeLighting: true, refreshLighting: true, refreshVision: true });
}

/**
 * Is anyone looking? DESIGN.md §4.4e. No observer, no eye: no multiplier with token vision off or a
 * GM in god's eye. Reads `isGmObserverMode` directly: the toggle's `onChange` runs before the
 * settings cache is invalidated (`client-settings.mjs:320-321`).
 */
function hasObserver() {
  if (canvas?.scene?.tokenVision === false) return false;
  if (game.user?.isGM && !isGmObserverMode()) return false;
  // §9.14: several selected tokens read as god's eye.
  if (multiSelectGodsEye()) return false;
  return true;
}

/**
 * Re-size every light for a change {@link hasObserver} turns on. Neither goes through
 * `controlToken`, and core re-initializes sources from cached data (`canvas/groups/effects.mjs:172-175`).
 */
export function resync() {
  if (!canvas?.ready) return;
  invalidate();
  appliedKey = multiplierKey();
  painted = isActive();
  pf1.canvas.lowLightVision.reinitLightSources();
  refresh();
}

/** The answer as of the last repaint, so {@link registerHooks} can tell a change from a no-op. */
let painted = null;

/* -------------------------------------------- */
/*  Light radii current before fog commits      */
/* -------------------------------------------- */

/** Set by `controlToken`; consumed by the next visibility refresh. */
let selectionChanged = false;

/** The multiplier the scene's lights were last initialized under, as `"dim|bright"`. */
let appliedKey = null;

/** PF1's current multiplier for this client, as a comparable key. Null if it cannot be asked. */
function multiplierKey() {
  const getRadius = CONFIG.AmbientLight?.objectClass?.prototype?.getRadius;
  if (typeof getRadius !== "function") return null;
  try {
    const { dim, bright } = getRadius.call(PROBE_STUB, 1, 1) ?? {};
    return `${dim}|${bright}`;
  } catch {
    return null;
  }
}

/**
 * Skip PF1's re-init of every light when the multiplier did not move. §9.14.
 *
 * Also removes PF1 v12's anonymous `controlToken` listener requesting `initializeLighting`
 * (`canvas/low-light-vision.mjs:151-158`), found by its body. The gated re-init and
 * {@link patchVisibility} already re-size lights when the multiplier moves.
 */
export function gatePf1Reinit() {
  const lowLight = globalThis.pf1?.canvas?.lowLightVision;
  if (!lowLight?.reinitLightSources) return;
  for (const entry of [...(Hooks.events.controlToken ?? [])]) {
    const body = String(entry.fn);
    if ((body.length < 300) && body.includes("canvas.perception.update") && body.includes("initializeLighting")) {
      Hooks.off("controlToken", entry.id);
      pf1ControlListenerRemoved = true;
    }
  }
  lowLight.debouncedLightSourceReInit = foundry.utils.debounce(() => {
    if (!canvas?.ready) return;
    const key = multiplierKey();
    if ((key !== null) && (key === appliedKey)) return;
    appliedKey = key;
    lowLight.reinitLightSources();
  }, 100);
}

/** Whether PF1's per-selection `initializeLighting` listener was found and removed. */
let pf1ControlListenerRemoved = false;

let visibilityPatched = false;

/**
 * Bring low-light radii up to date before a visibility refresh. DESIGN.md §4.4d. PF1 re-sizes on a
 * debounce while vision sources change at once, so fog could commit a shared party's doubled
 * lights. Only after a selection change, and only when the multiplier moved.
 */
export function patchVisibility() {
  if (visibilityPatched) return;
  const proto = foundry.canvas.groups?.CanvasVisibility?.prototype;
  if (!proto?.refreshVisibility) return;
  visibilityPatched = true;

  const original = proto.refreshVisibility;
  proto.refreshVisibility = function pf1LightingLowLightRefreshVisibility(...args) {
    if (selectionChanged) {
      selectionChanged = false;
      try {
        const key = multiplierKey();
        if (key !== null && key !== appliedKey) {
          appliedKey = key;
          pf1.canvas.lowLightVision.reinitLightSources();
        }
      } catch (error) {
        console.error(`${MODULE_ID} | low-light radius sync failed`, error);
      }
    }
    return original.apply(this, args);
  };
}

export function registerHooks() {
  Hooks.on("controlToken", () => {
    selectionChanged = true;
    // The §4.4c memo may predate the change.
    invalidate();
  });
  Hooks.on("canvasReady", () => {
    selectionChanged = false;
    appliedKey = multiplierKey();
  });

  // Selection can change the §4.4c answer with nothing else moving, including on a scene with no
  // lights for PF1's re-init to touch. Debounced, and repaints only when the answer moved.
  const settle = foundry.utils.debounce(() => {
    invalidate();
    const next = isActive();
    if (next === painted) return;
    painted = next;
    refresh();
  }, 50);

  Hooks.on("controlToken", settle);
  Hooks.on("canvasReady", () => {
    invalidate();
    painted = isActive();
  });

  // After core's own `_onUpdate` has rebuilt the vision sources (`documents/scene.mjs:599-603`).
  Hooks.on("updateScene", (scene, changed) => {
    if (scene === canvas?.scene && "tokenVision" in changed) resync();
  });
}

/** Why the ambient is or is not being lifted. For the console. */
export function status() {
  const report = {
    enabled: flag(SETTING_LLV_AMBIENT, true),
    // Uncached.
    active: probe(),
    // §4.4e: false means no observer, so the multiplier is 1.
    hasObserver: hasObserver(),
    // The globals `getRadius` decides on.
    systemVision: globalThis.pf1?.settings?.vision ?? null,
    // See `gatePf1Reinit`.
    pf1ControlListenerRemoved,
    requiresSelection: (() => {
      try {
        return game.user.isGM || game.settings.get("pf1", "lowLightVisionMode") === true;
      } catch {
        return null;
      }
    })(),
    controlled: canvas?.tokens?.controlled?.map((t) => t.name) ?? [],
    lowLightControlled:
      canvas?.tokens?.controlled?.filter((t) => t.actorVision?.lowLight === true).map((t) => t.name) ??
      [],
  };
  console.error("PF1 Lighting | low-light ambient", report);
  return report;
}

/** Is this placeable's light configured as darkness? */
function isNegative(placeable) {
  const doc = placeable?.document;
  // AmbientLight uses `config`, TokenDocument `light`; tokens can carry darkness too.
  return (doc?.config?.negative ?? doc?.light?.negative) === true;
}

/**
 * Guard `getRadius`, mixed above PF1's `LLVMixin` so it can decline to call PF1's. Once, at
 * `setup`, after PF1 installs its mixin.
 */
export function applyMixin() {
  const Base = CONFIG.AmbientLight.objectClass;
  if (!Base || Base.pf1LightingNegativeGuard) return;

  const guard = (Class) =>
    class extends Class {
      static pf1LightingNegativeGuard = true;

      /**
       * @override
       * Low-light vision is sight, so a Sightless creature lacks it (§4.5.4). `getRadius` selects
       * observers by `actorVision.lowLight` (`low-light-vision.mjs:93`). Token class only; on
       * `AmbientLight`, `super.actorVision` is undefined.
       */
      get actorVision() {
        const vision = super.actorVision;
        if (!vision || !isSightless(this.actor)) return vision;
        return { ...vision, lowLight: false };
      }

      /** @override */
      getRadius(dim, bright) {
        if (isGuardEnabled() && isNegative(this)) return { dim, bright };
        // §4.4e. Also answers the §4.4c probe.
        if (!hasObserver()) return { dim, bright };

        const result = super.getRadius(dim, bright);

        // §4.4b: only enlarge. PF1 takes a `Math.min` across controlled tokens
        // (`low-light-vision.mjs:96-101`), so one actor's 0 would black out the scene for a party.
        // PF1's default is 2 (`template.json:689`). Not gated on `guardNegativeLowLight`.
        return {
          dim: Math.max(result?.dim ?? 0, dim),
          bright: Math.max(result?.bright ?? 0, bright),
        };
      }
    };

  CONFIG.AmbientLight.objectClass = guard(Base);

  // Tokens can carry darkness too.
  const TokenBase = CONFIG.Token.objectClass;
  if (TokenBase && !TokenBase.pf1LightingNegativeGuard) {
    CONFIG.Token.objectClass = guard(TokenBase);
  }
}
