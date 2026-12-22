/**
 * Disabling Foundry's native darkness suppression. DESIGN.md §4.1.1.
 *
 * Foundry's darkness sources set `requiresEdges = true`, so `_createEdges()`
 * (point-effect-source.mjs:199-200) inserts edges into `canvas.edges` and every light sweep gets
 * clipped at the darkness boundary, before the model reads `canvas.effects.lightSources`.
 *
 * The contest needs the unsuppressed baseline (this area would have been Normal, so darkness drops
 * it to Dim). Foundry's suppression is binary and this module's graduated, so native suppression
 * goes, replaced in the renderer. With the renderer off, light shines straight through darkness.
 */

import { MODULE_ID, VISION_RANK } from "./constants.mjs";
import { t } from "./i18n.mjs";
import { flag } from "./settings-cache.mjs";

export const SETTING_DISABLE_NATIVE = "disableNativeSuppression";

/** Tracks the last applied value so `onChange` can ignore no-op saves. */
let lastValue = null;

/**
 * Is native darkness suppression currently disabled?
 *
 * @remarks
 * Through the settings cache: `isPerceptionEnabled` calls this on every detection-mode `_testPoint`.
 */
export function isNativeSuppressionDisabled() {
  return flag(SETTING_DISABLE_NATIVE);
}

export function registerSettings() {
  game.settings.register(MODULE_ID, SETTING_DISABLE_NATIVE, {
    // English, not a key: `config: false` (§10.11).
    name: "Disable native darkness suppression",
    hint:
      "Stops Foundry's darkness sources from clipping light sweeps, so the lighting model can see " +
      "what the light level would have been before darkness applied. Until this module's renderer " +
      "exists, darkness will appear not to work — light will shine through it. Development use.",
    scope: "world",
    // Console only (`game.pf1Lighting.settings`): a bisection aid.
    config: false,
    type: Boolean,
    // On: everything downstream requires it, and the renderer refuses to run without it (§4.1.1).
    default: true,
    onChange: (value) => {
      // A settings-form save fires onChange for every setting.
      if (value === lastValue) return;
      lastValue = value;
      reinitialiseSources();
      ui.notifications.info(t(value ? "Notify.SuppressionOn" : "Notify.SuppressionOff"));
    },
  });

  lastValue = isNativeSuppressionDisabled();
}

/**
 * Ignore one key of a source's `suppression` record.
 *
 * `BaseEffectSource#suppressed` is `Object.values(this.suppression).includes(true)`
 * (base-effect-source.mjs:184-185), and a suppressed source gets `radius: 0` in
 * `_getPolygonConfiguration`: annihilated, not clipped. The private methods writing those keys
 * cannot be overridden, but a key can be stopped from counting.
 *
 * @param {object} source
 * @param {string} ignoredKey
 * @returns {boolean}
 */
function suppressedIgnoring(source, ignoredKey) {
  for (const [key, value] of Object.entries(source.suppression)) {
    if (key === ignoredKey) continue;
    if (value === true) return true;
  }
  return false;
}

/**
 * Mix over whatever source classes are installed.
 *
 * Called at `canvasInit`, after `limits` has applied its own mixins, so these sit on top of them
 * rather than beside them.
 *
 * @remarks
 * Five independent native suppression paths:
 *
 * 1. Edges, geometric and partial. Darkness sources set `requiresEdges`, inserting edges that clip
 *    light sweeps at the darkness boundary.
 * 2. Origin containment, all-or-nothing. `PointLightSource#updateDarknessSuppression`
 *    (point-light-source.mjs:31-34) sets `suppression.darkness` when a light's origin is inside a
 *    darkness source, zeroing its radius. `PointDarknessSource` mirrors it with `suppression.light`.
 *    Wrong for PF1, where a torch inside a darkness spell still burns, one tier down.
 * 3. Light priority edges, geometric, corrupting the model rather than only the picture.
 *    `PointLightSource#requiresEdges` is `priority > 0` (`point-light-source.mjs:20-22`), and
 *    Foundry ranks darkness sources against priority-bearing lights to decide whose edges cut whose
 *    sweep (`groups/effects.mjs:186+`).
 * 4. Vision blinding, the canvas. `PointVisionSource` sets `blinded.darkness` when its origin is
 *    inside an active darkness source (`point-vision-source.mjs:198`), and its own sweep collapses
 *    to the token's footprint. See {@link patchVisionSource}.
 * 5. Vision blinding, detection. The same flag, read by `DetectionMode#_testLOS`
 *    (`detection-mode.mjs:157`), fails every sight-based detection independently of path 4.
 */
export function applyMixin() {
  patchDarknessSource();
  patchLightSource();
  patchVisionSource();
}

/**
 * Stop magical darkness from blinding a token outright.
 *
 * @remarks
 * Path 4. `PointVisionSource` blinds itself when its origin is inside an active darkness source:
 * `this.blinded.darkness = canvas.effects.testInsideDarkness(this.origin, {condition})`
 * (`point-vision-source.mjs:198`). Under this model a darkness sets a light level, and §4.5's
 * darkvision plus the §4.1 contest decide what a creature can see.
 *
 * Three consumers read the flag:
 *
 *   1. `isBlinded` swaps the vision mode to `blindness` (`point-vision-source.mjs:173-175`).
 *   2. `_getPolygonConfiguration` collapses the sweep radius to `data.externalRadius`
 *      (`point-vision-source.mjs:289-290`).
 *   3. `DetectionMode#_testLOS`, outside the class, fails every sight-based detection
 *      (`detection-mode.mjs:157`).
 *
 * So the lever is the record, not the consumers. `blinded` is a plain instance field, and a
 * subclass field initializer replaces the parent's, so Foundry gets a record whose `darkness` key
 * is an accessor answering from the model. `#updateBlindedState` still writes to it, and every
 * reader is covered without being known about.
 *
 * The written value is kept: `probe.vision()` reports it, telling an override from Foundry never
 * having blinded the token.
 */
function patchVisionSource() {
  const Base = CONFIG.Canvas.visionSourceClass;
  if (!Base || Base.pf1LightingSuppressionPatched) return;

  const Patched = class extends Base {
    static pf1LightingSuppressionPatched = true;

    /**
     * @override
     * Replaces `PointVisionSource#blinded` (`point-vision-source.mjs:183`). A subclass field
     * initializer runs after the parent's and wins.
     */
    blinded = createBlindedRecord(this);

    /**
     * @override
     * Light-independent sight needs a radius or it reveals nothing (DESIGN.md §4.5.1).
     *
     * Terrain is painted from `data.radius` (`groups/visibility.mjs:575-590`), zero for a creature
     * with no darkvision. A maximum, never an assignment: this can only extend.
     *
     * `_initialize`, because core normalizes radii here too (`point-vision-source.mjs:217-222`),
     * before anything derives a polygon.
     */
    _initialize(data) {
      super._initialize(data);
      if (visionModel?.perceptionActive?.() !== true) return;

      // Sightless (§4.5.4): blindsight is the only reach. Both radii: `lightRadius` paints
      // `vision.light.mask`, `radius` the sight FOV (`visibility.mjs:577-590`).
      //
      // `blindsightRadius`, never `darkSightRadius`, which folds in sight senses.
      //
      // Assigned, not maximized: with no surviving sense, zero, and `isBlinded` computes true itself.
      if (visionModel?.sightless?.(this) === true) {
        const blindsight = visionModel?.blindsightRadius?.(this) ?? 0;
        this.data.lightRadius = 0;
        this.data.radius = blindsight;
        this.data.priority = Math.max(
          this.data.priority ?? 0,
          blindsight > 0 ? VISION_RANK.PIERCING : VISION_RANK.NORMAL
        );
        return;
      }

      // Blinded: blindsight and nothing else. The record reports this creature unblinded so terrain
      // is painted; this keeps its reach to blindsight, not `max(base, darkvision, blindsight)`.
      if (this.blinded?.[RAW_BLIND]) {
        const blindsight = visionModel?.blindsightRadius?.(this) ?? 0;
        this.data.radius = blindsight;
        // The light half: core zeroes `lightRadius` only for the `blindness` mode
        // (`point-vision-source.mjs:154`), which `blind: false` keeps away.
        this.data.lightRadius = 0;
        // As below: blindsight perceives through magical darkness, so it sweeps at piercing rank.
        this.data.priority = Math.max(
          this.data.priority ?? 0,
          blindsight > 0 ? VISION_RANK.PIERCING : VISION_RANK.NORMAL
        );
        // No `darkSightBrightness`: a look adjustment for sight, which is gone.
        return;
      }

      const darkSight = visionModel?.darkSightRadius?.(this) ?? 0;

      // This observer's rank on the ladder (`UMBRA_RANK`), set for every observer. Ordinary sight
      // ignores umbra edges and stops at blocking ones; light-independent sight ignores both. Walls
      // are unaffected at any rank (`clockwise-sweep.mjs:101`).
      this.data.priority = Math.max(
        this.data.priority ?? 0,
        darkSight > 0 ? VISION_RANK.PIERCING : VISION_RANK.NORMAL
      );

      if (darkSight <= 0) return;
      this.data.radius = Math.max(this.data.radius ?? 0, darkSight);

      // Optional look adjustment, additive against any authored value and clamped.
      const offset = visionModel?.darkSightBrightness?.(this) ?? 0;
      if (offset !== 0) {
        this.data.brightness = Math.clamp((this.data.brightness ?? 0) + offset, -1, 1);
      }
    }
  };

  Object.defineProperty(Patched, "name", { value: "PF1LightingVisionSource" });
  CONFIG.Canvas.visionSourceClass = Patched;
}

/**
 * The vision layer's verdicts, injected rather than imported.
 *
 * @remarks
 * This is the low layer; the vision layer imports from here. Importing back would be a cycle, so
 * `module.mjs` wires them together.
 *
 * @type {{
 *   blinds?: (s: object) => boolean,
 *   darkSightRadius?: (s: object) => number,
 *   blindsightRadius?: (s: object) => number,
 *   darkSightBrightness?: (s: object) => number,
 *   sightless?: (s: object) => boolean,
 *   perceptionActive?: () => boolean,
 * }|null}
 */
let visionModel = null;

/** Wire the vision layer's verdicts in. Called once at `init`. */
export function setVisionModel(model) {
  visionModel = model;
}

/**
 * The raw, un-overridden `blinded.darkness` value, for diagnostics.
 *
 * Non-enumerable, so it stays out of `Object.values(this.blinded)`, which `isBlinded` reads.
 */
export const RAW_BLINDED = Symbol("pf1LightingRawBlinded");

/** The raw, un-overridden `blinded.blind` value: the status effect as Foundry set it. */
export const RAW_BLIND = Symbol("pf1LightingRawBlind");

/**
 * Set while a non-sight sense runs core's `_canDetect`, which fails every mode with walls whose
 * source is blinded by darkness (`detection-mode.mjs:106-109`). Blindsight and tremorsense are not
 * sight; a darkness is nothing to them. See `vision/detection.mjs` `NonSightMixin`.
 */
let darknessBlindnessMasked = false;

/**
 * Run `fn` with every vision source reporting itself not blinded by darkness. Synchronous, and
 * restored in `finally`.
 *
 * @template T
 * @param {() => T} fn
 * @returns {T}
 */
export function withoutDarknessBlindness(fn) {
  const previous = darknessBlindnessMasked;
  darknessBlindnessMasked = true;
  try {
    return fn();
  } finally {
    darknessBlindnessMasked = previous;
  }
}

/**
 * A `blinded` record whose `darkness` key is decided by the model rather than by Foundry.
 *
 * @remarks
 * Not simply `false`: a creature that cannot see where it stands should be blind. Only the trigger
 * is replaced; Foundry's blinding does the rest. With no vision model wired in it reports `false`.
 *
 * @param {object} source - The vision source this record belongs to
 * @returns {Record<string, boolean>}
 */
function createBlindedRecord(source) {
  let raw = false;
  let rawBlind = false;
  const record = {};

  Object.defineProperty(record, "darkness", {
    enumerable: true,
    configurable: true,
    get: () => {
      if (darknessBlindnessMasked) return false;
      if (!isNativeSuppressionDisabled()) return raw;
      return visionModel?.blinds?.(source) === true;
    },
    set: (value) => {
      raw = value === true;
    },
  });

  /**
   * The blinded condition, which blindsight should survive.
   *
   * Written by `Token#updateVisionSource` from the status effect (`placeables/token.mjs:889-890`,
   * `:911`). PF1's `blindSight` mode is type `OTHER` and already detects; only terrain, painted from
   * `data.radius`, was lost. So this reports `false` for a creature with blindsight, and
   * `_initialize` clamps the radius to the blindsight range. Sight modes stay blocked, core gating
   * them on the status effect itself.
   */
  Object.defineProperty(record, "blind", {
    enumerable: true,
    configurable: true,
    get: () => {
      if (!rawBlind) return false;
      return !((visionModel?.blindsightRadius?.(source) ?? 0) > 0);
    },
    set: (value) => {
      rawBlind = value === true;
    },
  });

  Object.defineProperty(record, RAW_BLINDED, {
    enumerable: false,
    get: () => raw,
  });

  Object.defineProperty(record, RAW_BLIND, {
    enumerable: false,
    get: () => rawBlind,
  });

  return record;
}

function patchDarknessSource() {
  const Base = CONFIG.Canvas.darknessSourceClass;
  if (Base?.pf1LightingSuppressionPatched) return;

  const Patched = class extends Base {
    static pf1LightingSuppressionPatched = true;

    /**
     * @override
     * Path 1, in full. A darkness source contributes no edges of its own.
     *
     * @remarks
     * Edges built here can only trace `this.shape`, where a darkness is rather than where it is in
     * effect. Sight edges come from `field()` cells in `vision/umbra-edges.mjs`. The source still
     * renders its own mesh.
     */
    get requiresEdges() {
      if (isNativeSuppressionDisabled()) return false;
      return super.requiresEdges;
    }

    /**
     * @override
     * Path 2, mirrored: stop overlapping light annihilating this darkness. The §4.1 contest decides
     * that, not origin containment.
     */
    get suppressed() {
      if (isNativeSuppressionDisabled()) return suppressedIgnoring(this, "light");
      return super.suppressed;
    }
  };

  Object.defineProperty(Patched, "name", { value: "PF1LightingDarknessSource" });
  CONFIG.Canvas.darknessSourceClass = Patched;
}

function patchLightSource() {
  const Base = CONFIG.Canvas.lightSourceClass;
  if (Base?.pf1LightingSuppressionPatched) return;

  const Patched = class extends Base {
    static pf1LightingSuppressionPatched = true;

    /**
     * @override
     * Path 2. A light whose origin sits inside a darkness source keeps its radius; the contest
     * reduces its tier rather than deleting it.
     */
    get suppressed() {
      if (isNativeSuppressionDisabled()) return suppressedIgnoring(this, "darkness");
      return super.suppressed;
    }

    /**
     * @override
     * Path 3. `PointLightSource#requiresEdges` is `this.priority > 0` (`point-light-source.mjs:20-22`),
     * and `initializePriorityLightSources` ranks darkness sources and priority-bearing lights,
     * darkness winning ties (`groups/effects.mjs:186+`). That truncates the polygons the model
     * measures; §4.1's level contest replaces it, so the edges go.
     */
    get requiresEdges() {
      if (isNativeSuppressionDisabled()) return false;
      return super.requiresEdges;
    }
  };

  Object.defineProperty(Patched, "name", { value: "PF1LightingLightSource" });
  CONFIG.Canvas.lightSourceClass = Patched;
}

/**
 * Rebuild every light and darkness source so an `requiresEdges` change takes effect.
 *
 * @remarks
 * Snapshotted to an array first: PF1 documents that iterating
 * `canvas.effects.lightSources` directly while re-initializing can loop forever
 * (`pf1/module/canvas/low-light-vision.mjs:130-133`).
 */
export function reinitialiseSources() {
  if (!canvas?.ready) return;

  const sources = [...canvas.effects.darknessSources, ...canvas.effects.lightSources];
  for (const source of sources) source.object?.initializeLightSource?.();

  canvas.perception.update({
    initializeLighting: true,
    initializeVision: true,
    refreshLighting: true,
    refreshVision: true,
  });
}
