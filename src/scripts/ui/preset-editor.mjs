/**
 * The preset editor: a sub-window off the module settings. DESIGN.md §10.2.
 *
 * A preset list, a name field and an Edit light button that opens the real light sheet
 * (`ui/preset-light-config.mjs`, §10.2.2). The name lives here because a light has no name field.
 *
 * Edits go to a working copy, the light sheet's included; nothing is stored until Save. The key is
 * identity, the label is not: renaming keeps documents attached, deleting leaves them on a dead key
 * that reads as Custom. Editing a preset does not change lights already placed from it.
 */

import { MODULE_ID } from "../constants.mjs";
import { t } from "../i18n.mjs";
import { TIER } from "../model/tiers.mjs";
import { edit as editLight } from "./preset-light-config.mjs";
import {
  BUILT_IN,
  SETTING_TABLE,
  newKey,
  resetTable,
  setTable,
  table as presetTable,
} from "../model/presets.mjs";

export const MENU_KEY = "presetEditor";

/* -------------------------------------------- */
/*  Markup                                      */
/* -------------------------------------------- */

const esc = (value) =>
  String(value ?? "").replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]
  );


/** The one select left in this window: which preset is being edited. */
function select(name, options, value) {
  const body = options
    .map(
      (option) =>
        `<option value="${esc(option.value)}"${
          String(option.value) === String(value) ? " selected" : ""
        }>${esc(option.label)}</option>`
    )
    .join("");
  return `<select name="${esc(name)}">${body}</select>`;
}

/** A blank entry, so New lands on something that already works. */
const blankPreset = () => ({
  label: t("Presets.New"),
  negative: false,
  config: {
    kind: "mundane",
    level: 0,
    cancelsDarkness: false,
    emitTier: TIER.NORMAL,
    steps: 1,
    cap: TIER.NORMAL,
  },
  // Every appearance field (`model/presets.APPEARANCE`), so a previous preset's values cannot survive
  // a swap.
  light: {
    angle: 360,
    bright: 20,
    dim: 40,
    color: null,
    alpha: 0.5,
    attenuation: 0.5,
    animation: { type: null, speed: 5, intensity: 5, reverse: false },
  },
  placement: { rotation: 0, walls: true, vision: false },
});

/* -------------------------------------------- */
/*  The application                             */
/* -------------------------------------------- */

/** Built by hand rather than with Handlebars: the module has no `templates/` directory. */
class PresetEditor extends foundry.applications.api.ApplicationV2 {
  static DEFAULT_OPTIONS = {
    id: "pf1-lighting-preset-editor",
    tag: "form",
    // Layout scope shared with the fieldset injected into the light sheet (`styles/config.css`).
    classes: ["pf1-lighting", "preset-editor", "pf1-lighting-rows"],
    window: {
      title: "PF1LIGHTING.Presets.Title",
      icon: "fa-solid fa-lightbulb",
      contentClasses: ["standard-form"],
      resizable: true,
    },
    position: { width: 520, height: "auto" },
    form: {
      handler: PresetEditor.#onSubmit,
      closeOnSubmit: true,
    },
    actions: {
      create: PresetEditor.#onCreate,
      duplicate: PresetEditor.#onDuplicate,
      remove: PresetEditor.#onRemove,
      reset: PresetEditor.#onReset,
      edit: PresetEditor.#onEdit,
    },
  };

  /** The working copy. Nothing here is stored until Save. */
  #working = foundry.utils.deepClone(presetTable());

  /** @type {string|null} */
  #current = Object.keys(presetTable())[0] ?? null;

  /* -------------------------------------------- */

  /** @override */
  async _renderHTML() {
    const keys = Object.keys(this.#working);
    if (this.#current && !keys.includes(this.#current)) this.#current = keys[0] ?? null;

    const options = keys.map((key) => ({ value: key, label: this.#working[key].label }));
    const preset = this.#current ? this.#working[this.#current] : null;

    return `
<div class="form-group">
  <label>${esc(t("Common.Preset"))}</label>
  <div class="form-fields">
    ${
      options.length
        ? select("__which", options, this.#current)
        : `<select name="__which" disabled><option>${esc(t("Presets.None"))}</option></select>`
    }
    <button type="button" class="icon" data-action="create"
            data-tooltip="${esc(t("Presets.Create"))}"><i class="fa-solid fa-plus"></i></button>
    <button type="button" class="icon" data-action="duplicate"
            data-tooltip="${esc(t("Presets.Duplicate"))}"
            ${preset ? "" : "disabled"}><i class="fa-solid fa-clone"></i></button>
    <button type="button" class="icon" data-action="remove"
            data-tooltip="${esc(t("Presets.Delete"))}"
            ${preset ? "" : "disabled"}><i class="fa-solid fa-trash"></i></button>
  </div>
  <p class="hint">${t("Presets.Which.Hint")}</p>
</div>

<hr>

${
  preset
    ? this.#pane(preset)
    : `<p class="notification info">${esc(t("Presets.NoneYet"))}</p>`
}

<footer class="form-footer">
  <button type="button" data-action="reset">
    <i class="fa-solid fa-rotate-left"></i> ${esc(t("Common.RestoreDefaults"))}</button>
  <button type="submit"><i class="fa-solid fa-save"></i> ${esc(t("Common.Save"))}</button>
</footer>`;
  }

  /* -------------------------------------------- */

  /** The pane for one preset: a name, and a button to the real light sheet. */
  #pane(preset) {
    return `
<div class="form-group">
  <label>${esc(t("Presets.Name"))}</label>
  <div class="form-fields">
    <input type="text" name="label" value="${esc(preset.label ?? "")}">
  </div>
</div>

<div class="form-group pf1-lighting-preset-edit">
  <div class="form-fields">
    <button type="button" data-action="edit">
      <i class="fa-solid fa-sliders"></i> ${esc(t("Presets.EditLight"))}</button>
  </div>
  <p class="hint">${t("Presets.EditHint")}</p>
</div>`;
  }


  /* -------------------------------------------- */

  /** @override */
  _replaceHTML(result, content) {
    content.innerHTML = result;
  }

  /**
   * One delegated listener, as a stable bound field removed before it is added: `_onRender` runs on
   * every render and `this.element` survives them.
   */
  #onChange = (event) => {
    const name = event.target?.name;
    if (!name) return;

    if (name === "__which") {
      this.#harvest();
      this.#current = event.target.value;
      this.render();
      return;
    }

    // The name field: harvest without re-rendering, or the input rebuilds under the cursor.
    this.#harvest();
  };

  /** @override */
  _onRender() {
    this.element.removeEventListener("change", this.#onChange);
    this.element.addEventListener("change", this.#onChange);
  }

  /* -------------------------------------------- */
  /*  Working copy                                */
  /* -------------------------------------------- */

  /** Read the name back into the working copy; the light sheet writes the rest via `onSave`. */
  #harvest() {
    if (!this.#current) return;
    const label = this.element.querySelector('[name="label"]')?.value?.trim();
    if (label) this.#working[this.#current].label = label;
  }

  /* -------------------------------------------- */
  /*  Actions                                     */
  /* -------------------------------------------- */

  /**
   * Open the real light sheet on the current preset. It writes back into the working copy, so
   * closing without Save still discards. Harvest first, or an unblurred name edit is lost.
   */
  static #onEdit() {
    if (!this.#current) return;
    this.#harvest();
    const key = this.#current;
    const preset = this.#working[key];
    editLight(preset, preset.label, (updated) => {
      this.#working[key] = updated;
      this.render();
    });
  }

  static #onCreate() {
    this.#harvest();
    const preset = blankPreset();
    const key = newKey(preset.label, this.#working);
    this.#working[key] = preset;
    this.#current = key;
    this.render();
  }

  static #onDuplicate() {
    this.#harvest();
    if (!this.#current) return;
    const source = this.#working[this.#current];
    const preset = foundry.utils.deepClone(source);
    preset.label = `${source.label} (copy)`;
    const key = newKey(preset.label, this.#working);
    this.#working[key] = preset;
    this.#current = key;
    this.render();
  }

  static async #onRemove() {
    if (!this.#current) return;
    const label = this.#working[this.#current]?.label ?? this.#current;
    const ok = await foundry.applications.api.DialogV2.confirm({
      window: { title: t("Presets.Remove.Title") },
      content: t("Presets.Remove.Body", { label: esc(label) }),
    });
    if (!ok) return;
    delete this.#working[this.#current];
    this.#current = Object.keys(this.#working)[0] ?? null;
    this.render();
  }

  static async #onReset() {
    const ok = await foundry.applications.api.DialogV2.confirm({
      window: { title: t("Presets.Reset.Title") },
      content: t("Presets.Reset.Body"),
    });
    if (!ok) return;
    await resetTable();
    this.#working = foundry.utils.deepClone(BUILT_IN);
    this.#current = Object.keys(this.#working)[0] ?? null;
    this.render();
  }

  /** Harvest the visible pane, then store the working copy. */
  static async #onSubmit() {
    this.#harvest();
    await setTable(this.#working);
    ui.notifications.info(t("Presets.Saved", { count: Object.keys(this.#working).length }));
  }
}

/* -------------------------------------------- */
/*  Registration                                */
/* -------------------------------------------- */

export function registerSettings() {
  game.settings.registerMenu(MODULE_ID, MENU_KEY, {
    name: "PF1LIGHTING.Menu.presetEditor.Name",
    label: "PF1LIGHTING.Menu.presetEditor.Label",
    hint: "PF1LIGHTING.Menu.presetEditor.Hint",
    icon: "fa-solid fa-lightbulb",
    type: PresetEditor,
    restricted: true,
  });
}

/** Open it from the console: `game.pf1Lighting.presets.edit()` */
export function open() {
  return new PresetEditor().render({ force: true });
}

/** Which table is in force, and whether it is this world's or the module's. */
export function status() {
  let stored = {};
  try {
    stored = game.settings.get(MODULE_ID, SETTING_TABLE) ?? {};
  } catch {
    /* settings not ready */
  }
  const live = presetTable();
  const report = {
    // `false` means the world has never saved the editor and tracks the module's built-ins.
    customised: Object.keys(stored).length > 0,
    count: Object.keys(live).length,
    presets: Object.entries(live).map(([key, preset]) => ({
      key,
      label: preset.label,
      kind: preset.negative ? "darkness" : "light",
    })),
  };
  console.error(`${MODULE_ID} | lighting presets`, report);
  return report;
}
