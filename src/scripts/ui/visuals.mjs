/**
 * Configure visuals: the numbers that decide how the model is drawn, never what is true.
 * DESIGN.md §10.6.
 *
 * No settings are owned here. Each key stays registered in the module that reads it
 * (`render/levels.mjs`, `render/transition.mjs`, `render/darkness-mask.mjs`, `render/obstructed.mjs`,
 * `vision/blindness.mjs`) and is written by key, one at a time and only when changed, so each
 * `onChange` fires once.
 */

import { MODULE_ID } from "../constants.mjs";
import { t } from "../i18n.mjs";
import { TIER, tierLabel } from "../model/tiers.mjs";
import { TIER_SETTINGS } from "../render/levels.mjs";
import { SETTING_DARK_SIGHT_BRIGHTNESS } from "../vision/blindness.mjs";
import { SETTING_WIDTH } from "../render/transition.mjs";
import { SETTING_UNSEEN_DIMMING } from "../render/darkness-mask.mjs";
import { SETTING_FADE as SETTING_OBSTRUCTED_FADE, SETTING_MEMORY as SETTING_OBSTRUCTED_MEMORY } from "../render/obstructed.mjs";

export const MENU_KEY = "visualsConfig";

/** The tier ladder, brightest first, so an out-of-order value is visible. */
const LADDER = [TIER.BRIGHT, TIER.NORMAL, TIER.DIM, TIER.DARK];

/** The sliders. Light and darkness edge softening are console-only (§10.6.2). */
const SLIDERS = [
  { key: SETTING_WIDTH, text: "TransitionWidth", min: 0, max: 4, step: 0.05 },
  { key: SETTING_UNSEEN_DIMMING, text: "UnseenDimming", min: 0, max: 1, step: 0.05 },
  { key: SETTING_OBSTRUCTED_MEMORY, text: "ObstructedMemory", min: 0, max: 1, step: 0.05 },
  { key: SETTING_OBSTRUCTED_FADE, text: "ObstructedEdgeFade", min: 0, max: 2, step: 0.05 },
  { key: SETTING_DARK_SIGHT_BRIGHTNESS, text: "DarkSightBrightness", min: -1, max: 1, step: 0.05 },
];

/* -------------------------------------------- */
/*  Markup                                      */
/* -------------------------------------------- */

const esc = (value) =>
  String(value ?? "").replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]
  );

const read = (key, fallback = 0) => {
  try {
    const value = game.settings.get(MODULE_ID, key);
    return Number.isFinite(value) ? value : fallback;
  } catch {
    return fallback;
  }
};

/** A `<range-picker>`, Foundry's slider with its value beside it. */
function slider(key, value, { min, max, step }) {
  return `<range-picker name="${esc(key)}" value="${esc(value)}" min="${min}" max="${max}"
    step="${step}"></range-picker>`;
}

/* -------------------------------------------- */
/*  The application                             */
/* -------------------------------------------- */

class VisualsConfig extends foundry.applications.api.ApplicationV2 {
  static DEFAULT_OPTIONS = {
    id: "pf1-lighting-visuals",
    tag: "form",
    classes: ["pf1-lighting", "visuals-config"],
    window: {
      // A key: `ApplicationV2#title` localizes it.
      title: "PF1LIGHTING.Visuals.Title",
      icon: "fa-solid fa-sliders",
      contentClasses: ["standard-form"],
      resizable: true,
    },
    position: { width: 560, height: "auto" },
    form: {
      handler: VisualsConfig.#onSubmit,
      closeOnSubmit: true,
    },
    actions: {
      reset: VisualsConfig.#onReset,
    },
  };

  /** @override */
  async _renderHTML() {
    const rungs = LADDER.map(
      (tier) => `
      <div class="form-group slim">
        <label>${esc(tierLabel(tier))}</label>
        <div class="form-fields">
          ${slider(TIER_SETTINGS[tier], read(TIER_SETTINGS[tier]), {
            min: 0,
            max: 1,
            step: 0.05,
          })}
        </div>
      </div>`
    ).join("");

    const sliders = SLIDERS.map(
      ({ key: setting, text, min, max, step }) => `
      <div class="form-group">
        <label>${esc(t(`Visuals.${text}.Label`))}</label>
        <div class="form-fields">${slider(setting, read(setting), { min, max, step })}</div>
        <p class="hint">${t(`Visuals.${text}.Hint`)}</p>
      </div>`
    ).join("");

    // Scroll on a wrapper with the footer outside it, so Save stays on screen at 1080p. Inline
    // style: the module's unlayered CSS outranks core's, and an inline rule cannot leak.
    return `
<div style="overflow-y: auto; overflow-x: hidden; max-height: calc(100vh - 260px); padding-right: 4px;">
<fieldset>
  <legend>${esc(t("Visuals.Levels.Legend"))}</legend>
  <p class="hint">${t("Visuals.Levels.Hint")}</p>
  ${rungs}
</fieldset>

<fieldset>
  <legend>${esc(t("Visuals.Transitions.Legend"))}</legend>
  ${sliders}
</fieldset>
</div>

<footer class="form-footer">
  <button type="button" data-action="reset">
    <i class="fa-solid fa-rotate-left"></i> ${esc(t("Common.RestoreDefaults"))}</button>
  <button type="submit"><i class="fa-solid fa-save"></i> ${esc(t("Common.Save"))}</button>
</footer>`;
  }

  /** @override */
  _replaceHTML(result, content) {
    content.innerHTML = result;
  }

  /* -------------------------------------------- */

  /** Every key this window edits, in one list. */
  static get #keys() {
    return [...LADDER.map((tier) => TIER_SETTINGS[tier]), ...SLIDERS.map((s) => s.key)];
  }

  /** One key at a time, only where the value moved: the tier table's `onChange` repaints (§10.5). */
  static async #onSubmit(event, form, formData) {
    const data = formData.object;
    let changed = 0;

    for (const key of VisualsConfig.#keys) {
      const next = Number(data[key]);
      if (!Number.isFinite(next)) continue;
      if (next === read(key)) continue;
      await game.settings.set(MODULE_ID, key, next);
      changed++;
    }

    if (changed) ui.notifications.info(t("Visuals.Saved", { count: changed }));
  }

  static async #onReset() {
    const ok = await foundry.applications.api.DialogV2.confirm({
      window: { title: t("Visuals.Reset.Title") },
      content: t("Visuals.Reset.Body"),
    });
    if (!ok) return;

    for (const key of VisualsConfig.#keys) {
      const setting = game.settings.settings.get(`${MODULE_ID}.${key}`);
      if (!setting) continue;
      if (read(key) === setting.default) continue;
      await game.settings.set(MODULE_ID, key, setting.default);
    }
    this.render();
  }
}

/* -------------------------------------------- */
/*  Registration                                */
/* -------------------------------------------- */

export function registerSettings() {
  game.settings.registerMenu(MODULE_ID, MENU_KEY, {
    name: "PF1LIGHTING.Menu.visualsConfig.Name",
    label: "PF1LIGHTING.Menu.visualsConfig.Label",
    hint: "PF1LIGHTING.Menu.visualsConfig.Hint",
    icon: "fa-solid fa-sliders",
    type: VisualsConfig,
    restricted: true,
  });
}

/** Open it from the console: `game.pf1Lighting.render.visuals()` */
export function open() {
  return new VisualsConfig().render({ force: true });
}
