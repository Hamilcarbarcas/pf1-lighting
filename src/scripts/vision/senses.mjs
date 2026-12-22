/**
 * Blindsight is not darkvision. DESIGN.md §4.5.3.
 *
 * PF1's token `_syncSenses` takes `max(darkvision, blindsight)` as a darkvision range
 * (`pf1/module/documents/token.mjs:205-214`), so blindsight 30 forces the darkvision mode and a
 * 30 ft sight range. Detection was fine (a separate `blindSight` mode, `:252-254`), but §6.2.11's
 * greyness and the vision FOV both read the conflated value.
 *
 * Blindsight is additive: it fills in what light cannot reach (§4.5.1 already supplies that reach)
 * and must not replace the eye. The fix runs PF1's own method with blindsight hidden, then pushes
 * the `blindSight` detection mode back, so nothing of PF1's logic is copied.
 */

import { MODULE_ID } from "../constants.mjs";

export const SETTING_SEPARATE_BLINDSIGHT = "separateBlindsight";

/** Marks a prototype this module has already patched. */
const PATCHED = Symbol.for("pf1LightingSensesPatched");

function isEnabled() {
  try {
    return game.settings.get(MODULE_ID, SETTING_SEPARATE_BLINDSIGHT) === true;
  } catch {
    return true;
  }
}

/**
 * Re-prepare every token document on the scene. `reset()`, not `prepareData()`: PF1's
 * `prepareBaseData` is not idempotent, and `reset()` starts again from `_source`.
 */
function reprepareTokens() {
  if (!canvas?.ready) return;
  for (const token of canvas.tokens?.placeables ?? []) {
    try {
      token.document.reset();
      token.initializeVisionSource?.();
    } catch {
      // One malformed token must not stop the rest.
    }
  }
  canvas.perception.update({ initializeVision: true, refreshVision: true, refreshLighting: true });
}

export function registerSettings() {
  game.settings.register(MODULE_ID, SETTING_SEPARATE_BLINDSIGHT, {
    name: "Blindsight is separate from darkvision",
    hint:
      "Stops PF1 treating blindsight as darkvision, which forces the black-and-white vision mode " +
      "and shrinks the creature's sight range to its blindsight range. Blindsight then adds to " +
      "normal vision instead of replacing it. Fixes a PF1 bug, so it is on by default.",
    scope: "world",
    // Hidden (§10.6): a system correction, not a preference. Console: `game.pf1Lighting.settings`.
    config: false,
    type: Boolean,
    default: true,
    onChange: () => reprepareTokens(),
  });
}

/**
 * Patch `_syncSenses` so blindsight stops masquerading as darkvision.
 *
 * A prototype patch at `init`: token documents are built in `Game#initializeDocuments`
 * (`game.mjs:739`), before `setup`, so replacing the document class would miss existing tokens.
 * PF1's `init` runs first, so the class is already `TokenDocumentPF`.
 */
export function applyPatch() {
  const proto = CONFIG.Token?.documentClass?.prototype;
  if (!proto || proto[PATCHED]) return;

  const original = proto._syncSenses;
  if (typeof original !== "function") return;

  Object.defineProperty(proto, PATCHED, { value: true, enumerable: false });

  proto._syncSenses = function pf1LightingSyncSenses() {
    syncSenses.call(this, original);
    keyDetectionModes(this);
  };
}

/**
 * Key PF1's detection modes by id, the shape core reads (LT-9, v14 migration plan).
 *
 * PF1 v12.0 writes an array of `{id, enabled, range}` (`documents/token.mjs:164`); core v14 reads an
 * object keyed by id (`common/documents/token.mjs:102`, `groups/visibility.mjs:873-891`). As an
 * array, only basic sight and light perception work. Applied to every token; an object is left
 * alone.
 *
 * PF1 can list see invisibility twice (its own sense, and true seeing's `limited` one): merged to
 * the wider range, unlimited if either is.
 *
 * @param {TokenDocument} doc
 */
function keyDetectionModes(doc) {
  const list = doc.detectionModes;
  if (!Array.isArray(list)) return;
  const keyed = {};
  for (const { id, ...mode } of list) {
    if (!id) continue;
    const prior = keyed[id];
    if (!prior) {
      keyed[id] = mode;
      continue;
    }
    const merged = {
      ...prior,
      enabled: (prior.enabled !== false) || (mode.enabled !== false),
      range: Math.max(prior.range ?? 0, mode.range ?? 0),
    };
    if (prior.limited && mode.limited) merged.limited = true;
    else delete merged.limited;
    keyed[id] = merged;
  }
  unlimitLightPerception(doc, keyed);
  doc.detectionModes = keyed;
}

/**
 * Give `lightPerception` an unlimited range when the actor sets no limited vision.
 *
 * PF1 intends null `senses.lv.value` as unlimited, but `_prepareSenses` has already made
 * `lv.total` 0, and core fails any range of 0 (`DetectionMode#_testRange`). Keyed, PF1's entry
 * replaces core's unlimited one and every token without darkvision goes blind. An explicit value
 * is kept.
 *
 * @param {TokenDocument} doc
 * @param {Record<string, object>} keyed
 */
function unlimitLightPerception(doc, keyed) {
  const mode = keyed.lightPerception;
  if (!mode || mode.range > 0) return;
  const lv = doc.actor?.system?.traits?.senses?.lv;
  if (lv?.value === null || lv?.value === undefined) mode.range = Infinity;
}

/**
 * PF1's `_syncSenses`, with blindsight kept out of darkvision. Called with the document as `this`.
 *
 * @this {TokenDocument}
 * @param {Function} original - PF1's method
 */
function syncSenses(original) {
  const senses = this.actor?.system?.traits?.senses;
  const blindsight = senses?.bs?.total ?? 0;
  if (!isEnabled() || blindsight <= 0) return original.call(this);

  // Darkvision at least as wide already wins the maximum: nothing to correct.
  if ((senses.dv?.total ?? 0) >= blindsight) return original.call(this);

  // A fresh array afterward means PF1 got past its early returns (`token.mjs:179-183`).
  const before = this.detectionModes;

  const restore = senses.bs.total;
  try {
    senses.bs.total = 0;
    original.call(this);
  } finally {
    senses.bs.total = restore;
  }

  if (this.detectionModes === before || !Array.isArray(this.detectionModes)) return;
  // Already present: the field could not be hidden and PF1 ran unmodified. Degrade to that.
  if (this.detectionModes.some((m) => m.id === "blindSight")) return;

  let range;
  try {
    range = pf1.utils.convertDistance(blindsight)[0];
  } catch {
    return;
  }

  this.detectionModes.push({ id: "blindSight", enabled: true, range });

  // Guarded: `sort(undefined)` orders by string, an order PF1 never produces.
  const sorter = this.constructor._sortDetectionModes;
  if (typeof sorter === "function") this.detectionModes.sort(sorter);
}

/** Is the patch installed and switched on? Read by `probe.vision()`. */
export function status() {
  return {
    enabled: isEnabled(),
    patched: CONFIG.Token?.documentClass?.prototype?.[PATCHED] === true,
  };
}
