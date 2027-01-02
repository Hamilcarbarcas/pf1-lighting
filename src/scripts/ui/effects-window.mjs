/**
 * The light-effect management window. DESIGN.md §12.10, §12.13 step 9.
 *
 * Lists every effect on the drawn scene: anchor, preset, source, fuel, expiry, with a per-row clear
 * and a bulk Clear orphans. Scene-scoped, since only the drawn scene has live sources; the reaper
 * stays world-wide.
 *
 * Orphan status comes from `companion.orphaned`, the reaper's own predicate. Re-renders on anchor
 * updates while open.
 */

import { MODULE_ID } from "../constants.mjs";
import { t } from "../i18n.mjs";
import * as companion from "../model/companion.mjs";
import { presetLabel } from "../model/presets.mjs";
import { placeControl } from "./placement.mjs";
import { fuelOf, douse } from "../model/light-items.mjs";
import { duration, clock } from "./duration.mjs";
import { isWriter } from "./scene-config.mjs";


/* -------------------------------------------- */
/*  Markup                                      */
/* -------------------------------------------- */

const esc = (value) =>
  String(value ?? "").replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]
  );

/** What put this effect here, as a name rather than a uuid. */
function sourceCell(record, owner) {
  if (!record.source) return `<span class="pf1-lighting-effects-none">${esc(t("Effects.NoSource"))}</span>`;
  if (!owner) {
    return `<span class="pf1-lighting-effects-orphan" data-tooltip="${esc(record.source)}">
      <i class="fa-solid fa-link-slash"></i> ${esc(t("Effects.Orphaned"))}</span>`;
  }
  return `<span data-tooltip="${esc(record.source)}">${esc(owner.name ?? owner.uuid)}</span>`;
}

/** What it is burning, and how far through. */
function fuelCell(doc, record, worldTime) {
  if (!record.fuel?.item) return `<span class="pf1-lighting-effects-none">—</span>`;
  const item = doc.actor?.items.get(record.fuel.itemId);
  const fuel = item && fuelOf(item, worldTime);
  const remaining = fuel ? ` · ${esc(clock(fuel.left))}` : "";
  const burnt = Math.max(0, worldTime - (record.litAt ?? worldTime));
  const spent = record.fuel.consumed ?? 0;
  const tip = t("Effects.FuelTip", {
    hours: record.fuel.hours,
    burnt: duration(burnt),
  });
  return `<span data-tooltip="${esc(tip)}">${esc(record.fuel.item)}${
    spent ? ` <strong>×${spent}</strong>` : ""
  }${remaining}</span>`;
}

/** When it ends, if anything has said. */
function expiryCell(record, worldTime) {
  if (!Number.isFinite(record.expires)) {
    return `<span class="pf1-lighting-effects-none" data-tooltip="${esc(t("Effects.NoExpiryTip"))}">—</span>`;
  }
  const left = record.expires - worldTime;
  if (left <= 0) return `<span class="pf1-lighting-effects-orphan">${esc(t("Effects.Due"))}</span>`;
  return `<span>${esc(duration(left))}</span>`;
}

/* -------------------------------------------- */
/*  The application                             */
/* -------------------------------------------- */

function placementButtons(doc, record) {
  if (!companion.canMove(doc, record)) return "";
  const action = (op, icon) => `<a data-action="place" data-operation="${op}" data-anchor="${esc(doc.uuid)}"
    data-record="${esc(record.id)}" data-key="${esc(record.docId)}" aria-label="${esc(t("Effects." + op))}"
    data-tooltip="${esc(t("Effects." + op))}"><i class="fa-solid fa-${icon}"></i></a>`;
  return action("Drop", "location-dot") + action("Attach", "link") +
    (record.placement ? action("Return", "rotate-left") : "");
}

function location(doc, record) {
  if (record.placement?.levels) return t("Effects.Ground");
  return companion.carrier(doc, record)?.name ?? t("Effects.Missing");
}

class EffectsWindow extends foundry.applications.api.ApplicationV2 {
  static DEFAULT_OPTIONS = {
    id: "pf1-lighting-effects",
    tag: "div",
    classes: ["pf1-lighting", "effects-window"],
    window: {
      title: "PF1LIGHTING.Effects.Title",
      icon: "fa-solid fa-lightbulb",
      resizable: true,
    },
    position: { width: 920, height: "auto" },
    actions: {
      cover: EffectsWindow.#onCover,
      clearOne: EffectsWindow.#onClearOne,
      clearOrphans: EffectsWindow.#onClearOrphans,
      panTo: EffectsWindow.#onPanTo,
      place: (event, target) => placeControl(target.dataset),
      refresh: EffectsWindow.#onRefresh,
    },
  };

  /* -------------------------------------------- */

  /** Every effect on this scene. Async: `orphaned` and the owner lookup resolve uuids. */
  async #rows() {
    const worldTime = game.time?.worldTime ?? 0;
    const rows = [];

    for (const doc of companion.anchorsOnScene()) {
      for (const record of companion.list(doc)) {
        let owner = null;
        if (record.source) {
          try {
            owner = await fromUuid(record.source);
          } catch {
            owner = null;
          }
        }
        rows.push({
          doc,
          record,
          owner,
          orphan: await companion.orphaned(record),
          worldTime,
        });
      }
    }
    return rows;
  }

  /** @override */
  async _renderHTML() {
    if (!game.user.isGM) return "";
    const rows = await this.#rows();
    const orphans = rows.filter((row) => row.orphan).length;

    if (!rows.length) {
      return `
<p class="notification info">${esc(t("Effects.Empty"))}</p>
${this.#footer(0)}`;
    }

    const body = rows
      .map(
        ({ doc, record, owner, orphan, worldTime }) => `
    <tr${orphan ? ' class="pf1-lighting-effects-row-orphan"' : ""}>
      <td>
        <a data-action="panTo" data-anchor="${esc(doc.uuid)}" data-key="${esc(record.docId)}"
           data-tooltip="${esc(t("Effects.PanTo"))}">${esc(location(doc, record))}</a>
      </td>
      <td>${esc(doc.name ?? doc.documentName)}</td>
      <td>${esc(record.label ?? "")}</td>
      <td>${esc(t("Effects." + companion.stateOf(doc, record, orphan)))}</td>
      <td>${esc(record.preset ? presetLabel(record.preset) : "—")}</td>
      <td>${sourceCell(record, owner)}</td>
      <td>${fuelCell(doc, record, worldTime)}</td>
      <td>${expiryCell(record, worldTime)}</td>
      <td class="pf1-lighting-effects-controls">
        ${orphan ? "" : placementButtons(doc, record)}
        ${orphan || (Number.isFinite(record.expires) && record.expires <= worldTime) || !companion.hasSupply(doc, record) ? "" : `<a data-action="cover"
           data-anchor="${esc(doc.uuid)}" data-record="${esc(record.id)}" data-key="${esc(record.docId)}"
           data-covered="${!record.covered}" aria-label="${esc(t(record.covered ? "Effects.Uncover" : "Effects.Cover"))}"
           data-tooltip="${esc(t(record.covered ? "Effects.Uncover" : "Effects.Cover"))}">
           <i class="fa-solid fa-eye${record.covered ? "" : "-slash"}"></i></a>`}
        <a data-action="clearOne" data-key="${esc(record.docId)}" data-anchor="${esc(doc.uuid)}" data-record="${esc(record.id)}"
           data-tooltip="${esc(t("Effects.Clear"))}"><i class="fa-solid fa-xmark"></i></a>
      </td>
    </tr>`
      )
      .join("");

    return `
<table class="pf1-lighting-effects-table">
  <thead>
    <tr>
      <th>${esc(t("Effects.Anchor"))}</th>
      <th>${esc(t("Effects.Owner"))}</th>
      <th>${esc(t("Effects.Label"))}</th>
      <th>${esc(t("Effects.Status"))}</th>
      <th>${esc(t("Common.Preset"))}</th>
      <th>${esc(t("Effects.Source"))}</th>
      <th>${esc(t("Emits.Fuel"))}</th>
      <th>${esc(t("Effects.Expires"))}</th>
      <th></th>
    </tr>
  </thead>
  <tbody>${body}</tbody>
</table>
${this.#footer(orphans)}`;
  }

  #footer(orphans) {
    return `
<footer class="form-footer pf1-lighting-effects-footer">
  <button type="button" data-action="refresh">
    <i class="fa-solid fa-rotate"></i> ${esc(t("Effects.Refresh"))}</button>
  <button type="button" data-action="clearOrphans" ${orphans ? "" : "disabled"}>
    <i class="fa-solid fa-broom"></i> ${esc(t("Effects.ClearOrphans", { count: orphans }))}</button>
</footer>`;
  }

  /** @override */
  _replaceHTML(result, content) {
    content.innerHTML = result;
  }

  /* -------------------------------------------- */
  /*  Staying current                             */
  /* -------------------------------------------- */

  /**
   * Re-render when an anchor's records change (they live in anchor flags) or world time moves
   * (fuel and expiry columns). A stable bound field, so `_onClose` removes exactly what was added.
   */
  #onDocChange = () => this.render();

  /** @override */
  _onRender() {
    for (const hook of EffectsWindow.#HOOKS) Hooks.off(hook, this.#onDocChange);
    for (const hook of EffectsWindow.#HOOKS) Hooks.on(hook, this.#onDocChange);
  }

  /** @override */
  _onClose() {
    for (const hook of EffectsWindow.#HOOKS) Hooks.off(hook, this.#onDocChange);
  }

  static #HOOKS = ["updateToken", "deleteToken", "updateTile", "deleteTile", "updateRegion", "deleteRegion", "updateWorldTime", "updateItem", "deleteItem"];

  /* -------------------------------------------- */
  /*  Actions                                     */
  /* -------------------------------------------- */

  static async #onPanTo(event, target) {
    const doc = await fromUuid(target.dataset.anchor);
    const record = doc && companion.list(doc).find(r => r.docId === target.dataset.key);
    if (!record || doc.parent !== canvas.scene) return;
    const { x, y } = companion.emissionPoint(doc, record);
    await canvas.animatePan({ x, y });
    if (!record.placement?.levels) companion.carrier(doc, record)?.object?.control?.({ releaseOthers: true });
  }

  static async #onCover(event, target) {
    if (!game.user.isGM) return;
    const { anchor, record, key, covered } = target.dataset;
    try {
      if (!await companion.setCovered(anchor, record, key, covered === "true")) {
        ui.notifications.warn(t("Effects.Unavailable"));
      }
    } catch {
      ui.notifications.warn(t("Effects.Unavailable"));
    }
    this.render();
  }

  static async #onClearOne(event, target) {
    const { anchor, record, key } = target.dataset;
    const doc = await fromUuid(anchor);
    if (!doc || !game.user.isGM) return;
    await douse(doc, { id: record, docId: key });
    this.render();
  }

  /**
   * `companion.reap()`: the same predicate, GM-gated, and world-wide, so it also clears scenes
   * nobody has opened. The button count is scene-local; the notification reports the real total.
   */
  static async #onClearOrphans() {
    const report = await companion.reap();
    ui.notifications.info(t("Effects.Reaped", { count: report.removed }));
    this.render();
  }

  static #onRefresh() {
    this.render();
  }
}

/* -------------------------------------------- */
/*  Registration                                */
/* -------------------------------------------- */

/** @type {EffectsWindow|null} One window, so the scene-control button toggles rather than stacks. */
let instance = null;

export function open() {
  if (!game.user.isGM) return;
  instance ??= new EffectsWindow();
  return instance.rendered ? instance.close() : instance.render({ force: true });
}

export function registerSceneControls() {
  Hooks.on("getSceneControlButtons", (controls) => {
    // GM only.
    if (!game.user.isGM) return;
    const lighting = controls.lighting;
    if (!lighting?.tools) return;

    lighting.tools.pf1LightingEffects = {
      name: "pf1LightingEffects",
      // After the tier buttons (`ui/scene-config`, 3-6) and before core's reset (renumbered to 7).
      order: 6.5,
      title: "PF1LIGHTING.Effects.Control",
      icon: "fa-solid fa-lightbulb",
      button: true,
      onChange: () => open(),
    };
  });
}

/** The same query as the window, for the console. `game.pf1Lighting.effects.status()` covers more. */
export function status(scene = canvas?.scene) {
  const worldTime = game.time?.worldTime ?? 0;
  const rows = [];
  for (const doc of companion.anchorsOnScene(scene)) {
    for (const record of companion.list(doc)) {
      rows.push({
        anchor: doc.name ?? doc.uuid,
        id: record.id,
        label: record.label,
        preset: record.preset,
        source: record.source ?? null,
        fuel: record.fuel?.item ?? null,
        burntSeconds: Math.max(0, worldTime - (record.litAt ?? worldTime)),
        expires: record.expires ?? null,
      });
    }
  }
  const report = { scene: scene?.name ?? null, writer: isWriter(), count: rows.length, rows };
  console.error(`${MODULE_ID} | light effects on this scene`, report);
  return report;
}
