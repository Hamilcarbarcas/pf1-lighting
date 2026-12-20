/**
 * The light descriptor's section on the PF1 item sheet. DESIGN.md §12.7, §12.13 step 8.
 *
 * Injected into the **Advanced** part, which every relevant PF1 item type has and where
 * `ckl-roll-bonuses` and `item-hints` already put their per-item controls, so a GM looks in one
 * place for module settings on an item.
 *
 * PF1 v12's item sheet is ApplicationV2 and rebuilds a part whole on each render, so the section
 * goes in through the shared kit's `registerSheetSection`, which puts it back after every rebuild of
 * the Advanced part. Two rules from prior injuries apply and are the reason for the shapes below:
 *
 * - **The de-dup class is this feature's own**, never one shared with another section
 *   (`reference_shared_css_class_dedup_trap`). Removing `.pf1-lighting-*` on render would delete
 *   another feature's panel the day one exists.
 * - **Every selector is scoped**, module CSS being unlayered and outranking core's `@layer`s
 *   (`feedback_css_scope_every_selector`).
 *
 * ## No trigger control
 *
 * The trigger is the item's type: a buff has an active state and nothing else, a lantern is lit and
 * nothing else (`model/descriptor.triggerFor`). It is stored anyway so consumers read one shape, but
 * it is always *written* from the type and never *read back* — see the note in `inject`.
 *
 * ## Why the inputs save themselves
 *
 * The controls carry `data-emits`, not `name`, so the sheet's own form never harvests them: on v13
 * every unrelated edit (a rope's weight) used to submit `{enabled: false, ...}` onto the item, and a
 * `preUpdateItem` cleanup had to strip it again. Here a change writes the whole descriptor from the
 * section's controls, and an item nobody has configured is written only once its box is ticked.
 */

import { MODULE_ID } from "../constants.mjs";
import { makeCollapsible } from "../../common/sheet/collapse.mjs";
import { registerSheetSection } from "../../common/sheet/inject.mjs";
import { t } from "../i18n.mjs";
import { CUSTOM, presetChoices, table as presetTable } from "../model/presets.mjs";
import * as descriptor from "../model/descriptor.mjs";
import { table as lightItemTable } from "../model/light-items.mjs";
import { PresetLightConfig } from "./preset-light-config.mjs";

/** De-dup marker. Per-feature, never a shared class. */
const MARKER = "pf1-lighting-emits";

const esc = (value) =>
  String(value ?? "").replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]
  );

/**
 * Names worth suggesting for the fuel field.
 *
 * @remarks
 * A fuel entry has to match an item name exactly or it consumes nothing, and typing "Oil (flask)"
 * from memory is precisely the sort of thing that fails silently — the picker greys the lantern out
 * and reports that you are out of oil, which is true of an item nobody holds. The suggestions are
 * the item's own name first (a torch burns torches), then whatever the light-source table already
 * consumes, then the rest of the actor's inventory when there is one.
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
  // Custom last: a new descriptor defaults to the first option, and an unsaved custom light emits
  // nothing. §12.7.1
  const choices = presetChoices();
  const custom = choices.filter((choice) => choice.value === CUSTOM);
  return [...choices.filter((choice) => choice.value !== CUSTOM), ...custom]
    .map(
      (choice) =>
        `<option value="${esc(choice.value)}"${choice.value === selected ? " selected" : ""}>${esc(choice.label)}</option>`
    )
    .join("");
}

/**
 * The badge shown at the header's right edge while collapsed.
 *
 * @remarks
 * A configured *count* is what the astora sections carry, and it would read `1` here forever. The
 * preset's name is the same one glance for a section that only ever holds one thing, so a collapsed
 * header says **Light · Torch** rather than **Light · 1**.
 */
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

  // The header is the disclosure control and carries the section's own topical icon — the same
  // bulb as the token HUD button, so the two read as one feature. `p.notes` is core's hint class
  // rather than one of ours: this module is not entitled to an opinion about how a PF1 sheet's hint
  // text looks, and matching the sheet is the whole point of the exercise.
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
/*  Collapse                                    */
/* -------------------------------------------- */

/**
 * Expanded state lives in the shared kit, in memory for as long as the sheet is open, so
 * opening an item to look at it writes nothing. Reopening re-applies the default, which is
 * *open only if this section is actually configured* - the majority of items configure nothing
 * and should cost one line of the tab rather than a screen of it.
 */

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
 * Wire one placed section.
 *
 * @remarks
 * The kit stops a change at the section's root, so the sheet's submit-on-change never sees it and
 * this saves on its own. The whole descriptor is written each time, built from the controls, the
 * way the v13 sheet submitted it. `render: false`: the section already shows the new state, and a
 * re-render mid-edit would take the focus out of the fuel field.
 */
function activate(app, container, { editable }) {
  const item = app.document;
  const trigger = descriptor.triggerFor(item);
  const path = `flags.${MODULE_ID}.${descriptor.EMITS_FLAG}`;

  // The dependent rows follow the checkbox immediately rather than waiting for the sheet to come
  // back from a save: a control that stays visible after being switched off reads as one that did
  // not take. The badge follows the preset for the same reason: it is what the collapsed header
  // says, and it must not describe the state before the last edit.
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
    // An item nobody has configured stays without a descriptor until its box is ticked: the
    // majority of items on this tab never emit anything, and a stored "no" on each is noise.
    if (!next.enabled && !descriptor.raw(item)) return;
    item
      .update({ [path]: next }, { render: false })
      .catch((error) => console.error(`${MODULE_ID} | item light save failed`, error));
  });

  container.querySelector(`.${MARKER}-edit`)?.addEventListener("click", (event) => {
    event.preventDefault();
    editCustom(item, trigger, presetSelect?.value ?? CUSTOM);
  });

  // Collapsed unless this item actually emits something. Most items on an Advanced tab configure
  // nothing here and should cost a line rather than a screen.
  makeCollapsible(app, container, {
    key: "emits",
    marker: MARKER,
    configured: descriptor.raw(item)?.enabled === true,
    // The badge is in this section's own markup, carrying the preset name; the kit must not
    // add a second one.
    badge: null,
    title: t("Emits.Toggle"),
    niche: true,
  });
}

export function registerHooks() {
  // Derived, never the stored value: the same rule `descriptor.read` follows. Both triggers come
  // from the item's type, so a stored one can only be stale, and honouring a leftover `"use"` would
  // draw this section on a spell sheet where it does not belong.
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
