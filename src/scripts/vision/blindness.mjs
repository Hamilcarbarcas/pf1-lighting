/**
 * Observer-side blindness. DESIGN.md §4.5.1.
 *
 * Does vision work at all where the observer stands? Separate from brightness (§3, §4.1) and from
 * making things out (§4.8): terrain comes from the vision source's polygon and mode, not detection.
 *
 * Only Supernatural Dark from a magical (umbra-casting) suppressor blinds: inside one, every
 * sightline clamps (a 360° umbra, §4.3), so blinding is exact. Ordinary Dark never blinds; a
 * creature in it can still see a lit room beyond. This restores Foundry's own blinding for a source
 * inside darkness (`point-vision-source.mjs:198`, disabled in §4.1.1) with the model as trigger.
 */

import { MODULE_ID } from "../constants.mjs";
import { castsUmbra } from "../model/contest.mjs";
import { evaluate } from "../model/evaluate.mjs";
import { version as registryVersion } from "../model/registry.mjs";
import { TIER } from "../model/tiers.mjs";
import { blindsightRange, darkSightRange, isPerceptionEnabled, refresh } from "./perception.mjs";

export const SETTING_DARK_SIGHT_BRIGHTNESS = "darkSightBrightness";

/**
 * How much to dim what light-independent sight reveals. Foundry cannot reveal terrain without
 * lightening it (`data.radius`), so such a view reads brighter than the scene. Applied per source
 * through `data.brightness` (`point-vision-source.mjs:256`). Defaults to 0, no change.
 */
export function registerSettings() {
  game.settings.register(MODULE_ID, SETTING_DARK_SIGHT_BRIGHTNESS, {
    name: "See-in-darkness brightness",
    hint:
      "Adjusts how bright terrain looks to a creature with see in darkness or true seeing. Foundry " +
      "cannot reveal an area without also lightening it, so their view reads brighter than the " +
      "scene's own lighting. Negative values dim it back toward that. 0 leaves it alone.",
    scope: "world",
    // Edited in Configure Visuals (§10.6), which writes it by key.
    config: false,
    type: Number,
    range: { min: -1, max: 1, step: 0.05 },
    default: 0,
    onChange: () => refresh(),
  });
}

/**
 * The configured brightness offset for a source with light-independent sight.
 *
 * @param {PointVisionSource} source
 * @returns {number} 0 when the setting is untouched or the creature has no such sense
 */
export function darkSightBrightness(source) {
  if (darkSightRadius(source) <= 0) return 0;
  try {
    return game.settings.get(MODULE_ID, SETTING_DARK_SIGHT_BRIGHTNESS) ?? 0;
  } catch {
    return 0;
  }
}

/**
 * How far this creature's terrain rendering must reach, in pixels, or `0`. Light-independent sight
 * must also paint the vision mask (`groups/visibility.mjs:575-590`), or the creature detects tokens
 * from a black void.
 *
 * - See in darkness has no range: it fills the whole line of sight (walls still block).
 * - True seeing: PF1 already raises `sight.range` (`pf1/module/documents/token.mjs:229-232`);
 *   returning it here as well keeps both senses on one path.
 *
 * The vision mode stays `basic` without darkvision, so lit and unlit ground still differ.
 *
 * @param {PointVisionSource} source
 * @returns {number}
 */
export function darkSightRadius(source) {
  if (!isPerceptionEnabled()) return 0;
  const range = darkSightRange(source);
  // `data.radius` must be finite; the scene diagonal `maxR` is effectively unbounded.
  if (range === Infinity) return canvas?.dimensions?.maxR ?? 0;
  return range;
}

/**
 * How far a blinded creature still perceives, in pixels: its blindsight range, or `0`.
 *
 * Blindsight is not sight. PF1's `blindSight` mode survives core's blinded gate
 * (`perception/detection-mode.mjs:107`), but terrain did not: blinded swaps the vision mode to
 * `blindness` (`placeables/token.mjs:911`) and no sight FOV is drawn. Blindsight only: true
 * seeing and see in darkness are sight (`perception.blindsightRange`). Gated on the perception
 * setting.
 *
 * @param {PointVisionSource} source
 * @returns {number} Pixels
 */
export function blindsightRadius(source) {
  if (!isPerceptionEnabled()) return 0;
  return blindsightRange(source);
}

/** Re-entrancy guard. Defensive: no cycle is known, but a hang is worse than a wrong pixel. */
let resolving = false;

/** One answer per source per tick: `blinded.darkness` is read for every test point. §9.14. */
const blindMemo = new WeakMap();

/**
 * Should the model blind this vision source outright?
 *
 * @param {PointVisionSource} source
 * @returns {boolean}
 */
export function modelBlinds(source) {
  if (!isPerceptionEnabled()) return false;
  if (resolving) return false;

  // Any light-independent sight covers the observer's own square.
  if (darkSightRange(source) > 0) return false;

  resolving = true;
  try {
    const tick = canvas?.app?.ticker?.lastTime;
    const lights = registryVersion();
    const known = blindMemo.get(source);
    if (known && (known.tick === tick) && (known.lights === lights) && (known.x === source.x) && (known.y === source.y)) {
      return known.value;
    }
    const remember = (value) => {
      blindMemo.set(source, { tick, lights, x: source.x, y: source.y, value });
      return value;
    };
    const origin = {
      x: source.x,
      y: source.y,
      elevation: source.elevation ?? source.data?.elevation ?? 0,
    };

    // `evaluate`, not `perceivedTier`: the cause of the darkness matters.
    const result = evaluate(origin);
    if (result.tier > TIER.SUPERNATURAL_DARK) return remember(false);

    // Only where an umbra would exist (§4.3): a mundane source with a homebrew `floor` never blinds.
    return remember(castsUmbra(result.winner));
  } catch {
    // Never let this stop the canvas drawing.
    return false;
  } finally {
    resolving = false;
  }
}
