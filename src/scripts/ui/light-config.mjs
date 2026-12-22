/**
 * The lighting controls, injected into the light and token config sheets. DESIGN.md §10.3.
 *
 * One fieldset in the Basic tab, after the radius fieldset, holding every control including the
 * two radii ("Dim Radius" is §3.2.1's increase band, not dim light).
 *
 * Native inputs (`config.bright`, `config.dim`, `config.negative`, `config.darkness.min/max`)
 * are moved into the fieldset, never copied: two fields with one name make `FormDataExtended`
 * return an array (`form-data-extended.mjs:176-183`). Their old rows are hidden, not removed.
 * Unnamed controls (`data-drives`) set those moved inputs or hidden carriers.
 *
 * Built as a synchronous string: `renderTemplate` is async and hook callbacks are not awaited.
 *
 * Light and darkness branches both render and swap by visibility: core re-renders only
 * `["animation", "advanced"]` on a `config.negative` change (`ambient-light-config.mjs:169`).
 * Hidden inputs still submit; each branch's flags are inert under the other.
 *
 * The activation range is a tier range (§10.4.1). It maps to bands (`darknessBand`), not paint
 * points, and the ends invert: the brightest tier drives `min`, the darkest `max`.
 */

import { MODULE_ID } from "../constants.mjs";
import { t } from "../i18n.mjs";
import { CUSTOM, GOVERNED, presetChoices, table as presetTable } from "../model/presets.mjs";
import {
  TIER,
  TIER_NAME,
  activationRange,
  tierFromDarkness,
  tierLabel,
} from "../model/tiers.mjs";
import { TABLE_CHANGED_HOOK } from "../render/levels.mjs";
import * as registry from "../model/registry.mjs";
import { isWriter } from "./scene-config.mjs";

/** De-dup marker. Per-feature, never a shared utility class. */
const MARKER = "pf1-lighting-config";

/** Applied to the core rows whose inputs were taken. */
const HIDDEN_ROW = "pf1-lighting-moved";

/** Flag path prefix. Identical on an AmbientLightDocument and a TokenDocument. */
const FLAG = `flags.${MODULE_ID}.config`;

/* -------------------------------------------- */
/*  Reading the current state                   */
/* -------------------------------------------- */

/**
 * The document whose flags the sheet is editing: `AmbientLightConfig`'s `_preview` clone (v14
 * deprecated `preview`), or the token sheets' `token`, which already resolves to the preview.
 */
function subject(app) {
  return app._preview ?? app.token ?? app.document ?? null;
}

/** Current module config, straight off the flags rather than through `getFlag`. */
function configOf(app) {
  const doc = subject(app);
  return doc?.flags?.[MODULE_ID]?.config ?? doc?._source?.flags?.[MODULE_ID]?.config ?? {};
}

/* -------------------------------------------- */
/*  Markup                                      */
/* -------------------------------------------- */

const esc = (value) =>
  String(value ?? "").replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]
  );

/**
 * A `<select>`. Numeric ones carry `data-dtype="Number"` so `FormDataExtended` casts them
 * (`form-data-extended.mjs:188`); a string tier would concatenate in `stepTier`.
 */
function select(name, options, value, { numeric = false, disabled = false, drives = "" } = {}) {
  const attrs = [
    name ? `name="${esc(name)}"` : "",
    drives ? `data-drives="${esc(drives)}"` : "",
    numeric ? 'data-dtype="Number"' : "",
    disabled ? "disabled" : "",
  ]
    .filter(Boolean)
    .join(" ");
  const body = options
    .map(
      (option) =>
        `<option value="${esc(option.value)}"${
          String(option.value) === String(value) ? " selected" : ""
        }>${esc(option.label)}</option>`
    )
    .join("");
  return `<select ${attrs}>${body}</select>`;
}

/** Functions, not constants: translations load after `init` (see `i18n.mjs`). */
const tierChoice = (tier) => ({ value: tier, label: tierLabel(tier) });

const tierChoices = () => [TIER.DIM, TIER.NORMAL, TIER.BRIGHT].map(tierChoice);

const floorChoices = () => [TIER.DARK, TIER.SUPERNATURAL_DARK].map(tierChoice);

/** Targets a darkness may clamp to. Stops at Dim: `clamp` only lowers. */
const clampChoices = () => [TIER.SUPERNATURAL_DARK, TIER.DARK, TIER.DIM].map(tierChoice);

/** `set` and `decrease` are `clamp` and `reduce`; the labels are the GM-facing names. */
const effectChoices = () => [
  { value: "reduce", label: t("LightConfig.Effects.reduce") },
  { value: "clamp", label: t("LightConfig.Effects.clamp") },
];

/**
 * Light or Darkness: the visible face of core's `config.negative` checkbox, matching the preset
 * editor. The checkbox still submits; see {@link wire}. Strings are kept per form in
 * `lang/en.json`, so each form reads whole to a translator.
 */
const kindChoices = () => [
  { value: "light", label: t("LightConfig.Kind.light") },
  { value: "darkness", label: t("LightConfig.Kind.darkness") },
];

/* -------------------------------------------- */
/*  Activation range (§10.4.1)                  */
/* -------------------------------------------- */

/** Scene light levels a light may be switched on at, brightest first (as `ui/scene-config`). */
const ACTIVATION_TIERS = [TIER.BRIGHT, TIER.NORMAL, TIER.DIM, TIER.DARK];

const activationChoices = () => ACTIVATION_TIERS.map(tierChoice);

/** Float tolerance: is the stored number still the one this control would write? */
const NEAR = 1e-6;

/** A tier range to the `darkness.min`/`max` pair. Shared with the preset table via `model/tiers`. */
const rangeFor = activationRange;

/** A stored tier, or null if it is not one this control can have written. */
const storedTier = (value) =>
  Number.isFinite(value) && ACTIVATION_TIERS.includes(value) ? value : null;

/**
 * The tier range a light is set to, and whether it was set through this control.
 *
 * Flags first, numbers as fallback (§10.5.1). A light never set here shows the nearest rungs and is
 * not written until a pick. `exact` reports whether the numbers sit on the band edges the
 * dropdowns show; the hint says so when they do not.
 */
function activationOf(config, minValue, maxValue) {
  const storedFrom = storedTier(config?.activeFrom);
  const storedTo = storedTier(config?.activeTo);
  const stored = storedFrom !== null || storedTo !== null;

  let from = storedFrom ?? tierFromDarkness(minValue);
  let to = storedTo ?? tierFromDarkness(maxValue);
  // Brightest carries the higher TIER value, so the valid relation is `from >= to`.
  if (from < to) [from, to] = [to, from];

  const want = rangeFor(from, to);
  const exact =
    Math.abs(minValue - want.min) <= NEAR && Math.abs(maxValue - want.max) <= NEAR;
  return { from, to, stored, exact };
}

/** Spell levels, with 0 named for what it means rather than numbered. */
function levelChoices(zeroLabel) {
  const out = [{ value: 0, label: t(`LightConfig.SpellLevel.${zeroLabel}`) }];
  for (let i = 1; i <= 9; i++) {
    out.push({ value: i, label: t("LightConfig.SpellLevel.Numbered", { n: i }) });
  }
  return out;
}

/**
 * The fieldset, with empty slots where the native inputs will be moved in.
 *
 * @param {object} config - Current module flags
 * @param {boolean} negative - Is this currently a darkness?
 * @param {?{from: number, to: number}} activation - Tier range, or null if this sheet has no
 *   `darkness.min`/`max` fields to drive (the token sheet does not)
 * @param {string} prefix - `config` or `light`, the sheet's own field-name prefix. Needed here
 *   only so the *Type* dropdown can name the checkbox it drives.
 */
function fieldset(config, negative, activation, prefix) {
  const magical = (config.kind ?? "mundane") === "magical";
  const transform = config.transform ?? {};
  const op = transform.op ?? "reduce";
  const emitTier = config.emitTier ?? TIER.NORMAL;

  return `
<!-- pf1-lighting-rows: shared layout scope (styles/config.css). MARKER: identity class. -->
<fieldset class="${MARKER} pf1-lighting-rows">
  <legend>${esc(t("LightConfig.Legend"))}</legend>

  <!-- kind and level ride hidden inputs set by the visible controls: one submitting field each. -->
  <input type="hidden" name="${FLAG}.kind" value="${magical ? "magical" : "mundane"}">
  <input type="hidden" name="${FLAG}.level" value="${esc(config.level ?? 0)}" data-dtype="Number">
  <!-- breaks() reads cancelsDarkness without checking kind (model/contest.mjs:235), so sync writes
       magical && checked here; a disabled checkbox would leave a stale true. -->
  <input type="hidden" name="${FLAG}.cancelsDarkness" data-dtype="Boolean"
         value="${magical && config.cancelsDarkness ? "true" : "false"}">

  <div class="form-group">
    <label>${esc(t("Common.Preset"))}</label>
    <div class="form-fields">
      ${select(`${FLAG}.preset`, presetChoices(), config.preset ?? CUSTOM)}
    </div>
    <p class="hint">${t("LightConfig.PresetHint")}</p>
  </div>

  <!-- Unnamed dropdown driving core's moved negative checkbox (see wire). -->
  <div class="form-group">
    <label>${esc(t("LightConfig.Source"))}</label>
    <div class="form-fields">
      ${select(null, kindChoices(), negative ? "darkness" : "light", {
        drives: `${prefix}.negative`,
      })}
    </div>
    <span data-slot="negative" hidden></span>
    <p class="hint">${t("LightConfig.SourceHint")}</p>
  </div>

  <div data-branch="light"${negative ? ' class="pf1-lighting-off"' : ""}>
    <div class="form-group">
      <label>${esc(t("LightConfig.Magical"))}</label>
      <div class="form-fields">
        <input type="checkbox" data-drives="${FLAG}.kind"${magical ? " checked" : ""}>
      </div>
      <p class="hint">${t("LightConfig.MagicalHint")}</p>
    </div>

    <!-- Hidden, not greyed, for a mundane light; both drive hidden inputs that always submit. -->
    <div data-needs="magical"${magical ? "" : ' class="pf1-lighting-off"'}>
      <div class="form-group">
        <label>${esc(t("Common.SpellLevel"))}</label>
        <div class="form-fields">
          ${select(null, levelChoices("Cantrip"), config.level ?? 0, {
            drives: `${FLAG}.level`,
          })}
        </div>
      </div>

      <div class="form-group">
        <label>${t("LightConfig.Daylight")}</label>
        <div class="form-fields">
          <input type="checkbox" data-drives="${FLAG}.cancelsDarkness"${
            config.cancelsDarkness ? " checked" : ""
          }>
        </div>
        <p class="hint">${t("LightConfig.DaylightHint")}</p>
      </div>
    </div>

    <div class="form-group slim">
      <label>${esc(t("LightConfig.Brightness"))}</label>
      <div class="form-fields">
        <label>${esc(t("Common.Level"))}</label>
        ${select(`${FLAG}.emitTier`, tierChoices(), emitTier, { numeric: true })}
        <label>${esc(t("Common.Radius"))}</label>
        <span data-slot="bright"></span>
      </div>
      <p class="hint">${t("LightConfig.BrightnessHint")}</p>
    </div>

    <div class="form-group slim">
      <label>${esc(t("LightConfig.Increase"))}</label>
      <div class="form-fields">
        <label>${esc(t("Common.Radius"))}</label>
        <span data-slot="dim"></span>
        <label>${esc(t("LightConfig.Steps"))}</label>
        <input type="number" name="${FLAG}.steps" value="${esc(config.steps ?? 1)}"
               min="0" max="4" step="1">
        <!-- Forced break, so the Max label stays with its dropdown. -->
        <span class="pf1-lighting-break"></span>
        <label>${esc(t("LightConfig.Max"))}</label>
        ${select(`${FLAG}.cap`, tierChoices(), config.cap ?? emitTier, { numeric: true })}
      </div>
      <p class="hint">${t("LightConfig.IncreaseHint")}</p>
    </div>
  </div>

  <div data-branch="darkness"${negative ? "" : ' class="pf1-lighting-off"'}>
    <div class="form-group">
      <label>${esc(t("Common.SpellLevel"))}</label>
      <div class="form-fields">
        ${select(null, levelChoices("Mundane"), config.level ?? 2, {
          drives: `${FLAG}.level`,
        })}
      </div>
      <p class="hint">${t("LightConfig.DarkLevelHint")}</p>
    </div>

    <!-- Effect owns the radius and floor. The radius is the moved native input,
         found by [data-slot="dim-dark"]. -->
    <div class="form-group slim">
      <label>${esc(t("LightConfig.Effect"))}</label>
      <div class="form-fields">
        ${select(`${FLAG}.transform.op`, effectChoices(), op)}
        <span data-effect="reduce"${op === "reduce" ? "" : ' class="pf1-lighting-off"'}>
          <input type="number" name="${FLAG}.transform.steps"
                 value="${esc(transform.steps ?? 1)}" min="1" max="4" step="1">
        </span>
        <span data-effect="clamp"${op === "clamp" ? "" : ' class="pf1-lighting-off"'}>
          ${select(`${FLAG}.transform.max`, clampChoices(), transform.max ?? TIER.DARK, {
            numeric: true,
          })}
        </span>

        <span class="pf1-lighting-break"></span>

        <span data-effect="reduce"${op === "reduce" ? "" : ' class="pf1-lighting-off"'}>
          <label>${esc(t("LightConfig.Floor"))}</label>
          ${select(`${FLAG}.floor`, floorChoices(), config.floor ?? TIER.DARK, { numeric: true })}
        </span>
        <label>${esc(t("Common.Radius"))}</label>
        <span data-slot="dim-dark"></span>
      </div>
      <p class="hint">${t("LightConfig.EffectHint")}</p>
    </div>
  </div>
${activation ? activationGroup(activation) : ""}
</fieldset>`;
}

/**
 * The activation range, in tiers. DESIGN.md §10.4.1.
 *
 * Outside both branches: Foundry gates a darkness on the same field (`light.mjs:148-159`). The
 * hidden slots sit outside `.form-fields`, whose `span[data-slot]` rule (`display: contents`)
 * would override `hidden`.
 */
function activationGroup({ from, to, stored, exact }) {
  // Disabled (so not submitted) until a dropdown moves; `syncActivation` enables them (§10.5.1).
  const off = stored ? "" : " disabled";
  return `
  <div class="form-group slim">
    <label>${esc(t("LightConfig.Activation.Label"))}</label>
    <div class="form-fields">
      ${select(null, activationChoices(), from, { drives: `${FLAG}.activeFrom` })}
      <label>${esc(t("LightConfig.Activation.DownTo"))}</label>
      ${select(null, activationChoices(), to, { drives: `${FLAG}.activeTo` })}
    </div>
    <span data-slot="darkness-min" hidden></span>
    <span data-slot="darkness-max" hidden></span>
    <input type="hidden" name="${FLAG}.activeFrom" value="${from}" data-dtype="Number"${off}>
    <input type="hidden" name="${FLAG}.activeTo" value="${to}" data-dtype="Number"${off}>
    <p class="hint">${t("LightConfig.Activation.Hint")}${
      // Only for a light this control has never owned; a stored range is snapped by `sync`.
      stored || exact ? "" : t("LightConfig.Activation.HandSet")
    }</p>
  </div>`;
}

/* -------------------------------------------- */
/*  Injection                                   */
/* -------------------------------------------- */

/** The one field every version of this sheet has, and the anchor for everything else. */
const anchorFor = (root, prefix) => root.querySelector(`[name="${prefix}.dim"]`);

function rowOf(input) {
  return input?.closest(".form-group") ?? null;
}

/** Move a native input into a fieldset slot and hide (not remove) the row it came from. */
function relocate(root, name, slot) {
  const input = root.querySelector(`[name="${name}"]`);
  if (!input || !slot) return false;
  const row = rowOf(input);
  slot.replaceChildren(input);
  if (row) row.classList.add(HIDDEN_ROW);
  return true;
}

/** Toggle a group by class: `hidden` loses to the sheet's own `display` rules. */
function show(node, visible) {
  if (node) node.classList.toggle("pf1-lighting-off", !visible);
}

/**
 * Reflect the current form state: which branch, which fields are live, what the hidden fields
 * carry. Idempotent and cheap, so it runs after every change.
 */
function sync(root, prefix, changed) {
  const fieldsetEl = root.querySelector(`.${MARKER}`);
  if (!fieldsetEl) return;

  syncActivation(fieldsetEl, prefix, changed);

  const negative = root.querySelector(`[name="${prefix}.negative"]`)?.checked === true;
  // The checkbox is the truth; the dropdown is written from it.
  const typeSelect = fieldsetEl.querySelector(`select[data-drives="${prefix}.negative"]`);
  if (typeSelect) typeSelect.value = negative ? "darkness" : "light";

  const lightBranch = fieldsetEl.querySelector('[data-branch="light"]');
  const darkBranch = fieldsetEl.querySelector('[data-branch="darkness"]');
  show(lightBranch, !negative);
  show(darkBranch, negative);
  syncRadii(fieldsetEl, prefix, negative);

  // `level` and `cancelsDarkness` are hidden for a mundane light; neither control has a `name`.
  const magical = fieldsetEl.querySelector(`[data-drives="${FLAG}.kind"]`)?.checked === true;
  setHidden(fieldsetEl, `${FLAG}.kind`, magical ? "magical" : "mundane");
  for (const group of fieldsetEl.querySelectorAll('[data-needs="magical"]')) {
    show(group, magical);
  }

  // `&& magical`: see the markup note on `cancelsDarkness`.
  const daylight =
    magical &&
    fieldsetEl.querySelector(`[data-drives="${FLAG}.cancelsDarkness"]`)?.checked === true;
  setHidden(fieldsetEl, `${FLAG}.cancelsDarkness`, daylight ? "true" : "false");

  // The visible branch's select owns `level`; the other is kept in step.
  const owner = (negative ? darkBranch : lightBranch)?.querySelector(
    `[data-drives="${FLAG}.level"]`
  );
  if (owner) {
    setHidden(fieldsetEl, `${FLAG}.level`, owner.value);
    for (const driver of fieldsetEl.querySelectorAll(`[data-drives="${FLAG}.level"]`)) {
      if (driver !== owner) driver.value = owner.value;
    }
  }

  // The suppressor half: `reduce` takes steps and a floor, `clamp` takes a target level.
  const op = fieldsetEl.querySelector(`[name="${FLAG}.transform.op"]`)?.value ?? "reduce";
  for (const node of fieldsetEl.querySelectorAll("[data-effect]")) {
    show(node, node.dataset.effect === op);
  }

  // Under `clamp` the floor must equal the target: `applyTransform` ignores `floor` but
  // `resolveTier` still applies it (§10.4).
  if (op === "clamp") {
    const max = fieldsetEl.querySelector(`[name="${FLAG}.transform.max"]`)?.value;
    const floor = fieldsetEl.querySelector(`[name="${FLAG}.floor"]`);
    if (floor && max !== undefined) floor.value = max;
  }
}

/**
 * Drive `darkness.min`/`max` from the two tier dropdowns, on change rather than submit, so core's
 * live preview sees the numbers (`ambient-light-config.mjs:163-169`).
 *
 * Keeps `from >= to` (brightest is the higher TIER), adjusting the other select:
 * `LightData` rejects `max < min` (`common/data/data.mjs:68`).
 */
function syncActivation(fieldsetEl, prefix, changed) {
  const fromSel = fieldsetEl.querySelector(`[data-drives="${FLAG}.activeFrom"]`);
  const toSel = fieldsetEl.querySelector(`[data-drives="${FLAG}.activeTo"]`);
  if (!fromSel || !toSel) return;

  // Moving either dropdown adopts the control; from then on the numbers follow it.
  if (changed === fromSel || changed === toSel) fieldsetEl.dataset.activation = "set";
  if (fieldsetEl.dataset.activation !== "set") return;

  let from = Number(fromSel.value);
  let to = Number(toSel.value);
  if (from < to) {
    if (changed === toSel) from = to;
    else to = from;
    fromSel.value = from;
    toSel.value = to;
  }

  const write = (name, value) => {
    const input = fieldsetEl.querySelector(`[name="${name}"]`);
    if (!input) return;
    input.disabled = false;
    input.value = value;
  };
  write(`${FLAG}.activeFrom`, from);
  write(`${FLAG}.activeTo`, to);

  const { min, max } = rangeFor(from, to);
  write(`${prefix}.darkness.min`, min);
  write(`${prefix}.darkness.max`, max);
}

/**
 * Put the outer-radius input in the visible branch, and for a darkness clamp `bright` down to it.
 *
 * A darkness uses `max(dim, bright)` as its one radius (`point-darkness-source.mjs:117`), so a
 * light authored `{bright: 60, dim: 0}` would otherwise become a 60-foot darkness over a Radius
 * field reading 0. Only clamps when `bright` exceeds `dim`, so a round trip keeps both radii.
 */
function syncRadii(fieldsetEl, prefix, negative) {
  const dim = fieldsetEl.querySelector(`[name="${prefix}.dim"]`);
  const slot = fieldsetEl.querySelector(
    negative ? '[data-slot="dim-dark"]' : '[data-slot="dim"]'
  );
  if (dim && slot && dim.parentElement !== slot) slot.replaceChildren(dim);
  if (!negative) return;

  const bright = fieldsetEl.querySelector(`[name="${prefix}.bright"]`);
  if (!bright || !dim) return;
  const outer = Number(dim.value);
  if (Number.isFinite(outer) && Number(bright.value) > outer) bright.value = outer;
}

/** Write a value into one of the fieldset's hidden carriers. */
function setHidden(fieldsetEl, name, value) {
  const field = fieldsetEl.querySelector(`input[type="hidden"][name="${name}"]`);
  if (field) field.value = value;
}

/** Write a preset's values into the form. */
function fill(root, name, prefix) {
  const preset = presetTable()[name];
  if (!preset) return;

  const put = (fieldName, value) => {
    for (const field of root.querySelectorAll(`[name="${fieldName}"]`)) {
      if (field.type === "checkbox") field.checked = !!value;
      else field.value = value;
    }
  };

  for (const [key, value] of Object.entries(preset.config)) {
    // `transform` is nested; the form carries its parts as separate fields.
    if (value && typeof value === "object") {
      for (const [inner, innerValue] of Object.entries(value)) {
        put(`${FLAG}.${key}.${inner}`, innerValue);
      }
      continue;
    }
    put(`${FLAG}.${key}`, value);
  }

  // Driven controls have no `name`; set them too, or the next `sync` undoes the preset.
  const magical = preset.config.kind === "magical";
  for (const driver of root.querySelectorAll(`[data-drives="${FLAG}.kind"]`)) {
    driver.checked = magical;
  }
  for (const driver of root.querySelectorAll(`[data-drives="${FLAG}.level"]`)) {
    driver.value = preset.config.level ?? 0;
  }
  for (const driver of root.querySelectorAll(`[data-drives="${FLAG}.cancelsDarkness"]`)) {
    driver.checked = !!preset.config.cancelsDarkness;
  }
  // Activation range: set the dropdowns `syncActivation` reads (no shipped preset has one).
  for (const key of ["activeFrom", "activeTo"]) {
    if (preset.config[key] === undefined) continue;
    for (const driver of root.querySelectorAll(`[data-drives="${FLAG}.${key}"]`)) {
      driver.value = preset.config[key];
    }
    // Choosing the preset adopts the range, enabling the carriers.
    const fieldsetEl = root.querySelector(`.${MARKER}`);
    if (fieldsetEl) fieldsetEl.dataset.activation = "set";
  }

  // Radii are written but not governed (§10.2 `GOVERNED`): resizing a torch keeps it a torch.
  if (preset.light) {
    for (const [key, value] of Object.entries(preset.light)) put(`${prefix}.${key}`, value);
  }
  put(`${prefix}.negative`, preset.negative);
}

/**
 * Wire the fieldset: one delegated listener. Changes are re-dispatched so core's `_onChangeForm`
 * previews them like hand edits.
 */
function wire(root, prefix) {
  const fieldsetEl = root.querySelector(`.${MARKER}`);
  if (!fieldsetEl) return;

  fieldsetEl.addEventListener("change", (event) => {
    const target = event.target;
    if (!target?.name && !target?.dataset?.drives) return;

    if (target.name === `${FLAG}.preset`) {
      if (target.value !== CUSTOM) {
        fill(root, target.value, prefix);
        sync(root, prefix);
        // Dispatch from the `negative` checkbox: core tests that name to re-render parts.
        const negative = root.querySelector(`[name="${prefix}.negative"]`);
        negative?.dispatchEvent(new Event("change", { bubbles: true }));
      }
      return;
    }

    // The Type dropdown sets the checkbox and dispatches from it, the name core tests
    // (`ambient-light-config.mjs:169`). The re-entered event drives `sync`.
    if (target.dataset?.drives === `${prefix}.negative`) {
      const box = root.querySelector(`[name="${prefix}.negative"]`);
      if (box) {
        box.checked = target.value === "darkness";
        box.dispatchEvent(new Event("change", { bubbles: true }));
      }
      return;
    }

    // Any governed field, driven controls included, flips the preset to Custom (§10.2).
    const drives = target.dataset?.drives ?? "";
    const governed = GOVERNED.some((key) => {
      const path = `${FLAG}.${key}`;
      return (
        drives === path ||
        target.name === path ||
        target.name?.startsWith(`${path}.`)
      );
    });
    if (governed) {
      const preset = fieldsetEl.querySelector(`[name="${FLAG}.preset"]`);
      if (preset) preset.value = CUSTOM;
    }

    // Activation is not governed: when a light is lit is not what kind it is.
    sync(root, prefix, target);
  });

  // The moved `negative` checkbox bubbles through this same listener.
}

/** Build and insert the fieldset. Idempotent. */
function inject(app, element, prefix) {
  const root = element instanceof HTMLElement ? element : element?.[0];
  if (!root) return;
  // Partial re-renders leave the fieldset; a full render replaces it.
  if (root.querySelector(`.${MARKER}`)) {
    sync(root, prefix);
    return;
  }

  const anchor = anchorFor(root, prefix);
  const host = anchor?.closest("fieldset");
  if (!host) return;

  const config = configOf(app);
  const negative = root.querySelector(`[name="${prefix}.negative"]`)?.checked === true;

  // Only where core drew the fields: the token sheet has no activation range.
  const minInput = root.querySelector(`[name="${prefix}.darkness.min"]`);
  const maxInput = root.querySelector(`[name="${prefix}.darkness.max"]`);
  // Empty means the field's initial; `"0" || 1` would turn a real 0 into 1.
  const numberOr = (input, fallback) => {
    const n = Number(input.value);
    return input.value === "" || !Number.isFinite(n) ? fallback : n;
  };
  const activation =
    minInput && maxInput
      ? activationOf(config, numberOr(minInput, 0), numberOr(maxInput, 1))
      : null;

  host.insertAdjacentHTML("afterend", fieldset(config, negative, activation, prefix));

  const fieldsetEl = root.querySelector(`.${MARKER}`);
  relocate(root, `${prefix}.bright`, fieldsetEl.querySelector('[data-slot="bright"]'));
  relocate(root, `${prefix}.dim`, fieldsetEl.querySelector('[data-slot="dim"]'));
  // Hidden but still submitted; it decides which branch shows.
  relocate(root, `${prefix}.negative`, fieldsetEl.querySelector('[data-slot="negative"]'));
  if (activation) {
    // Both share one core row.
    relocate(root, `${prefix}.darkness.min`, fieldsetEl.querySelector('[data-slot="darkness-min"]'));
    relocate(root, `${prefix}.darkness.max`, fieldsetEl.querySelector('[data-slot="darkness-max"]'));
    // Keep a stored range in step, snapping one left stale by a tier-table change.
    if (activation.stored) fieldsetEl.dataset.activation = "set";
  }

  wire(root, prefix);
  sync(root, prefix);
}

/* -------------------------------------------- */
/*  Keeping lights in step with the table       */
/* -------------------------------------------- */

/**
 * Rewrite `darkness.min`/`max` on every light carrying an activation tier, as §10.5.1 does for
 * scenes. Lights with no flag are skipped. Active GM only (`isWriter`).
 *
 * @param {Scene[]} scenes
 * @returns {Promise<{updated: number, checked: number}>}
 */
export async function syncLights(scenes) {
  const report = { updated: 0, checked: 0 };
  if (!isWriter()) return report;

  for (const scene of scenes ?? []) {
    const updates = [];
    for (const light of scene.lights ?? []) {
      const config = light.flags?.[MODULE_ID]?.config;
      const from = storedTier(config?.activeFrom);
      const to = storedTier(config?.activeTo);
      if (from === null || to === null) continue;
      report.checked++;

      const { min, max } = rangeFor(Math.max(from, to), Math.min(from, to));
      const current = light.config?.darkness ?? {};
      if (
        Math.abs((current.min ?? 0) - min) <= NEAR &&
        Math.abs((current.max ?? 1) - max) <= NEAR
      ) {
        continue;
      }
      updates.push({ _id: light.id, "config.darkness.min": min, "config.darkness.max": max });
    }
    if (updates.length) {
      await scene.updateEmbeddedDocuments("AmbientLight", updates);
      report.updated += updates.length;
    }
  }
  return report;
}

/** Every light in the world that has been given an activation range. */
export const syncAllLights = () => syncLights(game.scenes?.contents ?? []);

/** Debug readout: which lights carry an activation range, and whether their numbers match it. */
export function status() {
  const rows = [];
  for (const scene of game.scenes?.contents ?? []) {
    for (const light of scene.lights ?? []) {
      const config = light.flags?.[MODULE_ID]?.config;
      const from = storedTier(config?.activeFrom);
      const to = storedTier(config?.activeTo);
      if (from === null || to === null) continue;
      const want = rangeFor(Math.max(from, to), Math.min(from, to));
      const current = light.config?.darkness ?? {};
      rows.push({
        scene: scene.name,
        id: light.id,
        range: `${TIER_NAME[from]} → ${TIER_NAME[to]}`,
        stored: [+(current.min ?? 0).toFixed(4), +(current.max ?? 1).toFixed(4)],
        shouldBe: [+want.min.toFixed(4), +want.max.toFixed(4)],
        matches:
          Math.abs((current.min ?? 0) - want.min) <= NEAR &&
          Math.abs((current.max ?? 1) - want.max) <= NEAR,
      });
    }
  }
  const report = { writer: isWriter(), withRange: rows.length, lights: rows };
  console.error(`${MODULE_ID} | light activation ranges`, report);
  return report;
}

/* -------------------------------------------- */

/**
 * The light palette (decision LT-5): no fieldset, since it edits many lights at once, and its
 * activation range hidden while a selected light carries a tier range ({@link syncLights} would
 * overwrite it). Core re-renders the palette on selection change.
 */
function paletteHide(app, element) {
  const tiered = (app.controlled ?? []).some((light) => {
    const config = light.flags?.[MODULE_ID]?.config;
    return storedTier(config?.activeFrom) !== null && storedTier(config?.activeTo) !== null;
  });
  if (!tiered) return;
  const root = element instanceof HTMLElement ? element : element?.[0];
  const row = root?.querySelector('[name="config.darkness.min"]')?.closest(".form-group");
  if (row) row.hidden = true;
}

export function registerHooks() {
  Hooks.on("renderAmbientLightConfig", (app, element) => {
    try {
      if (app.options.id === "ambient-light-palette") return paletteHide(app, element);
      inject(app, element, "config");
    } catch (error) {
      console.error(`${MODULE_ID} | light config injection failed`, error);
    }
  });

  // Fires for both `TokenConfig` and `PrototypeTokenConfig` (`api/application.mjs:1226-1232`).
  Hooks.on("renderTokenApplication", (app, element) => {
    try {
      inject(app, element, "light");
    } catch (error) {
      console.error(`${MODULE_ID} | token light config injection failed`, error);
    }
  });

  // The model ignores previews (`model/registry.mjs:190`), and a flag-only update fires no
  // `refreshAmbientLight`, so invalidate on close.
  Hooks.on("closeAmbientLightConfig", () => registry.invalidate());
  Hooks.on("closeTokenApplication", () => registry.invalidate());

  // Tier table changed: re-sync every light, plus the drawn scene on `canvasReady` (§10.5.1).
  Hooks.on(TABLE_CHANGED_HOOK, () => {
    syncAllLights().then((report) => {
      if (report.updated) {
        console.error(`${MODULE_ID} | light activation ranges re-synced`, report);
      }
    });
  });
  Hooks.on("canvasReady", () => {
    if (canvas?.scene) syncLights([canvas.scene]);
  });
}
