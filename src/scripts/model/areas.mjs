/**
 * *Restrict Global Illumination*: a region that moves the light-level floor. DESIGN.md §10.7.
 *
 * A region carrying a tier and a mode, which sets, lowers or raises the ambient inside it. It
 * changes global illumination and nothing else. Not core's `AdjustDarknessLevel`: this module's
 * darkness meshes draw over it (`adjust-darkness-level.mjs:66-88`), and the model owns the value
 * (§4.1.1).
 *
 * In the model it makes `A`, the ambient tier, position-dependent (read through
 * {@link ambientTierAt}) and changes nothing else:
 *
 * - Lights inside still light, and add their bands.
 * - A *darkness* inside still suppresses, from the lower base.
 * - It casts no umbra and is not a suppressor.
 * - Nothing about it is observer-relative.
 *
 * It draws nothing itself: `field.compute` emits an ordinary `kind: "ambient"` cell, painted into
 * the darkness-level texture, and §7.0's threshold discards global light wherever that reads darker
 * than {@link globalLightCutoff}. So it needs Model global illumination on to show; {@link status}
 * reports that. A scene with no areas takes exactly the path it took before: {@link areas} is empty.
 */

import { MODULE_ID } from "../constants.mjs";
import { t } from "../i18n.mjs";
import { CLIPPER_SCALE, containsPoint } from "../geometry.mjs";
import { TIER, TIER_NAME, tierLabel } from "./tiers.mjs";

/**
 * The behavior type key. The bare half must also be declared in `module.json` under
 * `documentTypes.RegionBehavior`, or the type is never offered (and a change needs a full reload).
 */
export const BEHAVIOR_TYPE = `${MODULE_ID}.globalIllumination`;

/**
 * How an area's tier combines with the scene's. `AT_MOST` is the default: an unlit room is unlit
 * relative to the sky. `SET` covers a magically lit vault on a dark map; `AT_LEAST` is its other
 * half.
 */
export const MODE = Object.freeze({
  SET: "set",
  AT_MOST: "atMost",
  AT_LEAST: "atLeast",
});

/** English mode names, for the console, as {@link TIER_NAME}; the sheet shows {@link MODE_LABEL}. */
const MODE_NAME = Object.freeze({
  [MODE.SET]: "Set to",
  [MODE.AT_MOST]: "At most",
  [MODE.AT_LEAST]: "At least",
});

/**
 * The two choice tables, as functions: `defineSchema` runs before translations load, and
 * `RegionBehaviorConfig` does not localize choices. Fields call a `choices` function at validate
 * and render (`fields.mjs`).
 */
const MODE_LABEL = () => ({
  [MODE.SET]: t("Behavior.GlobalIllumination.Mode.set"),
  [MODE.AT_MOST]: t("Behavior.GlobalIllumination.Mode.atMost"),
  [MODE.AT_LEAST]: t("Behavior.GlobalIllumination.Mode.atLeast"),
});

/** Tier choices for a select, ascending. */
const TIER_CHOICES = () =>
  Object.fromEntries(Object.values(TIER).map((tier) => [tier, tierLabel(tier)]));

/* -------------------------------------------- */
/*  The behavior                                */
/* -------------------------------------------- */

/**
 * Build the `RegionBehaviorType` subclass. In a function because `foundry.data.regionBehaviors`
 * does not exist when this file is imported. No `static events`: a passive value read by position,
 * invalidated by {@link registerHooks}.
 */
function defineBehavior() {
  const { BooleanField, StringField, NumberField } = foundry.data.fields;
  const Base = foundry.data.regionBehaviors.RegionBehaviorType;

  return class GlobalIlluminationBehaviorType extends Base {
    static defineSchema() {
      return {
        mode: new StringField({
          required: true,
          blank: false,
          initial: MODE.AT_MOST,
          choices: MODE_LABEL,
          label: "PF1LIGHTING.Behavior.GlobalIllumination.Mode.Label",
          hint: "PF1LIGHTING.Behavior.GlobalIllumination.Mode.Hint",
        }),
        tier: new NumberField({
          required: true,
          nullable: false,
          integer: true,
          initial: TIER.DARK,
          choices: TIER_CHOICES,
          label: "PF1LIGHTING.Behavior.GlobalIllumination.Tier.Label",
          hint: "PF1LIGHTING.Behavior.GlobalIllumination.Tier.Hint",
        }),
        // §3.4.3. Off by default: a region's outline is an ambient boundary along its whole length.
        spills: new BooleanField({
          initial: false,
          label: "PF1LIGHTING.Behavior.GlobalIllumination.Spills.Label",
          hint: "PF1LIGHTING.Behavior.GlobalIllumination.Spills.Hint",
        }),
      };
    }
  };
}

/**
 * Register the data model and its icon. The label is not set here: `createDialog` shows a type
 * label only if `game.i18n.has()` finds it (`abstract/client-document.mjs:822-823`), so it lives in
 * `lang/en.json` under the default key (`helpers/localization.mjs:72-73`).
 */
export function registerBehavior() {
  const models = CONFIG.RegionBehavior?.dataModels;
  if (!models || models[BEHAVIOR_TYPE]) return;

  models[BEHAVIOR_TYPE] = defineBehavior();
  // Not `fa-circle-half-stroke`, core's Adjust Darkness Level icon.
  CONFIG.RegionBehavior.typeIcons[BEHAVIOR_TYPE] = "fa-solid fa-brightness-low";
}

/* -------------------------------------------- */
/*  Resolution                                  */
/* -------------------------------------------- */

/** @type {{behavior: object, region: object, mode: string, tier: number}[]|null} */
let cache = null;

/** @type {(() => object[])[]} Sources of computed areas; see {@link registerProvider}. */
const providers = [];

/** Bumped on every invalidation; the field's signature rides on it. */
let generation = 0;

/** @returns {number} */
export const version = () => generation;

export function invalidate() {
  cache = null;
  generation++;
}

/**
 * Every enabled ambient area on the current scene, in document order. Overlapping areas fold in
 * sequence ({@link ambientTierAt}). Geometry comes from `RegionDocument#polygonTree`, whose nodes
 * carry `isHole`.
 *
 * @returns {{behavior: object, region: object, mode: string, tier: number, spills: boolean}[]}
 */
export function areas() {
  if (cache) return cache;

  const out = [];
  const scene = canvas?.scene;
  if (!scene) return (cache = out);

  for (const region of scene.regions ?? []) {
    // Viewed level only; a level switch fires `canvasReady`, which drops the cache.
    if (canvas.level && !region.includedInLevel(canvas.level)) continue;
    for (const behavior of region.behaviors ?? []) {
      if (behavior.type !== BEHAVIOR_TYPE || behavior.disabled) continue;
      const tier = behavior.system?.tier;
      if (!Number.isFinite(tier)) continue;
      out.push({
        behavior,
        region,
        mode: behavior.system?.mode ?? MODE.AT_MOST,
        tier,
        // §3.4.3: is the outline an opening? Read here, where the schema is defined.
        spills: behavior.system?.spills === true,
      });
    }
  }

  // Derived areas last: modes do not commute, and §3.4's `AT_LEAST` spill must fold after the
  // drawn `AT_MOST` clamp it lights.
  for (const provider of providers) {
    const derived = provider();
    if (derived?.length) out.push(...derived);
  }

  return (cache = out);
}

/**
 * Register a source of computed ambient areas (§3.4's light spill). A provider, so
 * `model/spill.mjs` depends on this module and not the reverse. It must be a pure cache read: it
 * runs inside {@link areas}.
 *
 * @param {() => object[]} provider
 */
export function registerProvider(provider) {
  if (!providers.includes(provider)) providers.push(provider);
  invalidate();
}

/**
 * Fold one area's mode into a running tier. Shared with `field.ambientDomains`.
 *
 * @param {number} base
 * @param {{mode: string, tier: number}} area
 * @returns {number}
 */
export function foldTier(base, area) {
  switch (area.mode) {
    case MODE.SET:
      return area.tier;
    case MODE.AT_LEAST:
      return Math.max(base, area.tier);
    default:
      return Math.min(base, area.tier);
  }
}

/** Does an area cover a point? 2D, like the rest of the model (§3.6); region elevation is ignored. */
export function covers(area, point) {
  // Bounds first (§9.12): asked per area by every visibility test.
  const b = boundsOf(area);
  if (b && ((point.x < b.x) || (point.x > b.x + b.width) || (point.y < b.y) || (point.y > b.y + b.height))) {
    return false;
  }
  // A derived area (§3.4) carries its own rings, holes included: even-odd.
  if (area.derived) return containsPoint(area.polygons ?? [], point);
  return area.region.polygonTree?.testPoint(point) === true;
}

/** Derived areas' bounds, per area object (spill replaces the objects when it republishes). */
const derivedBounds = new WeakMap();

/**
 * An area's bounding rectangle, or null when it has none to offer. A region's is core's own,
 * cached by core and reset when its shape changes; a derived area's is computed once.
 */
function boundsOf(area) {
  if (!area.derived) return area.region?.bounds ?? null;
  let b = derivedBounds.get(area);
  if (b !== undefined) return b;
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const polygon of area.polygons ?? []) {
    const p = polygon.points;
    for (let i = 0; i < p.length; i += 2) {
      if (p[i] < x0) x0 = p[i];
      if (p[i] > x1) x1 = p[i];
      if (p[i + 1] < y0) y0 = p[i + 1];
      if (p[i + 1] > y1) y1 = p[i + 1];
    }
  }
  b = Number.isFinite(x0) ? { x: x0, y: y0, width: x1 - x0, height: y1 - y0 } : null;
  derivedBounds.set(area, b);
  return b;
}

/**
 * The ambient tier at a point, given the scene's (passed in: `registry.ambientTier` calls this).
 *
 * @param {{x: number, y: number}} [point] - Omit for the scene tier untouched
 * @param {number} base - The scene's ambient tier
 * @param {object} [options]
 * @param {boolean} [options.derived=true] - Include computed areas (§3.4's spill). Pass `false`
 *   to ask what tier the room is, ignoring spill. For `model/spill.mjs`, whose own guard would
 *   otherwise switch spill off one rebuild after it lit.
 * @param {object[]} [options.trace] Collect the applied regions for a GM inspection.
 * @returns {number} A {@link TIER} value
 */
export function ambientTierAt(point, base, { derived = true, trace = null } = {}) {
  const list = areas();
  if (!list.length || !point) return base;

  let tier = base;
  for (const area of list) {
    if (!derived && area.derived) continue;
    if (!covers(area, point)) continue;
    const before = tier;
    tier = foldTier(tier, area);
    trace?.push({ area, before, after: tier });
  }
  return tier;
}

/* -------------------------------------------- */
/*  Geometry, for the field                     */
/* -------------------------------------------- */

/**
 * An area's outline as Clipper paths at `scale`, holes wound against their outer ring. Orientation
 * is set from `node.isHole`: under `pftNonZero` a same-wound hole fills instead of cutting.
 *
 * @param {object} area
 * @param {number} scale
 * @returns {{X: number, Y: number}[][]}
 */
export function pathsFor(area, scale) {
  // Derived areas (§3.4) are already at `CLIPPER_SCALE`; rescale for any other.
  if (area.derived) {
    if (scale === CLIPPER_SCALE) return area.paths;
    const k = scale / CLIPPER_SCALE;
    return area.paths.map((path) => path.map((p) => ({ X: Math.round(p.X * k), Y: Math.round(p.Y * k) })));
  }

  const paths = [];
  for (const node of area.region.polygonTree ?? []) {
    const points = node.polygon?.points;
    if (!points?.length) continue;

    const path = new Array(points.length / 2);
    for (let i = 0, j = 0; i < points.length; i += 2, j++) {
      path[j] = { X: Math.round(points[i] * scale), Y: Math.round(points[i + 1] * scale) };
    }

    // Outer positive, hole negative.
    if (ClipperLib.Clipper.Orientation(path) === node.isHole) path.reverse();
    paths.push(path);
  }
  return paths;
}

/**
 * An area's outline as scene-space rings, §3.4.3's aperture candidates, for `model/spill.mjs`.
 * `isHole` is for diagnostics. A derived area yields nothing: spill must not seed spill.
 *
 * @param {object} area
 * @returns {{points: number[], isHole: boolean}[]} Flat `[x, y, x, y, …]` per ring
 */
export function ringsOf(area) {
  if (!area || area.derived) return [];
  const out = [];
  for (const node of area.region?.polygonTree ?? []) {
    const points = node.polygon?.points;
    if (points?.length >= 6) out.push({ points, isHole: node.isHole === true });
  }
  return out;
}

/* -------------------------------------------- */
/*  Invalidation                                */
/* -------------------------------------------- */

/** Region shape changes and behavior value changes are separate events; both invalidate. */
export function registerHooks() {
  const dirty = () => {
    invalidate();
    // The field's signature includes {@link version}, so the ambient cells rebuild.
    if (canvas?.ready) {
      canvas.perception.update({ refreshLighting: true, refreshVision: true });
    }
  };

  for (const hook of ["createRegion", "updateRegion", "deleteRegion"]) Hooks.on(hook, dirty);
  for (const hook of ["createRegionBehavior", "updateRegionBehavior", "deleteRegionBehavior"]) {
    Hooks.on(hook, dirty);
  }
  Hooks.on("canvasReady", () => invalidate());
}

/* -------------------------------------------- */
/*  Diagnostics                                 */
/* -------------------------------------------- */

/** What ambient areas exist, and whether they can be seen (`visible`: see the header). */
export function status() {
  const list = areas();
  const drawn = list.filter((area) => !area.derived);
  // By name: `model/` does not import from `render/`.
  const takeover = (() => {
    try {
      return game.settings.get(MODULE_ID, "ambientTakeover") === true;
    } catch {
      return false;
    }
  })();

  const report = {
    registered: !!CONFIG.RegionBehavior?.dataModels?.[BEHAVIOR_TYPE],
    // The manifest half; `false` means it is not offered, however `registered` reads.
    declared: game.documentTypes?.RegionBehavior?.includes(BEHAVIOR_TYPE) ?? false,
    // Anything but the label means the language file did not load.
    label: (() => {
      const key = CONFIG.RegionBehavior?.typeLabels?.[BEHAVIOR_TYPE];
      return key && game.i18n.has(key) ? game.i18n.localize(key) : `UNLOCALISED (${key})`;
    })(),
    // Drawn regions only; derived areas are in `game.pf1Lighting.spill.stats()`.
    count: drawn.length,
    derived: list.length - drawn.length,
    // Whether an area can change the picture at all (see the header).
    visible: takeover,
    // With global light off there is no ambient to move.
    globalLight: canvas?.scene?.environment?.globalLight?.enabled ?? null,
    generation,
    areas: drawn.map((area) => ({
      region: area.region.name,
      mode: MODE_NAME[area.mode] ?? area.mode,
      tier: TIER_NAME[area.tier],
      shapes: area.region.polygonTree ? [...area.region.polygonTree].length : 0,
      // §3.4.3. `spill.stats().rejected` says why an offered outline produced nothing.
      spills: area.spills,
      holes: ringsOf(area).filter((ring) => ring.isHole).length,
      elevation: { ...area.region.elevation },
    })),
  };
  console.error(`${MODULE_ID} | ambient areas`, report);
  return report;
}
