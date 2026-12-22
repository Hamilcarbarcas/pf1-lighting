/**
 * A read-through cache over `game.settings.get`. DESIGN.md §9.8.1.
 *
 * `game.settings.get` is not a property read: a world-scoped read is a linear scan over every
 * Setting document, allocating per call (`client/documents/collections/world-settings.mjs:35`).
 * Detection-mode `_testPoint` and `testInsideLight` read settings per test point, thousands of times
 * per visibility refresh.
 *
 * Invalidation takes every route a value can change by:
 *
 * | Route | Hook |
 * | --- | --- |
 * | world setting updated, by anyone, including remotely | `updateSetting` |
 * | world setting written for the first time | `createSetting` |
 * | client setting written | `clientSettingChanged` |
 *
 * World-scope writes go through `Setting#update` or `Setting.create` (`#setWorld`), so the document
 * hooks fire for a change made on any client. Client-scope writes fire `clientSettingChanged`
 * instead (`client-settings.mjs:321`).
 *
 * Invalidation is wholesale: a few dozen entries, and a settings change is a human-scale event.
 *
 * Booleans and numbers only, by convention at call sites: an object-valued setting would be handed
 * out by reference for a caller to mutate. Those keep using `game.settings.get`, off the hot path.
 *
 * A miss caused by a throw is not cached: reads during `init` precede registration.
 */

import { MODULE_ID } from "./constants.mjs";

/** @type {Map<string, unknown>} */
const cache = new Map();

let hits = 0;
let misses = 0;
let invalidations = 0;

/**
 * A module setting, cached.
 *
 * @param {string} key - The setting key, without the namespace
 * @param {unknown} [fallback] - Returned if the setting is not registered yet. Not cached.
 * @returns {unknown}
 */
export function read(key, fallback) {
  if (cache.has(key)) {
    hits++;
    return cache.get(key);
  }
  let value;
  try {
    value = game.settings.get(MODULE_ID, key);
  } catch {
    // Pre-registration: answer, but do not remember.
    return fallback;
  }
  misses++;
  cache.set(key, value);
  return value;
}

/** A cached setting as a strict boolean, which is how nearly every caller wants it. */
export const flag = (key, fallback = false) => read(key, fallback) === true;

/**
 * A cached setting as a finite number, falling back when it is not one.
 *
 * @param {string} key
 * @param {number} fallback
 * @returns {number}
 */
export function number(key, fallback) {
  const value = read(key, fallback);
  return Number.isFinite(value) ? value : fallback;
}

/** Drop everything. Safe at any time: the next read re-fetches. */
export function invalidate() {
  if (cache.size) invalidations++;
  cache.clear();
}

export function registerHooks() {
  // Both document routes plus the client one (the header table).
  Hooks.on("updateSetting", invalidate);
  Hooks.on("createSetting", invalidate);
  Hooks.on("clientSettingChanged", invalidate);
  // After every `init` registration, and again at `ready` for any registered late.
  Hooks.once("setup", wrapOnChange);
  Hooks.once("ready", wrapOnChange);
}

const WRAPPED = Symbol("pf1-lighting.settingsCache.wrapped");

/**
 * Invalidate before every module `onChange`, not only after it.
 *
 * @remarks
 * All three write routes call `onChange` BEFORE the hook this cache listens on:
 * `Setting#_onUpdate`/`_onCreate` run it inside the document's own handler, ahead of
 * `updateSetting`/`createSetting` (`documents/setting.mjs:41,50`), and a client write calls it one
 * line ahead of `clientSettingChanged` (`helpers/client-settings.mjs:320-321`). Otherwise an `onChange`
 * reading the cache applies the PREVIOUS value.
 *
 * Wrapped in place on the registered config, which is what both `Setting#config` and the client
 * route read at call time. Module namespace only.
 */
function wrapOnChange() {
  for (const config of game.settings.settings.values()) {
    if (config.namespace !== MODULE_ID) continue;
    const original = config.onChange;
    if (!(original instanceof Function) || original[WRAPPED]) continue;
    const wrapped = function (...args) {
      invalidate();
      return original.apply(this, args);
    };
    wrapped[WRAPPED] = true;
    config.onChange = wrapped;
  }
}

/**
 * Debug readout.
 *
 * @remarks
 * `hitRate` should be near 1. `invalidations` climbing while nobody touches settings means
 * something writes one on a loop.
 */
export function stats() {
  const total = hits + misses;
  return {
    cached: cache.size,
    hits,
    misses,
    invalidations,
    hitRate: total ? +(hits / total).toFixed(4) : null,
    keys: [...cache.keys()].sort(),
  };
}
