/**
 * Wiring the perception model into Foundry's visibility pipeline. DESIGN.md §4.8.
 *
 * Three sight modes consult light differently:
 *
 *   `lightPerception`   `canvas.effects.testInsideLight(point)` (core)
 *   `basicSight`        range only; PF1 puts darkvision here
 *   `seeInvisibility`   `lightSource.shape.contains()` (PF1, `pf1/module/canvas/detection-modes.mjs:28-33`)
 *
 * `testInsideLight` is overridden directly. The detection modes are also mixed into, to name the
 * observer (§4.3's umbra makes light observer-dependent) and to add rules of their own. Mixins
 * re-parent the live instance onto a subclass of its own constructor
 * (`limits/scripts/_index.mjs:29-34`), so PF1's and `limits`' changes stay in the chain.
 */

import { VISION_RANK } from "../constants.mjs";
import { isNativeSuppressionDisabled, withoutDarknessBlindness } from "../suppression.mjs";
import {
  darkvisionSees,
  isPerceptionEnabled,
  observer,
  perceives,
  withObserver,
} from "./perception.mjs";
import { sourceIsSightless } from "./sightless.mjs";

const PATCH_MARK = "pf1LightingPerceptionPatched";

/* -------------------------------------------- */
/*  testInsideLight                             */
/* -------------------------------------------- */

/**
 * Answer "is this point inside light?" from the model.
 *
 * A prototype patch: the group is built during `Canvas#draw`, so a class swap would race it. Only
 * calls without `condition` are intercepted. Core has two callers: light perception (no options),
 * and `PointDarknessSource#updateSuppression` (`point-darkness-source.mjs:90`), whose answer the
 * `suppressed` override already discards.
 */
export function patchEffectsGroup() {
  const cls = CONFIG.Canvas.groups?.effects?.groupClass;
  if (!cls || Object.hasOwn(cls.prototype, PATCH_MARK)) return;

  const original = cls.prototype.testInsideLight;

  Object.defineProperty(cls.prototype, PATCH_MARK, { value: true });
  cls.prototype.testInsideLight = function (point, options = {}) {
    // A number is the deprecated v13 elevation signature; core logs the warning.
    if (!isPerceptionEnabled() || typeof options === "number" || options.condition) {
      return original.call(this, point, options);
    }
    return perceives(point, observer());
  };
}

/* -------------------------------------------- */
/*  Detection modes                             */
/* -------------------------------------------- */

/** Name the observer for `testInsideLight` and everything downstream. Default for sight modes. */
const ObserverScopeMixin = (Base) =>
  class extends Base {
    static [PATCH_MARK] = true;

    /** @override */
    _testPoint(visionSource, mode, target, test) {
      if (!isPerceptionEnabled()) return super._testPoint(visionSource, mode, target, test);
      return withObserver(visionSource, () =>
        super._testPoint(visionSource, mode, target, test)
      );
    }
  };

/**
 * Darkvision (`basicSight`): supernatural darkness defeats it (§3.1).
 *
 * Sight-only on purpose: PF1 also registers blindsight as a separate `blindSight` mode at
 * `DETECTION_TYPES.OTHER` that always detects (`pf1/module/canvas/detection-modes.mjs:73-87`), so
 * a blindsighted creature still detects through it.
 */
const DarkvisionMixin = (Base) =>
  class extends Base {
    static [PATCH_MARK] = true;

    /** @override */
    _testPoint(visionSource, mode, target, test) {
      if (!isPerceptionEnabled()) return super._testPoint(visionSource, mode, target, test);
      return withObserver(visionSource, () => {
        if (!super._testPoint(visionSource, mode, target, test)) return false;
        return darkvisionSees(test.point, visionSource);
      });
    }
  };

/**
 * See invisibility (`seeInvisibility`). PF1's mode detects in range or anywhere lit
 * (`pf1/module/canvas/detection-modes.mjs:18-34`), reading light shapes directly. Beyond range the
 * only way it passed is the lit branch, so that case is re-decided from the model.
 */
const SeeInvisibilityMixin = (Base) =>
  class extends Base {
    static [PATCH_MARK] = true;

    /** @override */
    _testPoint(visionSource, mode, target, test) {
      if (!isPerceptionEnabled()) return super._testPoint(visionSource, mode, target, test);
      return withObserver(visionSource, () => {
        if (!super._testPoint(visionSource, mode, target, test)) return false;
        if (this._testRange(visionSource, mode, target, test)) return true;
        return perceives(test.point, visionSource);
      });
    }
  };

/**
 * Non-sight senses (blindsight, blindsense, lifesense): darkness must not block them.
 *
 * `los` is one polygon shared by every mode (`detection-mode.mjs:150-166`), so §4.5.2's
 * sight-blocking darkness edges truncate these too. `_testLOS` is replaced by a per-point collision
 * test at `PIERCING` rank through core's `_testCollision`: walls still block, darkness edges do not.
 * `_canDetect` runs core's check with darkness blindness masked (`detection-mode.mjs:106-109`).
 * Modes with `walls: false` never reach the shared polygon.
 */
const NonSightMixin = (Base) =>
  class extends Base {
    static [PATCH_MARK] = true;

    /** @override */
    _canDetect(visionSource, target, level) {
      if (!isPerceptionEnabled() || !this.walls) return super._canDetect(visionSource, target, level);
      return withoutDarknessBlindness(() => super._canDetect(visionSource, target, level));
    }

    /** @override */
    _testLOS(visionSource, mode, target, test) {
      if (!isPerceptionEnabled() || !this.walls) {
        return super._testLOS(visionSource, mode, target, test);
      }
      return !this.constructor._testCollision(visionSource, test, {
        type: "sight",
        useThreshold: true,
        priority: VISION_RANK.PIERCING,
      });
    }
  };

/**
 * A creature with no visual senses fails every sight mode (§4.5.4): core's blinded rule
 * (`detection-mode.mjs:105-107`) with a second trigger.
 *
 * Layered on each instance, not on `DetectionMode.prototype._canDetect`: the modes override it
 * without calling `super`. Composed over the per-mode mixin so modes from other modules are covered.
 * Not gated on `isPerceptionEnabled`, which governs the light model, not whether a creature has eyes.
 */
const SightlessMixin = (Base) =>
  class extends Base {
    static [PATCH_MARK] = true;

    /** @override */
    _canDetect(visionSource, target, level) {
      if (sourceIsSightless(visionSource)) return false;
      return super._canDetect(visionSource, target, level);
    }
  };

function mixinFor(mode) {
  const SIGHT = foundry.canvas.perception.DetectionMode.DETECTION_TYPES.SIGHT;
  if (mode.type !== SIGHT) return NonSightMixin;

  const specific =
    mode.id === "basicSight"
      ? DarkvisionMixin
      : mode.id === "seeInvisibility"
        ? SeeInvisibilityMixin
        : ObserverScopeMixin;

  return (Base) => SightlessMixin(specific(Base));
}

/**
 * Re-parent every detection mode onto a subclass carrying its mixin: light rules for sight modes,
 * {@link NonSightMixin} for the rest.
 *
 * Once, at `setup`:
 *   - After PF1, which replaces the mode instances during `init` (`pf1/pf1.mjs:251-258`).
 *   - Before `limits`, which mixes at every `canvasInit` and caches by class identity
 *     (`limits/scripts/utils.mjs`); re-parenting under it later would stack a copy per scene change.
 *
 * The chain settles at `Limits < this < PF1-or-core`.
 */
export function mixinDetectionModes() {
  for (const mode of Object.values(CONFIG.Canvas.detectionModes ?? {})) {
    if (mode.constructor[PATCH_MARK]) continue;
    Object.setPrototypeOf(mode, mixinFor(mode)(mode.constructor).prototype);
  }
}

/* -------------------------------------------- */
/*  Diagnostics                                 */
/* -------------------------------------------- */

/**
 * Which modes are patched, and is the layer live? Any of the three failing looks the same on screen
 * (everyone sees everything), so all are reported.
 */
export function status() {
  const chainOf = (cls) => {
    const names = [];
    let c = cls;
    while (c && c !== Function.prototype) {
      names.push(c.name || "(anonymous)");
      c = Object.getPrototypeOf(c);
    }
    return names.join(" < ");
  };

  const report = {
    enabled: isPerceptionEnabled(),
    nativeSuppressionDisabled: isNativeSuppressionDisabled(),
    testInsideLightPatched: Object.hasOwn(
      CONFIG.Canvas.groups?.effects?.groupClass?.prototype ?? {},
      PATCH_MARK
    ),
    modes: Object.values(CONFIG.Canvas.detectionModes ?? {}).map((m) => ({
      id: m.id,
      type: m.type,
      patched: m.constructor[PATCH_MARK] === true,
      chain: chainOf(m.constructor),
    })),
  };

  console.error("PF1 Lighting | perception status", report);
  return report;
}
