/**
 * The scene's light level, as a tier. DESIGN.md §10.5.
 *
 * `flags.pf1-lighting.tier` is the source of truth; `environment.darknessLevel` is derived from the
 * editable tier table, so retuning a rung moves every scene set to it. A scene with no flag is read
 * by nearest rung and never written until a GM picks a tier.
 *
 * Core's darkness slider is replaced by a tier dropdown (its input moved into a hidden slot, not
 * duplicated, since two fields with one name submit an array). Core's Transition to Daylight and
 * Darkness buttons are replaced by one instant button per tier (§10.5.2).
 */

import { MODULE_ID } from "../constants.mjs";
import { t } from "../i18n.mjs";
import { TIER, TIER_NAME, tierLabel } from "../model/tiers.mjs";
import { darknessTable, tierFromDarkness } from "../render/levels.mjs";

/** Per-feature de-dup marker, never a shared utility class. */
const MARKER = "pf1-lighting-scene-tier";

/** Applied to the core row whose input has been taken. */
const HIDDEN_ROW = "pf1-lighting-moved";

/** `flags.pf1-lighting.tier`: the chosen tier. */
export const TIER_FLAG = "tier";
const FLAG_PATH = `flags.${MODULE_ID}.${TIER_FLAG}`;

/**
 * Tiers a scene's ambient can be, brightest first. No Supernatural Dark: only a suppressor produces
 * it (`tiers.stepTier`).
 */
const SCENE_TIERS = [TIER.BRIGHT, TIER.NORMAL, TIER.DIM, TIER.DARK];

/** Float tolerance for comparing a stored level with the table. */
const EPSILON = 1e-6;

/** The darkness level a tier should be stored at, right now. */
const levelFor = (tier) => darknessTable()[tier] ?? 1;

/** The tier a scene has been set to, or null if it has never been set through this control. */
export function tierOf(scene) {
  const stored = scene?.flags?.[MODULE_ID]?.[TIER_FLAG];
  return Number.isFinite(stored) && SCENE_TIERS.includes(stored) ? stored : null;
}

/** The tier a scene reads as, set through this control or not (§11.5). */
export function nearestTier(scene = canvas?.scene) {
  return tierFromDarkness(scene?.environment?.darknessLevel ?? 0);
}

/* -------------------------------------------- */
/*  Keeping scenes in step with the table       */
/* -------------------------------------------- */

/** Exactly one client writes world documents: the active GM. */
export const isWriter = () => game.users?.activeGM?.isSelf === true;

/**
 * Bring scenes' stored darkness back in line with their tier.
 *
 * Locked scenes are counted, not written: `Scene#_preUpdate` silently drops
 * `environment.darknessLevel` when `darknessLock` is set (`documents/scene.mjs:416-419`).
 *
 * @param {Scene[]} scenes
 * @returns {Promise<{updated: number, locked: number, checked: number}>}
 */
export async function syncScenes(scenes) {
  const report = { updated: 0, locked: 0, checked: 0 };
  if (!isWriter()) return report;

  const updates = [];
  for (const scene of scenes ?? []) {
    const tier = tierOf(scene);
    if (tier === null) continue; // Never set through this control.
    report.checked++;

    const target = levelFor(tier);
    const current = scene.environment?.darknessLevel ?? 0;
    if (Math.abs(current - target) <= EPSILON) continue;

    if (scene.environment?.darknessLock) {
      report.locked++;
      continue;
    }
    updates.push({ _id: scene.id, "environment.darknessLevel": target });
  }

  if (updates.length) {
    await Scene.updateDocuments(updates);
    report.updated = updates.length;
  }
  return report;
}

/** Every scene in the world that has been given a tier. */
export const syncAllScenes = () => syncScenes(game.scenes?.contents ?? []);

/* -------------------------------------------- */
/*  The lighting-control buttons (§10.5.2)      */
/* -------------------------------------------- */

/**
 * The flat scene update that sets a tier: the flag plus the matching darkness level. For callers
 * folding it into their own update; {@link setSceneTier} is built on it.
 *
 * Does not check `darknessLock`; a locked scene drops the darkness half, so check first.
 *
 * @param {number} tier - A {@link TIER} value from {@link SCENE_TIERS}
 * @returns {?object} The update, or null for a tier a scene can't hold
 */
export function sceneTierUpdate(tier) {
  if (!SCENE_TIERS.includes(tier)) return null;
  return {
    [FLAG_PATH]: tier,
    "environment.darknessLevel": levelFor(tier),
  };
}

/**
 * Set the current scene's light level, instantly. Writes flag and darkness in one update (§10.5.1).
 * No `animateDarkness` option, so the change is instant (`documents/scene.mjs:606`).
 *
 * @param {number} tier - A {@link TIER} value from {@link SCENE_TIERS}
 * @param {Scene} [scene=canvas.scene]
 * @returns {Promise<?number>} The tier set, or null if nothing was written
 */
export async function setSceneTier(tier, scene = canvas?.scene) {
  if (!scene) return null;
  const update = sceneTierUpdate(tier);
  if (!update) return null;
  if (scene.environment?.darknessLock) {
    ui.notifications?.warn(t("Notify.SceneDarknessLocked", { scene: scene.name }));
    return null;
  }
  // The change hook fires from `updateScene`; see {@link announceTierChange}.
  await scene.update(update);
  return tier;
}

/**
 * Fire `pf1-lighting.sceneTierChanged` when a scene's tier changes. DESIGN.md §11.5.
 *
 * From `updateScene`, where every route converges (dropdown, buttons, API, other clients). Movement
 * within a rung does not fire.
 */
function announceTierChange(scene, changed) {
  const touched =
    foundry.utils.hasProperty(changed, `flags.${MODULE_ID}.${TIER_FLAG}`) ||
    foundry.utils.hasProperty(changed, "environment.darknessLevel");
  if (!touched) return;

  const tier = tierOf(scene) ?? nearestTier(scene);
  const previous = lastAnnounced.get(scene.id);
  if (previous === tier) return;
  lastAnnounced.set(scene.id, tier);
  // `previous` is unknown the first time a scene is seen on this client.
  Hooks.callAll(`${MODULE_ID}.sceneTierChanged`, scene, tier, previous ?? null);
}

/** Last tier announced per scene, so an update that does not move the rung stays quiet. */
const lastAnnounced = new Map();

/** Tool id for a tier's button. Also the prefix everything below matches on. */
const toolId = (tier) => `pf1LightingTier${tier}`;

/** Brightest to darkest; core's sun and moon icons at the ends. */
const TIER_ICONS = Object.freeze({
  [TIER.BRIGHT]: "fa-solid fa-sun",
  [TIER.NORMAL]: "fa-solid fa-cloud-sun",
  [TIER.DIM]: "fa-solid fa-cloud-moon",
  [TIER.DARK]: "fa-solid fa-moon",
});

/**
 * Replace core's two transition buttons with one per tier. DESIGN.md §10.5.2.
 *
 * Core's buttons crossfade over ten seconds and write the number without the tier flag. `visible`
 * needs no lock handling: core re-runs `#prepareControls` on `canvasReady` and on `darknessLock`
 * changes (`documents/scene.mjs:625-627`).
 *
 * `controls` is a Record keyed by control name, not an array.
 */
export function registerSceneControls() {
  Hooks.on("getSceneControlButtons", (controls) => {
    const lighting = controls.lighting;
    if (!lighting?.tools) return;

    delete lighting.tools.day;
    delete lighting.tools.night;

    // v14: select 1, light 2, day 3, night 4, reset 5, snap 6, palette 7, clear 8. Tier buttons take
    // 3-6 and the rest move up, so no two tools share an order.
    if (lighting.tools.reset) lighting.tools.reset.order = 7;
    if (lighting.tools.snap) lighting.tools.snap.order = 8;
    if (lighting.tools.togglePalette) lighting.tools.togglePalette.order = 9;
    if (lighting.tools.clear) lighting.tools.clear.order = 10;

    if (canvas?.scene?.environment?.darknessLock) return;

    SCENE_TIERS.forEach((tier, i) => {
      lighting.tools[toolId(tier)] = {
        name: toolId(tier),
        order: 3 + i,
        // Formatted here to interpolate the tier name; `{{localize}}` passes it through unchanged.
        title: t("Control.SetSceneTier", { tier: tierLabel(tier) }),
        icon: TIER_ICONS[tier],
        button: true,
        onChange: () => setSceneTier(tier),
      };
    });
  });
}

/* -------------------------------------------- */
/*  The control                                 */
/* -------------------------------------------- */

const esc = (value) =>
  String(value ?? "").replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]
  );

/**
 * Suppresses re-entry: setting `.value` on Foundry's form elements dispatches `input` and
 * `change` (`applications/elements/form-element.mjs:89-92`).
 */
let applying = false;

function markup(tier, drifted, locked) {
  const options = SCENE_TIERS.map(
    (value) =>
      `<option value="${value}"${value === tier ? " selected" : ""}>${esc(tierLabel(value))}</option>`
  ).join("");

  return `
<div class="form-group ${MARKER}">
  <label>${esc(t("SceneConfig.Label"))}</label>
  <div class="form-fields">
    <select data-drives="darkness"${locked ? " disabled" : ""}>${options}</select>
  </div>
  <input type="hidden" name="${FLAG_PATH}" value="${tier}" data-dtype="Number">
  <span data-slot="darkness" hidden></span>
  <p class="hint">${t("SceneConfig.Hint")}${drifted ? t("SceneConfig.Drifted") : ""}${
    locked ? t("SceneConfig.Locked") : ""
  }</p>
</div>`;
}

function inject(app, element) {
  const root = element instanceof HTMLElement ? element : element?.[0];
  if (!root || root.querySelector(`.${MARKER}`)) return;

  const native = root.querySelector('[name="environment.darknessLevel"]');
  const row = native?.closest(".form-group");
  if (!native || !row) return;

  const scene = app.document;
  const current = Number(native.value);
  // No flag: show the nearest rung, write nothing until a pick.
  const stored = tierOf(scene);
  const tier = stored ?? tierFromDarkness(current);
  const drifted = stored !== null && Math.abs(current - levelFor(tier)) > EPSILON;
  const locked = scene.environment?.darknessLock === true;

  row.classList.add(HIDDEN_ROW);
  row.insertAdjacentHTML("beforebegin", markup(tier, drifted, locked));

  const group = root.querySelector(`.${MARKER}`);
  group.querySelector('[data-slot="darkness"]').replaceChildren(native);

  group.addEventListener("change", (event) => {
    if (applying) return;
    const select = event.target;
    if (select?.dataset?.drives !== "darkness") return;

    const next = Number(select.value);
    group.querySelector(`[name="${FLAG_PATH}"]`).value = next;

    applying = true;
    try {
      native.value = levelFor(next);
    } finally {
      applying = false;
    }
    // Core previews changes to `environment.*` fields (`scene-config.mjs:236`).
    native.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

/* -------------------------------------------- */

/** Scenes already warned about this session. */
const fogWarned = new Set();

/**
 * Warn the GM once per session per scene that shared fog is unsupported (decision LT-6): it would
 * explore what an umbra or withheld region hides from one observer. A warning, not a refusal.
 */
function warnSharedFog(scene) {
  if (!game.user?.isGM || !scene || fogWarned.has(scene.id)) return;
  if (scene.fog?.mode !== CONST.FOG_EXPLORATION_MODES.SHARED) return;
  fogWarned.add(scene.id);
  ui.notifications?.warn(t("Notify.SharedFog", { scene: scene.name }));
}

export function registerHooks() {
  Hooks.on("renderSceneConfig", (app, element) => {
    try {
      inject(app, element);
    } catch (error) {
      console.error(`${MODULE_ID} | scene config injection failed`, error);
    }
  });

  // The tier table changed: re-sync every tiered scene.
  Hooks.on(`${MODULE_ID}.tierTableChanged`, () => {
    syncAllScenes().then((report) => {
      if (report.updated || report.locked) {
        console.error(`${MODULE_ID} | scene light levels re-synced`, report);
      }
      if (report.locked) {
        ui.notifications?.warn(t("Notify.ScenesLocked", { count: report.locked }));
      }
    });
  });

  // Safety net for scenes created or imported under a different table.
  Hooks.on("canvasReady", () => {
    warnSharedFog(canvas?.scene);
    if (canvas?.scene) syncScenes([canvas.scene]);
    // Seed the announcer so arriving at a scene does not fire.
    if (canvas?.scene) {
      lastAnnounced.set(canvas.scene.id, tierOf(canvas.scene) ?? nearestTier(canvas.scene));
    }
  });

  // The API's change signal (§11.5). Every route to a new tier passes through here.
  Hooks.on("updateScene", (scene, changed) => {
    try {
      announceTierChange(scene, changed);
    } catch (error) {
      console.error(`${MODULE_ID} | scene tier hook failed`, error);
    }
  });
}

/** Debug readout: which scenes carry a tier, and whether their stored level matches it. */
export function status() {
  const rows = [];
  for (const scene of game.scenes?.contents ?? []) {
    const tier = tierOf(scene);
    if (tier === null) continue;
    const target = levelFor(tier);
    const current = scene.environment?.darknessLevel ?? 0;
    rows.push({
      name: scene.name,
      tier: TIER_NAME[tier],
      stored: +current.toFixed(4),
      shouldBe: +target.toFixed(4),
      matches: Math.abs(current - target) <= EPSILON,
      locked: scene.environment?.darknessLock === true,
    });
  }
  const report = {
    writer: isWriter(),
    withTier: rows.length,
    // Never set through the control; read by nearest rung and left alone.
    untiered: (game.scenes?.contents?.length ?? 0) - rows.length,
    scenes: rows,
  };
  console.error(`${MODULE_ID} | scene light levels`, report);
  return report;
}
