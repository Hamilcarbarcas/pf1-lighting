/**
 * Blindsight is not darkvision. DESIGN.md §4.5.3.
 *
 * PF1's token `_syncSenses` takes `max(darkvision, blindsight)` as a darkvision range
 * (`pf1/module/documents/token.mjs`), so blindsight 30 forces the darkvision mode and a
 * 30 ft sight range. Detection was fine (a separate `blindSight` mode), but §6.2.11's
 * greyness and the vision FOV both read the conflated value.
 *
 * Blindsight is additive: it fills in what light cannot reach (§4.5.1 already supplies that reach)
 * and must not replace the eye. The fix runs PF1's own method with blindsight hidden, then switches
 * the `blindSight` detection mode back on, so nothing of PF1's logic is copied.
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
    restoreBaseRange(this);
    syncSenses.call(this, original);
  };
}

/** Basic sight's range before PF1 raised it, by the prepared mode. A token reset makes a new mode. */
const baseRanges = new WeakMap();

/**
 * Undo what PF1's last sync added to basic sight.
 *
 * PF1 v12.2 raises the prepared range in place (`documents/token.mjs`, `_syncSenses`), and a change to
 * an actor's senses syncs again without resetting the token (`ActorPF#_updateVision`). Darkvision that
 * ended would leave its range behind. Changes nothing once PF1 starts from the unraised range itself.
 *
 * @param {TokenDocument} doc
 */
function restoreBaseRange(doc) {
  const mode = doc.detectionModes?.basicSight;
  if (!mode) return;
  if (baseRanges.has(mode)) mode.range = baseRanges.get(mode);
  else baseRanges.set(mode, mode.range);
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

  const before = this.detectionModes?.blindSight;
  try {
    senses.bs.total = 0;
    original.call(this);
  } finally {
    senses.bs.total = blindsight;
  }

  // PF1 writes a new mode each time, unless it returned early (sight off, custom vision rules).
  if (this.detectionModes?.blindSight === before) return;
  this.detectionModes.blindSight = { enabled: true, range: pf1.utils.convertDistance(blindsight)[0] };
}

/** Is the patch installed and switched on? Read by `probe.vision()`. */
export function status() {
  return {
    enabled: isEnabled(),
    patched: CONFIG.Token?.documentClass?.prototype?.[PATCHED] === true,
  };
}
