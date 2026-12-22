/**
 * A preset edited through Foundry's own `AmbientLightConfig`, on a document that is never saved.
 * The form is harvested on submit. DESIGN.md §10.2.2.
 *
 * Safe because core guards the unsaved document:
 * - No preview: built only when the document has a placeable (`sheets/ambient-light-config.mjs:104`).
 * - No write: `_processSubmitData` writes only for a document in its collection, and creates only
 *   with `canCreate`, which defaults to false (`api/document-sheet.mjs:51,455-463`).
 * - The document still needs an `_id`, or the sheet treats it as a preview.
 *
 * `renderAmbientLightConfig` fires for subclasses, so `ui/light-config.mjs` injects its fieldset
 * here unchanged.
 *
 * Any field not harvested is hidden. Placement fields (coordinates, elevation, v14's name, levels,
 * lock) belong to a placed light. Rotation, angle and walls stay: they describe the kind of light
 * (§12.8).
 */

import { MODULE_ID } from "../constants.mjs";
import { t } from "../i18n.mjs";

/**
 * Root-level fields, stored in a preset's `placement` bucket rather than `light`. `angle` is
 * `LightData` and rides in `light`; a token's light has no `walls` and takes rotation from the
 * token.
 */
export const PLACEMENT_FIELDS = Object.freeze(["rotation", "walls", "vision"]);

/** Selectors for every control the harvest does not read. */
const HIDDEN_FIELDS = [
  '[name="x"]',
  '[name="y"]',
  '[name="elevation"]',
  // v14 additions; meaningless for an unplaced preset.
  '[name="name"]',
  '[name="levels"]',
  '[name="locked"]',
];

/**
 * An unsaved `AmbientLightDocument` carrying a preset's values.
 *
 * @param {object} preset
 * @returns {AmbientLightDocument}
 */
function documentFor(preset) {
  const placement = preset.placement ?? {};
  return new CONFIG.AmbientLight.documentClass(
    {
      _id: foundry.utils.randomID(),
      x: 0,
      y: 0,
      elevation: 0,
      rotation: placement.rotation ?? 0,
      walls: placement.walls ?? true,
      vision: placement.vision ?? false,
      hidden: false,
      config: { ...(preset.light ?? {}), negative: preset.negative === true },
      flags: { [MODULE_ID]: { config: preset.config ?? {} } },
    },
    // A parent is required: `PlaceableObject` demands `isEmbedded`, and the sheet reads
    // `document.parent.grid.units` for its unit labels.
    { parent: canvas?.scene ?? game.scenes?.contents[0] ?? null }
  );
}

/* -------------------------------------------- */

const Base = foundry.applications.sheets.AmbientLightConfig;

export class PresetLightConfig extends Base {
  /**
   * @param {object} options
   * @param {object} options.preset - The working copy to edit
   * @param {string} options.label  - Shown in the window title, so the GM knows which one this is
   * @param {(preset: object) => void} options.onSave - Handed the harvested preset on submit
   * @param {string} [options.title] - Replaces the preset-editor window title
   * @param {string} [options.submitLabel] - Replaces the preset-editor submit label
   * @param {string[]} [options.hide] - Further selectors to hide, for a caller that harvests less
   */
  constructor({ preset, label, onSave, title, submitLabel, hide = [], ...options } = {}) {
    super({ ...options, document: documentFor(preset) });
    this.#preset = preset;
    this.#label = label;
    this.#onSave = onSave;
    this.#title = title;
    this.#submitLabel = submitLabel;
    this.#hide = hide;
  }

  #preset;
  #label;
  #onSave;
  #title;
  #submitLabel;
  #hide;

  static DEFAULT_OPTIONS = {
    // Fixed id: the inherited `{id}` keys by document id, a fresh `randomID()` per open, which
    // would leak one application per edit.
    id: "pf1-lighting-preset-light-config",
    classes: ["pf1-lighting-preset-light"],
    form: { closeOnSubmit: true },
  };

  /** @inheritDoc */
  get title() {
    return this.#title ?? t("Presets.EditTitle", { label: this.#label ?? "" });
  }

  /**
   * Always editable. The document is in no collection, so ownership cannot be derived
   * (`api/document-sheet.mjs:113-119`); the window is reachable only from a GM-only menu.
   */
  get isEditable() {
    return true;
  }

  /** @inheritDoc */
  async _onRender(context, options) {
    await super._onRender(context, options);

    for (const selector of [...HIDDEN_FIELDS, ...this.#hide]) {
      const field = this.element.querySelector(selector);
      // Hide the whole row, label included.
      field?.closest(".form-group")?.classList.add("pf1-lighting-off");
    }

    // Hide a fieldset left with only hidden rows and its legend.
    for (const fieldset of this.element.querySelectorAll("fieldset")) {
      const rows = [...fieldset.querySelectorAll(".form-group")];
      if (rows.length && rows.every((row) => row.classList.contains("pf1-lighting-off"))) {
        fieldset.classList.add("pf1-lighting-off");
      }
    }
  }

  /** @inheritDoc */
  async _prepareContext(options) {
    const context = await super._prepareContext(options);
    // Core labels the button CREATE for a document outside its collection; nothing is created.
    const submit = context.buttons?.find((button) => button.type === "submit");
    if (submit) submit.label = this.#submitLabel ?? t("Presets.SaveEdits");
    return context;
  }

  /**
   * Harvest the form into the preset instead of updating the document. `submitData` is already
   * validated against the schema by `_prepareSubmitData`.
   *
   * `super` is not called: it is a no-op today, and would start creating stray lights if core's
   * guards changed.
   */
  async _processSubmitData(event, form, submitData) {
    const config = submitData.config ?? {};

    // `negative` lives on the preset, not inside `light`.
    const negative = config.negative === true;
    delete config.negative;

    const placement = {};
    for (const key of PLACEMENT_FIELDS) {
      if (submitData[key] !== undefined) placement[key] = submitData[key];
    }

    // A darkness uses only its larger radius (`PointDarknessSource#_initialize`), so store it as dim.
    if (negative) {
      config.dim = Math.max(config.dim ?? 0, config.bright ?? 0);
      config.bright = 0;
    }

    this.#onSave?.({
      ...this.#preset,
      negative,
      light: config,
      placement,
      config: foundry.utils.getProperty(submitData, `flags.${MODULE_ID}.config`) ?? this.#preset.config ?? {},
    });
  }
}

/**
 * Open the sheet for one preset.
 *
 * @param {object} preset
 * @param {string} label
 * @param {(preset: object) => void} onSave
 * @returns {PresetLightConfig}
 */
export function edit(preset, label, onSave) {
  const app = new PresetLightConfig({ preset, label, onSave });
  app.render({ force: true });
  return app;
}
