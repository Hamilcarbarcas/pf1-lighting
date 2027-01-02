/**
 * Light items on an actor's Inventory tab: a flame that lights or douses each one, and a tag with the
 * fuel left in one that is lit or partly used. DESIGN.md §12.9.5.
 *
 * Lighting goes through the token HUD's slot, so the two always agree. Both follow game time and the
 * token without a sheet render: PF1 redraws a linked actor's sheet for neither.
 */

import { MODULE_ID } from "../constants.mjs";
import { t } from "../i18n.mjs";
import * as carry from "../model/carry.mjs";
import * as companion from "../model/companion.mjs";
import * as lightItems from "../model/light-items.mjs";
import { clock, fuelText } from "./duration.mjs";
import { lightFrom } from "./token-hud.mjs";

const MARKER = "pf1-lighting-inv";

/** The open actor sheets this has drawn on: sheet → its element. */
const sheets = new Map();

/** A light source this user may know is one. An unidentified item gives itself away to the GM only. */
function lightable(item) {
  if (!item || (item.system?.quantity ?? 0) <= 0) return false;
  if (!game.user.isGM && item.system?.identified === false) return false;
  return !!lightItems.resolve(item);
}

async function toggle(item) {
  const lit = carry.litBy(item.actor, item.id);
  if (lit) return lightItems.douse(lit.anchor, lit.record);

  // One token: lighting every one of a linked actor's would burn one item several times over.
  const anchors = companion.anchorsOf(item.actor);
  const anchor = anchors.find((doc) => doc.object?.controlled) ?? anchors[0];
  if (!anchor) return ui.notifications.warn(t("Inventory.NoToken", { actor: item.actor.name }));
  return lightFrom(anchor, item);
}

function flame(item) {
  const el = document.createElement(item.isOwner ? "a" : "span");
  el.className = `${MARKER}-flame`;
  el.innerHTML = '<i class="fa-solid fa-fire-flame-curved" inert></i>';
  if (!item.isOwner) return el;
  el.addEventListener("click", async (event) => {
    event.preventDefault();
    // The name cell opens the item's description.
    event.stopPropagation();
    if (el.dataset.busy) return;
    el.dataset.busy = "1";
    try {
      await toggle(item);
    } catch (error) {
      ui.notifications.warn(error.message);
      console.error(`${MODULE_ID} | lighting from the inventory failed`, error);
    } finally {
      delete el.dataset.busy;
    }
  });
  return el;
}

function drawRow(row, item, worldTime) {
  const name = row.querySelector(":scope > .item-name");
  if (!name) return;
  let icon = name.querySelector(`:scope > .${MARKER}-flame`);
  let tag = name.querySelector(`:scope > .${MARKER}-tag`);
  if (!lightable(item)) {
    icon?.remove();
    tag?.remove();
    return;
  }

  if (!icon) name.append((icon = flame(item)));
  const lit = !!carry.litBy(item.actor, item.id);
  icon.classList.toggle("lit", lit);
  const does = lit ? "Inventory.Douse" : "Inventory.Light";
  const is = lit ? "Inventory.Lit" : "Inventory.Unlit";
  icon.dataset.tooltip = t(item.isOwner ? does : is);
  icon.setAttribute("aria-label", icon.dataset.tooltip);

  const fuel = lightItems.fuelOf(item, worldTime);
  if (!fuel?.notable) return tag?.remove();
  if (!tag) {
    tag = document.createElement("span");
    tag.className = `${MARKER}-tag`;
    (name.querySelector(":scope > h4") ?? name.firstElementChild)?.after(tag);
  }
  tag.textContent = fuel.left > 0 ? clock(fuel.left) : t("Fuel.EmptyTag");
  tag.dataset.tooltip = fuelText(fuel);
  tag.classList.toggle("lit", lit);
  tag.classList.toggle("empty", !(fuel.left > 0));
}

function draw(app, root, worldTime) {
  const actor = app.actor;
  if (!actor || !root) return;
  for (const row of root.querySelectorAll(".tab.inventory li.item[data-item-id]")) {
    const item = actor.items.get(row.dataset.itemId);
    if (item) drawRow(row, item, worldTime);
  }
}

/** Bring every open sheet up to date. `worldTime` from the hook: the global can still be behind. */
function refresh(worldTime) {
  for (const [app, root] of sheets) {
    if (!root.isConnected) sheets.delete(app);
    else draw(app, root, worldTime);
  }
}

const guarded = (fn) => (...args) => {
  try {
    fn(...args);
  } catch (error) {
    console.error(`${MODULE_ID} | inventory lights failed`, error);
  }
};

export function registerHooks() {
  Hooks.on("renderActorSheetPF", guarded((app, root) => {
    sheets.set(app, root);
    draw(app, root);
  }));
  Hooks.on("updateWorldTime", guarded((worldTime) => refresh(worldTime)));
  Hooks.on("updateToken", guarded((_doc, changed) => {
    if (foundry.utils.hasProperty(changed, `flags.${MODULE_ID}.${companion.EFFECTS_FLAG}`)) refresh();
  }));
  // The item sheet edits fuel without a render, to keep focus in its fields.
  Hooks.on("updateItem", guarded((_item, changed) => {
    if (foundry.utils.hasProperty(changed, `flags.${MODULE_ID}.${lightItems.BURN_FLAG}`)) refresh();
  }));
  for (const hook of ["createToken", "deleteToken", "canvasReady"]) Hooks.on(hook, guarded(() => refresh()));
}
