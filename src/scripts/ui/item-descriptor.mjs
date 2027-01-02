/**
 * The light descriptor's section on the PF1 item sheet, in the Advanced part. DESIGN.md §12.7,
 * §12.13 step 8.
 *
 * Placed through the shared kit's `registerSheetSection`, which re-inserts it after every rebuild of
 * the part. The de-dup class is this feature's own, and every selector is scoped (module CSS is
 * unlayered and outranks core's).
 *
 * No trigger control: the trigger comes from the item type (`model/descriptor.triggerFor`).
 *
 * Controls carry `data-emits`, not `name`, so the sheet's form never submits them; the section saves
 * the whole descriptor itself, and an unconfigured item is written only once its box is ticked.
 */

import { MODULE_ID } from "../constants.mjs";
import { makeCollapsible } from "../../common/sheet/collapse.mjs";
import { registerSheetSection } from "../../common/sheet/inject.mjs";
import { t } from "../i18n.mjs";
import { CUSTOM, presetChoices, table as presetTable } from "../model/presets.mjs";
import * as descriptor from "../model/descriptor.mjs";
import { table as lightItemTable } from "../model/light-items.mjs";
import * as lightItems from "../model/light-items.mjs";
import { clock } from "./duration.mjs";
import { PresetLightConfig } from "./preset-light-config.mjs";

/** De-dup marker. Per-feature, never a shared class. */
const MARKER = "pf1-lighting-emits";

const esc = (value) =>
  String(value ?? "").replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]
  );

/**
 * Suggestions for the fuel field, which must match an item name exactly: the item's own name, then
 * fuels the light-source table already uses, then the actor's physical items.
 */
function fuelSuggestions(item) {
  const names = new Set();
  if (item?.name) names.add(item.name);
  for (const entry of Object.values(lightItemTable())) {
    if (entry?.fuel?.item) names.add(entry.fuel.item);
  }
  for (const sibling of item?.actor?.items ?? []) {
    if (sibling.isPhysical && sibling.name) names.add(sibling.name);
  }
  return [...names];
}

/* -------------------------------------------- */
/*  Markup                                      */
/* -------------------------------------------- */

function presetOptions(selected) {
  // Custom last: a new descriptor takes the first option, and an unsaved custom light emits nothing.
  // §12.7.1
  const choices = presetChoices();
  const custom = choices.filter((choice) => choice.value === CUSTOM);
  return [...choices.filter((choice) => choice.value !== CUSTOM), ...custom]
    .map(
      (choice) =>
        `<option value="${esc(choice.value)}"${choice.value === selected ? " selected" : ""}>${esc(choice.label)}</option>`
    )
    .join("");
}

/** Collapsed-header badge: the preset name (**Light · Torch**), not a count. */
function badgeFor(stored) {
  if (stored?.enabled !== true || !stored.preset) return "";
  return presetChoices().find((choice) => choice.value === stored.preset)?.label ?? stored.preset;
}

function section(item, { trigger, stored, editable }) {
  const lit = trigger === descriptor.TRIGGER.LIT;
  const enabled = stored?.enabled === true;
  const disabled = editable ? "" : " disabled";
  const listId = `${MARKER}-fuel-${item.id ?? "new"}`;
  const badge = badgeFor(stored);
  const unset = stored?.preset === CUSTOM && !descriptor.customOf(item);

  const fuelRow = lit
    ? `
    <div class="form-group ${MARKER}-row">
      <label>${esc(t("Emits.Fuel"))}</label>
      <div class="form-fields">
        <input type="text" data-emits="fuel.item"
               value="${esc(stored?.fuel?.item ?? "")}" list="${esc(listId)}" autocomplete="off"
               placeholder="${esc(t("Emits.FuelNone"))}"${disabled}>
        <input type="number" data-emits="fuel.hours"
               value="${stored?.fuel?.hours ?? ""}" min="0" step="0.25"
               placeholder="${esc(t("Emits.FuelHours"))}"${disabled}>
      </div>
      <datalist id="${esc(listId)}">
        ${fuelSuggestions(item).map((name) => `<option value="${esc(name)}"></option>`).join("")}
      </datalist>
      <p class="notes">${esc(t("Emits.FuelHint"))}</p>
    </div>`
    : "";

  // Outside the rows that hide while the item's own light is off: a table lantern holds fuel too.
  const fuel = lit ? lightItems.fuelOf(item) : null;
  const inFuel = (key, value) =>
    `<input type="number" data-fuel-left="${key}" value="${value}" min="0" step="1"
            data-tooltip="${esc(t({ h: "Emits.FuelHours", m: "Emits.FuelMinutes", s: "Emits.FuelSeconds" }[key]))}">`;
  const leftRow = !fuel
    ? ""
    : `
    <div class="form-group">
      <label>${esc(t("Emits.FuelLeft"))}</label>
      <div class="form-fields ${MARKER}-left">
        ${
          editable && game.user.isGM
            ? `${inFuel("h", Math.floor(fuel.left / 3600))}<span>${esc(t("Emits.FuelH"))}</span>
               ${inFuel("m", Math.floor((fuel.left % 3600) / 60))}<span>${esc(t("Emits.FuelM"))}</span>
               ${inFuel("s", Math.floor(fuel.left % 60))}<span>${esc(t("Emits.FuelS"))}</span>`
            : `<span>${esc(fuel.left > 0 ? clock(fuel.left, Infinity) : t("Fuel.EmptyTag"))}</span>`
        }
        <span class="${MARKER}-of">${esc(t("Emits.FuelOf", { time: clock(fuel.unit) }))}</span>
      </div>
    </div>`;

  // Header is the disclosure control, with the token HUD's bulb icon. `p.notes` is PF1's own hint
  // class, to match the sheet.
  return `
<div class="${MARKER}${enabled ? "" : ` ${MARKER}-off`}">
  <h3 class="form-header ${MARKER}-header">
    <i class="fa-solid fa-lightbulb" inert></i> ${esc(t("Emits.Header"))}
    <span class="${MARKER}-badge"${badge ? "" : ' style="display:none"'}>${esc(badge)}</span>
  </h3>

  <div class="${MARKER}-body">
    <div class="form-group">
      <label class="checkbox">
        <input type="checkbox" data-emits="enabled"
               ${enabled ? "checked" : ""}${disabled}> ${esc(t("Emits.Enabled"))}
      </label>
      <p class="notes">${esc(t(lit ? "Emits.LitHint" : "Emits.ActiveHint"))}</p>
    </div>

    <div class="form-group ${MARKER}-row">
      <label>${esc(t("Emits.Preset"))}</label>
      <div class="form-fields">
        <select data-emits="preset"${disabled}>
          ${presetOptions(stored?.preset ?? null)}
        </select>
        <button type="button" class="${MARKER}-edit" data-tooltip="${esc(t("Emits.Customize"))}"
                aria-label="${esc(t("Emits.Customize"))}"${disabled}>
          <i class="fa-solid fa-pen-to-square" inert></i>
        </button>
      </div>
      <p class="notes">${esc(t("Emits.PresetHint"))}</p>
      <p class="notes ${MARKER}-unset"${unset ? "" : ' style="display:none"'}>${esc(t("Emits.CustomUnset"))}</p>
    </div>
    ${fuelRow}
    ${leftRow}
  </div>
</div>`;
}

/* -------------------------------------------- */
/*  Custom light (§12.7.1)                      */
/* -------------------------------------------- */

/** Root fields the companion source sets for itself (`model/companion.mjs`), so nothing harvests. */
const ITEM_HIDDEN_FIELDS = ['[name="rotation"]', '[name="walls"]', '[name="vision"]', '[name="hidden"]'];

/** What the editor opens on: the saved custom light under Custom, otherwise the selected preset. */
function seedFor(item, selected) {
  if (selected === CUSTOM) return descriptor.customOf(item) ?? { light: {}, config: {} };
  const preset = presetTable()[selected];
  return preset ? foundry.utils.deepClone(preset) : { light: {}, config: {} };
}

/**
 * Open the light sheet for this item's custom light.
 *
 * Saving selects Custom. `_replace` swaps the stored light whole, so a field the sheet no longer
 * submits cannot survive from an earlier save.
 */
function editCustom(item, trigger, selected) {
  const id = `${MARKER}-config-${item.uuid.replace(/\./g, "-")}`;
  const open = foundry.applications.instances.get(id);
  if (open) return open.bringToFront();

  const path = `flags.${MODULE_ID}.${descriptor.EMITS_FLAG}`;
  const app = new PresetLightConfig({
    id,
    preset: seedFor(item, selected),
    label: item.name,
    title: t("Emits.EditTitle", { name: item.name }),
    submitLabel: t("Emits.SaveLight"),
    hide: ITEM_HIDDEN_FIELDS,
    onSave: ({ negative, light, config }) =>
      item
        .update({
          [`${path}.enabled`]: true,
          [`${path}.trigger`]: trigger,
          [`${path}.preset`]: CUSTOM,
          [`${path}.${descriptor.CUSTOM_KEY}`]: _replace({ negative, light, config }),
        })
        .catch((error) => console.error(`${MODULE_ID} | custom item light save failed`, error)),
  });
  app.render({ force: true });
  return app;
}

/* -------------------------------------------- */
/*  Injection                                   */
/* -------------------------------------------- */

/** Read the section's controls into one descriptor. */
function collect(container, trigger) {
  const value = (key) => container.querySelector(`[data-emits="${key}"]`);
  const out = {
    enabled: value("enabled")?.checked === true,
    preset: value("preset")?.value ?? "",
    trigger,
  };
  const fuelItem = value("fuel.item");
  if (fuelItem) {
    const hours = Number(value("fuel.hours")?.value);
    out.fuel = {
      item: String(fuelItem.value ?? "").trim(),
      hours: value("fuel.hours")?.value === "" || !Number.isFinite(hours) ? null : hours,
    };
  }
  return out;
}

/**
 * Wire one placed section. The kit stops change events at the section root, so this saves the
 * whole descriptor itself, with `render: false` to keep focus in the fuel field.
 */
function activate(app, container, { editable }) {
  const item = app.document;
  const trigger = descriptor.triggerFor(item);
  const path = `flags.${MODULE_ID}.${descriptor.EMITS_FLAG}`;

  // Dependent rows and the badge follow the controls at once, without waiting for a save.
  const enabledBox = container.querySelector('[data-emits="enabled"]');
  const presetSelect = container.querySelector('[data-emits="preset"]');
  const badgeEl = container.querySelector(`.${MARKER}-badge`);
  const unsetEl = container.querySelector(`.${MARKER}-unset`);
  const hasCustom = !!descriptor.customOf(item);

  const refresh = () => {
    const on = enabledBox?.checked === true;
    container.classList.toggle(`${MARKER}-off`, !on);
    if (unsetEl) unsetEl.style.display = presetSelect?.value === CUSTOM && !hasCustom ? "" : "none";
    if (!badgeEl) return;
    const label = on ? (presetSelect?.selectedOptions?.[0]?.textContent ?? "") : "";
    badgeEl.textContent = label;
    badgeEl.style.display = label ? "" : "none";
  };

  container.addEventListener("change", (event) => {
    if (!event.target.closest("[data-emits]")) return;
    refresh();
    if (!editable) return;
    const next = collect(container, trigger);
    // An unconfigured item gets no descriptor until its box is ticked.
    if (!next.enabled && !descriptor.raw(item)) return;
    item
      .update({ [path]: next }, { render: false })
      .catch((error) => console.error(`${MODULE_ID} | item light save failed`, error));
  });

  container.addEventListener("change", (event) => {
    if (!editable || !event.target.closest("[data-fuel-left]")) return;
    const read = (key) => Math.max(0, Number(container.querySelector(`[data-fuel-left="${key}"]`)?.value) || 0);
    Promise.resolve(lightItems.setFuelLeft(item, read("h") * 3600 + read("m") * 60 + read("s"), { render: false }))
      .catch((error) => console.error(`${MODULE_ID} | saving a light's fuel failed`, error));
  });

  container.querySelector(`.${MARKER}-edit`)?.addEventListener("click", (event) => {
    event.preventDefault();
    editCustom(item, trigger, presetSelect?.value ?? CUSTOM);
  });

  // Collapsed unless this item emits something. Expanded state is in-memory only (shared kit).
  makeCollapsible(app, container, {
    key: "emits",
    marker: MARKER,
    configured: descriptor.raw(item)?.enabled === true,
    // The section draws its own preset-name badge.
    badge: null,
    title: t("Emits.Toggle"),
    niche: true,
  });
}

export function registerHooks() {
  // Gate on the derived trigger, never the stored one, which can be stale (e.g. a leftover `"use"`
  // on a spell).
  registerSheetSection({
    id: `${MODULE_ID}.emits`,
    host: "item",
    part: "advanced",
    when: (app) => !!descriptor.triggerFor(app.document),
    render: (app) => {
      const item = app.document;
      return section(item, {
        trigger: descriptor.triggerFor(item),
        stored: descriptor.raw(item),
        editable: app.isEditable !== false,
      });
    },
    activate,
  });
}
