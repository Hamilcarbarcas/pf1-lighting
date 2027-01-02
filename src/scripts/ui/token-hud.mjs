/**
 * The Token HUD light button. DESIGN.md §12.9, §12.13 step 6.
 *
 * Click puts the light out, or opens the picker when nothing is lit; right-click opens the picker
 * regardless, so a light can be swapped without being put out first.
 *
 * The effect carries no `source`, so §12.5.2's reaper never collects it: it lasts until turned off.
 * The fixed {@link HUD_ID} makes a second pick replace the light rather than stack.
 */

import { MODULE_ID } from "../constants.mjs";
import { t } from "../i18n.mjs";
import { placeControl } from "./placement.mjs";
import { CUSTOM, presetChoices } from "../model/presets.mjs";
import * as companion from "../model/companion.mjs";
import * as lightItems from "../model/light-items.mjs";
import { fuelText } from "./duration.mjs";

/** De-dup marker. Per-feature, never a shared class. */
const MARKER = "pf1-lighting-hud";

/**
 * The record id every HUD-lit effect uses. `apply` replaces a record of the same id
 * (`model/companion.applyOnAnchor`) and `clear` with it puts the light out. Effects from buffs or
 * the API are untouched.
 */
export const HUD_ID = "hud";

/** Is this token carrying a HUD-lit light right now? */
const litBy = (doc) => companion.list(doc).find((record) => record.id === HUD_ID) ?? null;

/**
 * Light a carried item on a token, in place of whatever its light button had lit. Shared with the
 * inventory's flame (`ui/inventory-light`).
 *
 * @returns {Promise<string|null>} The record's id, or null if nothing was lit
 */
export function lightFrom(doc, item) {
  const entry = lightItems.resolve(item);
  if (!entry) return null;
  return companion.apply(doc, {
    id: HUD_ID,
    preset: entry.preset,
    label: entry.name,
    // Descriptor overrides of the preset (`model/descriptor`); empty for a table entry.
    light: entry.light,
    config: entry.config,
    // The burn clock finds the item by id, so a rename keeps the part-burnt remainder
    // (`model/light-items.bankFuel`).
    fuel: entry.fuel ? { ...entry.fuel, consumed: 0, itemId: item.id } : undefined,
    // Lets the light move with its item (§12.8.1).
    item: item.id,
  });
}

/* -------------------------------------------- */
/*  Markup                                      */
/* -------------------------------------------- */

const esc = (value) =>
  String(value ?? "").replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]
  );

function button(lit) {
  return `
<button type="button" class="control-icon ${MARKER}${lit ? " active" : ""}"
        data-action="pf1LightingToggle" data-tooltip="${esc(t("Hud.Tooltip"))}">
  <i class="fa-solid fa-lightbulb" inert></i>
</button>`;
}

function placementRows(doc) {
  return companion.list(doc).filter(r => companion.canMove(doc, r)).map(r => {
    const action = (operation, icon) => `<a class="${MARKER}-choice" data-action="pf1LightingPlace"
      data-anchor="${esc(doc.uuid)}" data-record="${esc(r.id)}" data-key="${esc(r.docId)}" data-operation="${operation}">
      <i class="fa-solid fa-${icon}"></i><span>${esc(t("Effects." + operation))} · ${esc(r.label)}</span></a>`;
    return action("Drop", "location-dot") + action("Attach", "link") +
      (r.placement ? action("Return", "rotate-left") : "");
  }).join("");
}

/** The light sources an actor is carrying. Exhausted entries are shown disabled, not omitted. */
function carriedRows(actor, current) {
  return lightItems
    .carriedBy(actor)
    .filter(({ item }) => game.user.isGM || (item.visible !== false && item.testUserPermission?.(game.user, "OBSERVER") !== false))
    .map(({ item, entry, supply, exhausted }) => {
      const count = Number.isFinite(supply) ? ` (${supply})` : "";
      // A bar rather than the time, which would widen the list. A fresh torch has none.
      const fuel = lightItems.fuelOf(item);
      const bar = fuel?.notable
        ? `<span class="${MARKER}-fuel"><span style="width:${Math.round((100 * fuel.left) / fuel.unit)}%"></span></span>`
        : "";
      const tip = fuel?.notable ? ` data-tooltip="${esc(fuelText(fuel))}"` : "";
      return `
    <a class="${MARKER}-choice${item.id === current ? " active" : ""}${exhausted ? " disabled" : ""}"
       ${exhausted ? "" : `data-action="pf1LightingPick" data-item="${esc(item.id)}"`}${tip}>
      <span class="${MARKER}-pic"><img class="${MARKER}-icon" src="${esc(item.img)}">${bar}</span><span>${esc(entry.name)}${esc(count)}</span>
    </a>`;
    })
    .join("");
}

/**
 * Every preset except Custom, for the GM override. Styled by core's `.palette`
 * (`foundry2.css:8093-8121`).
 */
function paletteRows(current) {
  return presetChoices()
    .filter((choice) => choice.value !== CUSTOM)
    .map(
      (choice) => `
    <a class="${MARKER}-choice${choice.value === current ? " active" : ""}"
       data-action="pf1LightingPick" data-preset="${esc(choice.value)}">
      <span>${esc(choice.label)}</span>
    </a>`
    )
    .join("");
}

/* -------------------------------------------- */
/*  Injection                                   */
/* -------------------------------------------- */

/**
 * @param {object} hud - The `TokenHUD` application
 * @param {HTMLElement} html
 */
function inject(hud, html) {
  const doc = hud.object?.document;
  if (!doc) return;

  // The HUD element is reused between tokens.
  for (const stale of html.querySelectorAll(`.${MARKER}, .${MARKER}-palette`)) stale.remove();

  // Everyone picks from what the actor carries; a GM also gets the full preset list as an override
  // that ignores inventory and fuel (§12.9).
  const isGM = game.user.isGM;
  const carried = lightItems.carriedBy(doc.actor);
  // No button for a player with nothing to light.
  if (!isGM && !carried.length && !companion.list(doc).some(r => companion.canMove(doc, r))) return;

  const column = html.querySelector(".col.left");
  if (!column) return;
  const record = litBy(doc);

  const override = isGM
    ? `<a class="${MARKER}-choice ${MARKER}-override" data-action="pf1LightingOverride">
         <i class="fa-solid fa-wand-sparkles"></i><span>${esc(t("Hud.Override"))}</span></a>`
    : "";

  // One `.palette`, the button's next sibling, swapping contents between the two lists:
  // `astora-mod/hud-overflow` relocates a button together with its next-sibling palette. Handlers
  // are dispatched by `data-action`, so swapped rows need no rebinding.
  // A placement may add a Return action while the HUD is still open.
  const carriedList = () => {
    const lit = litBy(doc);
    return placementRows(doc) + override + carriedRows(doc.actor, lit?.item ?? lit?.fuel?.itemId);
  };
  const presetList = isGM ? paletteRows(record?.preset ?? null) : "";

  column.insertAdjacentHTML(
    "afterbegin",
    `${button(!!record)}<div class="palette ${MARKER}-palette"></div>`
  );

  const buttonEl = column.querySelector(`.${MARKER}`);
  const paletteEl = column.querySelector(`.${MARKER}-palette`);
  if (paletteEl) paletteEl.innerHTML = carriedList();

  /**
   * Align a panel's top with the button. Core sets only the horizontal position, and the column is
   * `justify-content: center`, so the vertical drifts. `.col` is `position: absolute`, so
   * `offsetTop` and `top` share coordinates.
   *
   * A list that would pass the token's bottom edge (`clientHeight - 50`) is shifted up, bounded by
   * the viewport. Measured while hidden: `.palette` is `visibility: hidden`, so it has a box.
   */
  const place = (panel) => {
    if (!panel || !buttonEl) return;

    // Relocated by `astora-mod/hud-overflow`: that module positions the panel, and `offsetTop` is no
    // longer in `.col.left` coordinates. Clear any inline position from an earlier open.
    if (buttonEl.closest(".col.left") !== column) {
      panel.style.top = "";
      panel.style.bottom = "";
      return;
    }

    panel.style.bottom = "auto";

    const height = panel.offsetHeight;
    // The token's bottom edge: `.col` runs 50px past the token at each end.
    const limit = column.clientHeight - 50;
    let top = buttonEl.offsetTop;
    if (top + height > limit) top = limit - height;

    // Bounded by the viewport, not the column top, so a long list rises above the token.
    const minTop = 8 - column.getBoundingClientRect().top;
    panel.style.top = `${Math.max(minTop, top)}px`;
  };

  const isOpen = () => paletteEl?.classList.contains("active") === true;

  const showPalette = (visible) => {
    if (!paletteEl) return;
    // Reopening always starts on the carried list.
    if (visible) {
      paletteEl.innerHTML = carriedList();
      place(paletteEl);
    }
    paletteEl.classList.toggle("active", visible);
  };

  // Registered on the application and dispatched by `data-action`, so it survives the node being
  // moved by an overflow handler.
  hud.options.actions.pf1LightingToggle = async (event) => {
    event.preventDefault();
    event.stopPropagation();
    const lit = litBy(doc);
    if (lit) {
      await lightItems.douse(doc, lit);
      buttonEl?.classList.remove("active");
      showPalette(false);
      return;
    }
    // Either list showing counts as open.
    showPalette(!isOpen());
  };

  hud.options.actions.pf1LightingOverride = (event) => {
    event.preventDefault();
    event.stopPropagation();
    if (!paletteEl) return;
    paletteEl.innerHTML = presetList;
    // Re-placed: the preset list is longer and may need the shift.
    place(paletteEl);
    paletteEl.classList.add("active");
  };

  hud.options.actions.pf1LightingPlace = (event, target) => {
    event.preventDefault();
    event.stopPropagation();
    showPalette(false);
    return placeControl((target ?? event.target.closest("[data-key]")).dataset);
  };

  hud.options.actions.pf1LightingPick = async (event) => {
    event.preventDefault();
    event.stopPropagation();
    showPalette(false);

    const itemId = event.target?.closest("[data-item]")?.dataset?.item;
    if (itemId) {
      const item = doc.actor?.items?.get(itemId);
      if (!item || !lightItems.resolve(item)) return;
      const applied = await lightFrom(doc, item);
      buttonEl?.classList.toggle("active", !!applied);
      return;
    }

    const preset = event.target?.closest("[data-preset]")?.dataset?.preset;
    if (!preset) return;
    const applied = await companion.apply(doc, {
      id: HUD_ID,
      preset,
      label: presetChoices().find((choice) => choice.value === preset)?.label ?? preset,
    });
    buttonEl?.classList.toggle("active", !!applied);
  };

  // Bound to the node: core does not delegate `contextmenu`.
  buttonEl?.addEventListener("contextmenu", (event) => {
    event.preventDefault();
    event.stopPropagation();
    showPalette(!isOpen());
  });
}

/* -------------------------------------------- */

export function registerHooks() {
  Hooks.on("renderTokenHUD", (hud, html) => {
    try {
      inject(hud, html instanceof HTMLElement ? html : html?.[0]);
    } catch (error) {
      console.error(`${MODULE_ID} | token HUD injection failed`, error);
    }
  });
}
