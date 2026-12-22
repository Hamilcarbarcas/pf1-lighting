/**
 * Sightless: a creature with no visual senses (grimlock, eyeless ooze, blind-cursed oracle).
 * DESIGN.md §4.5.4.
 *
 * Not the blinded condition: no AC or Dex penalty, and `blinded.blind` is never written. The visual
 * senses are removed and `PointVisionSource#isBlinded` reaches its own verdict from what is left,
 * so a Sightless creature with blindsight still paints terrain.
 *
 * Removed, per PF1's rules text (`packs/rules/universal-monster-rules-umr`): low-light vision,
 * darkvision ("otherwise like normal sight"), see in darkness, true seeing, see invisibility. Kept:
 * blindsight, blindsense, lifesense, tremorsense, scent.
 */

import { MODULE_ID } from "../constants.mjs";
import { t } from "../i18n.mjs";

export const FLAG = "sightless";

/** Marks the form handler this module has already wrapped. */
const PATCHED = Symbol.for("pf1LightingSightlessPatched");

/**
 * The visual senses this overrides, in the Senses window's order. `read` tests whether the actor
 * has the sense set, so the notice names only those.
 */
const VISUAL_SENSES = [
  { key: "PF1.Sense.lowlight", read: (s) => s?.ll?.enabled === true },
  { key: "PF1.Sense.darkvision", read: (s) => (s?.dv?.total ?? s?.dv?.value ?? 0) > 0 },
  { key: "PF1.Sense.seeInvis", read: (s) => s?.si === true },
  { key: "PF1.Sense.trueseeing", read: (s) => (s?.tr?.total ?? s?.tr?.value ?? 0) > 0 },
  { key: "PF1.Sense.seeInDark", read: (s) => s?.sid === true },
];

/* -------------------------------------------- */
/*  The verdict                                 */
/* -------------------------------------------- */

/**
 * Does this actor have no visual senses?
 *
 * @param {Actor|null} actor
 * @returns {boolean}
 */
export function isSightless(actor) {
  return actor?.getFlag?.(MODULE_ID, FLAG) === true;
}

/**
 * The same, from a vision source.
 *
 * @param {PointVisionSource|null} source
 * @returns {boolean}
 */
export function sourceIsSightless(source) {
  return isSightless(source?.object?.actor);
}

/* -------------------------------------------- */
/*  The Senses window                           */
/* -------------------------------------------- */

/** PF1's own label for a sense, so the notice matches the rows beside it. */
function senseLabel(key) {
  return game.i18n.localize(key);
}

/** Which visual senses this actor has set, by label; empty when none. */
function overriddenSenses(actor) {
  const senses = actor?.system?.traits?.senses;
  if (!senses) return [];
  return VISUAL_SENSES.filter((s) => s.read(senses)).map((s) => senseLabel(s.key));
}

/**
 * Add the checkbox above Low-light Vision, and a line naming the senses it overrides. Named rather
 * than greyed out, so the statblock's values stay readable. The list refreshes on the next render;
 * only its visibility follows the checkbox live.
 */
function injectCheckbox(app, element) {
  const root = element instanceof HTMLElement ? element : element?.[0];
  const section = root?.querySelector(".form-body");
  if (!section || section.querySelector(`.${MODULE_ID}-sightless`)) return;

  const actor = app.document;
  const id = `senses-sightless-${actor.id}`;
  const checked = isSightless(actor);
  const overridden = overriddenSenses(actor);

  const group = document.createElement("div");
  group.classList.add("form-group", `${MODULE_ID}-sightless`);
  group.innerHTML = `
    <label for="${id}">${t("Senses.Sightless")}</label>
    <div class="form-fields">
      <input id="${id}" type="checkbox" name="flags.${MODULE_ID}.${FLAG}" ${checked ? "checked" : ""}>
    </div>`;

  const note = document.createElement("p");
  note.classList.add("hint", `${MODULE_ID}-sightless-note`);
  note.hidden = !checked || overridden.length === 0;
  note.textContent = t("Senses.SightlessOverrides", {
    senses: overridden.join(", "),
  });

  section.prepend(group, note);

  group.querySelector("input")?.addEventListener("change", (event) => {
    note.hidden = !event.currentTarget.checked || overridden.length === 0;
  });

  // Refit the content-sized window to the two new rows, unless it is user-resizable.
  if (app.options?.window?.resizable !== true) app.setPosition({ height: "auto" });
}

/** Disable the injected input along with the rest when the sheet is not editable. */
function respectLock(app, element) {
  if (app.isEditable) return;
  const root = element instanceof HTMLElement ? element : element?.[0];
  for (const el of root?.querySelectorAll(`.${MODULE_ID}-sightless input`) ?? []) {
    el.disabled = true;
  }
}

/**
 * Re-derive vision when the flag changes. The vision source radii and PF1's low-light multiplier are
 * cached and not recomputed by an actor update. Lights go through PF1's debounced re-init, since a
 * perception update alone is not enough since v12 (`low-light-vision.mjs:119-126`).
 */
function onFlagChange(actor, changed) {
  const flags = changed?.flags?.[MODULE_ID];
  if (!flags || !(FLAG in flags)) return;

  for (const token of actor.getActiveTokens?.() ?? []) token.initializeVisionSource?.();
  pf1?.canvas?.lowLightVision?.debouncedLightSourceReInit?.();
  if (canvas?.ready) {
    canvas.perception.update({ initializeVision: true, refreshVision: true, refreshLighting: true });
  }
}

export function registerHooks() {
  Hooks.on("renderSensesSelector", (app, element) => {
    try {
      injectCheckbox(app, element);
      respectLock(app, element);
    } catch (error) {
      // A missing checkbox beats a sheet that fails to render.
      console.error(`${MODULE_ID} | senses window injection failed`, error);
    }
  });

  Hooks.on("updateActor", onFlagChange);
}

/**
 * Make the Senses window's Save write the flag. PF1's `_onSave` commits only
 * `system.traits.senses` (`pf1/module/applications/senses-selector.mjs`).
 *
 * Wraps `DEFAULT_OPTIONS.form.handler`, not the static method: the options object captured the
 * original function at class definition, and `ApplicationV2` reads it per construction
 * (`application.mjs:390`). Writes only when the input was present, and before PF1's save, awaited:
 * PF1 does not await its update and submits again on close (`senses-selector.mjs:166-196`), which
 * would write the old value back.
 */
export function applyFormPatch() {
  const cls = pf1?.applications?.SensesSelector;
  const form = cls?.DEFAULT_OPTIONS?.form;
  if (!form || typeof form.handler !== "function" || form[PATCHED]) return;

  const original = form.handler;
  form[PATCHED] = true;

  form.handler = async function pf1LightingSensesSave(event, formElement, formData) {
    let value;
    try {
      value = foundry.utils.getProperty(
        foundry.utils.expandObject(formData.object),
        `flags.${MODULE_ID}.${FLAG}`
      );
    } catch {
      value = undefined;
    }

    if ((value !== undefined) && ((value === true) !== isSightless(this.document))) {
      await this.document.setFlag(MODULE_ID, FLAG, value === true);
    }

    return original.call(this, event, formElement, formData);
  };
}

/**
 * Show Sightless first in the Attributes tab's Senses row. Patches
 * `BaseCharacterSheetPF#_prepareSenseLabels`
 * (`pf1/module/applications/actor/abstract/base-character-sheet.mjs:577`), shared by every sheet
 * with that row, so the tag uses PF1's markup and survives partial re-renders. No entry when off.
 */
export function applySheetPatch() {
  const proto = pf1?.applications?.actor?.abstract?.BaseCharacterSheetPF?.prototype;
  if (proto?.[PATCHED]) return;

  const original = proto?._prepareSenseLabels;
  if (typeof original !== "function") {
    console.error(`${MODULE_ID} | Sightless tag: PF1's BaseCharacterSheetPF#_prepareSenseLabels is missing; the tag is not shown.`);
    return;
  }

  Object.defineProperty(proto, PATCHED, { value: true, enumerable: false });

  proto._prepareSenseLabels = function pf1LightingSenseLabels(...args) {
    const result = original.apply(this, args);
    if (!isSightless(this.actor)) return result;
    // `cssId` becomes `tag-id-sightless`. A fixed key, so no `createTag`.
    return { sightless: { label: t("Senses.Sightless"), cssId: FLAG }, ...result };
  };
}

/** Are the patches installed? Read by `probe.vision()`. */
export function status() {
  return {
    formPatched: pf1?.applications?.SensesSelector?.DEFAULT_OPTIONS?.form?.[PATCHED] === true,
    sheetPatched: pf1?.applications?.actor?.abstract?.BaseCharacterSheetPF?.prototype?.[PATCHED] === true,
  };
}
