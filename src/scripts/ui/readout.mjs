/**
 * The light-level readout. DESIGN.md §8.2 step 2.
 *
 * A cursor-following chip showing the light level under the pointer or a hovered token, and for
 * the GM why ("Dim, reduced from Normal by darkness"). Reads the model through `evaluate()`.
 * Independent of `pf1-light-level-tooltip`, which stays usable standalone.
 *
 * Plain DOM rather than ApplicationV2: a frameless chip that follows the pointer at frame rate.
 */

import { MODULE_ID, setSettingVisibility } from "../constants.mjs";
import { t } from "../i18n.mjs";
import { evaluate } from "../model/evaluate.mjs";
import { majorityIndex, majorityPoints } from "../sample.mjs";
import { TIER, tierLabel } from "../model/tiers.mjs";
import { viewerTier } from "../vision/perception.mjs";
import { PAINTED_HOOK, unseenAt } from "../render/paint.mjs";
import { roofAt } from "../render/roofs.mjs";
import { groundElevation } from "../render/darkness-shaders.mjs";
import { areaAt as sunkenAt } from "../model/sunken.mjs";

export const SETTING_ENABLED = "readoutEnabled";
export const SETTING_DETAIL = "readoutDetail";

/**
 * Whether the readout is the GM's alone. World scope, so Foundry hides it from players
 * (`applications/settings/config.mjs:67`).
 *
 * Defaults off, as does {@link SETTING_ENABLED}: available to everyone, shown to no one until asked.
 */
export const SETTING_DM_ONLY = "readoutGmOnly";

/** CSS modifier per tier, for the chip's color cue. */
const TIER_CLASS = {
  [TIER.SUPERNATURAL_DARK]: "supernatural",
  [TIER.DARK]: "dark",
  [TIER.DIM]: "dim",
  [TIER.NORMAL]: "normal",
  [TIER.BRIGHT]: "bright",
};

let element = null;
let hovered = null;
let pointer = { x: 0, y: 0 };
let frame = null;

/**
 * Is the pointer over the scene with nothing on top of it? Set from the `mousemove` target, the
 * topmost element, so any sheet, menu or HUD button over the board hides the chip.
 */
let overBoard = false;

const gmOnly = () => {
  try {
    return game.settings.get(MODULE_ID, SETTING_DM_ONLY) === true;
  } catch {
    return true;
  }
};

/**
 * Is the readout this user's to have at all? Separate from {@link showing}: the keybinding must
 * toggle the stored preference, not the effective answer.
 */
const available = () => game.user?.isGM === true || !gmOnly();

/** The user's own preference, whatever the GM has allowed. What the keybinding toggles. */
const showing = () => {
  try {
    return game.settings.get(MODULE_ID, SETTING_ENABLED) === true;
  } catch {
    return false;
  }
};

/**
 * Holds taken through the API ({@link hold}): while any is held the chip shows whatever the user's
 * own preference, which is left as it was. Never stored, so a reload or a crash cannot leave it on.
 */
let holds = 0;

/** Should the chip be on screen right now? */
const enabled = () => available() && (holds > 0 || showing());

/**
 * Shows the readout until the returned function is called (DESIGN.md §11.9): astora-mod's teleport
 * crosshair holds it while a shadow teleport is picked. The GM-only switch still applies. Releasing
 * twice is harmless.
 *
 * @returns {() => void} Release.
 */
export function hold() {
  holds += 1;
  resync();
  schedule();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    holds = Math.max(0, holds - 1);
    schedule();
  };
}

/* -------------------------------------------- */
/*  Token names                                 */
/* -------------------------------------------- */

/**
 * The name to show for a hovered token, without leaking what this user should not see.
 *
 * 1. `pf1-token-randomizer`'s obscured name, through its own `shouldObscure`/`getObscuredName`,
 *    when that module is active (looked up per call; a soft dependency).
 * 2. Foundry's nameplate visibility: a name hidden on the plate is hidden here.
 *
 * @param {Token} token - The placeable, not the document
 * @returns {string}
 */
function tokenLabel(token) {
  const doc = token?.document;
  if (!doc) return "";

  const tr = game.modules.get("pf1-token-randomizer");
  if (tr?.active && tr.api?.shouldObscure?.(doc)) {
    return tr.api.getObscuredName?.(doc) || "???";
  }

  if (game.user.isGM) return doc.name;
  if (doc.actor?.testUserPermission(game.user, CONST.DOCUMENT_OWNERSHIP_LEVELS.LIMITED)) {
    return doc.name;
  }
  // `HOVER` and `ALWAYS` show the plate to everyone.
  const shownToAll = [CONST.TOKEN_DISPLAY_MODES.HOVER, CONST.TOKEN_DISPLAY_MODES.ALWAYS];
  return shownToAll.includes(doc.displayName) ? doc.name : "???";
}

/**
 * GM-only in the feature as well as the menu: the cause of a level is not something a character can
 * know.
 */
const detailed = () => {
  try {
    if (!game.user?.isGM) return false;
    return game.settings.get(MODULE_ID, SETTING_DETAIL) === true;
  } catch {
    return false;
  }
};

/* -------------------------------------------- */
/*  Sampling                                    */
/* -------------------------------------------- */

/**
 * Light level for a token: the `"majority"` sample (§11.3.1), the highest level more than half of
 * its sample points reach, so the readout agrees with the API, attacks, and stealth.
 */
function evaluateToken(token) {
  const elevation = token.document.elevation ?? 0;
  const points = majorityPoints(token);
  if (!points.length) points.push({ x: token.center.x, y: token.center.y, elevation });
  const results = points
    .map((point) => ({ result: evaluate({ x: point.x, y: point.y, elevation }), point }))
    .sort((a, b) => b.result.B - a.result.B);
  const { result, point } = results[majorityIndex(results.length)];
  // Carry the chosen sample, so the umbra clamp applies where the level was measured.
  return { ...result, point: { x: point.x, y: point.y, elevation } };
}

/* -------------------------------------------- */
/*  Hover liveness                              */
/* -------------------------------------------- */

/**
 * Has this token stopped being hovered without `hoverToken` firing? Destruction and release of
 * control (which sets `hover = false` directly, `placeable-object.mjs:643`) both end a hover
 * silently (§10.6). Reads `token.hover`, not `canvas.tokens.hover`, which goes stale when tokens
 * overlap.
 *
 * @param {Token} token - The placeable, not the document
 * @returns {boolean}
 */
function hoverLost(token) {
  return token.destroyed || token.hover !== true;
}

/**
 * Re-derive the hovered token from the canvas, run when the readout is toggled (§10.6). Catches a
 * hover left stuck true by a `MouseInteractionManager` reset (`mouse-handler.mjs:435`). The
 * positional test applies only over the board, so a combat-tracker hover still reads out.
 */
function resync() {
  const candidate =
    hovered && !hoverLost(hovered)
      ? hovered
      : (canvas?.tokens?.placeables?.find((token) => !hoverLost(token)) ?? null);

  const point = canvas?.ready ? canvas.mousePosition : null;
  const left = overBoard && candidate && !candidate.bounds.contains(point?.x, point?.y);
  hovered = left ? null : candidate;
}

/* -------------------------------------------- */
/*  Rendering                                   */
/* -------------------------------------------- */

/** The explanation line. Null when no suppressor changed the answer. */
function reasonFor(result) {
  if (result.negated?.length) {
    if (result.winner) return t("Readout.CancelledWithRoom");
    return t(result.negated.length > 1 ? "Readout.CancelledMany" : "Readout.CancelledOne");
  }
  if (!result.winner) return null;
  if (!result.applied) return t("Readout.NoEffect");
  if (result.baselineTier > result.tier) {
    // Lower-cased to run on from "reduced from"; other languages can rephrase `Readout.ReducedFrom`.
    return t("Readout.ReducedFrom", { tier: tierLabel(result.baselineTier).toLowerCase() });
  }
  return t("Readout.Suppressed");
}

function update() {
  frame = null;
  if (!element) return;

  // See `hoverLost`.
  if (hovered && hoverLost(hovered)) hovered = null;

  // A live `hovered` passes without `overBoard`: combat-tracker and token-HUD hovers still read out.
  if (!enabled() || !canvas?.ready || (!overBoard && !hovered)) {
    element.style.display = "none";
    return;
  }

  let result;
  let label = null;
  // Elevation of a roof drawn over the cursor, or null. Cursor path only: a token is never on a roof.
  let roof = null;
  if (hovered) {
    result = evaluateToken(hovered);
    label = tokenLabel(hovered);
  } else {
    const point = canvas.mousePosition;
    if (!point) {
      element.style.display = "none";
      return;
    }
    // §6.2.12: report the roof's light, as the screen shows.
    roof = roofAt(point);
    // §3.6.1: over sunken ground, its floor.
    const floor = roof === null ? sunkenAt({ x: point.x, y: point.y })?.bottom : undefined;
    result = {
      ...evaluate({ x: point.x, y: point.y, elevation: floor ?? groundElevation() }, { roof }),
      point: { ...point, elevation: roof ?? floor ?? 0 },
    };
  }

  // Report what the view sees. `evaluate()` has no observer, so the viewer's umbra clamp (§4.3) is
  // applied here. `null` from `viewerTier` means god's eye: no clamp. Neither clamp reaches a roof
  // (§6.2.12).
  const seen = roof === null ? viewerTier(result.point) : null;
  const clamped = seen !== null && seen < result.tier ? seen : null;

  // The unseen clamp (§4.3.1, render-only in the model): ground the viewer cannot see reads at most
  // Dark, as a floor so a darker level is kept. Skipped for a token this user can see, which may stand
  // on unseen ground (sight over walls). A roof is unseen as fog (§4.3.3); only the withheld term is
  // skipped there.
  const tokenSeen = !!hovered && hovered.visible && !hovered.document.hidden;
  const unseen = !tokenSeen && unseenAt(result.point, { surface: roof !== null });
  const tierShown = unseen
    ? Math.min(clamped ?? result.tier, TIER.DARK)
    : (clamped ?? result.tier);

  const reason = detailed()
    ? unseen
      ? t("Readout.Unseen")
      : clamped !== null
        ? t("Readout.SeenThroughDarkness")
        : reasonFor(result)
    : null;

  element.className = `pf1-lighting-readout tier-${TIER_CLASS[tierShown] ?? "dark"}`;
  element.innerHTML = "";

  if (label) {
    const name = document.createElement("span");
    name.className = "readout-name";
    name.textContent = label;
    element.append(name);
  }

  const tier = document.createElement("span");
  tier.className = "readout-tier";
  tier.textContent = tierLabel(tierShown);
  element.append(tier);

  if (reason) {
    const note = document.createElement("span");
    note.className = "readout-reason";
    note.textContent = reason;
    element.append(note);
  }

  element.style.display = "flex";
  element.style.left = `${pointer.x + 16}px`;
  element.style.top = `${pointer.y + 16}px`;
}

/** Batch DOM work to one write per frame; mousemove fires above frame rate (§9.7). */
function schedule() {
  frame ??= requestAnimationFrame(update);
}

/* -------------------------------------------- */
/*  Wiring                                      */
/* -------------------------------------------- */

export function registerSettings() {
  game.settings.register(MODULE_ID, SETTING_ENABLED, {
    name: "PF1LIGHTING.Setting.readoutEnabled.Name",
    hint: "PF1LIGHTING.Setting.readoutEnabled.Hint",
    scope: "user",
    config: true,
    type: Boolean,
    // Off for everyone, GM included; one keypress turns it on.
    default: false,
    onChange: () => {
      // Toggling re-derives the hover; see `resync`.
      resync();
      schedule();
    },
  });

  game.settings.register(MODULE_ID, SETTING_DM_ONLY, {
    name: "PF1LIGHTING.Setting.readoutGmOnly.Name",
    hint: "PF1LIGHTING.Setting.readoutGmOnly.Hint",
    scope: "world",
    config: true,
    type: Boolean,
    // Off: players may turn the readout on.
    default: false,
    onChange: () => {
      // Hide the preference row from a player who no longer has the readout.
      syncVisibility();
      resync();
      schedule();
    },
  });

  game.settings.register(MODULE_ID, SETTING_DETAIL, {
    name: "PF1LIGHTING.Setting.readoutDetail.Name",
    hint: "PF1LIGHTING.Setting.readoutDetail.Hint",
    // World scope: hidden from players, and a table-wide choice.
    scope: "world",
    config: true,
    type: Boolean,
    default: true,
    onChange: () => schedule(),
  });
}

export function registerKeybindings() {
  game.keybindings.register(MODULE_ID, "toggleReadout", {
    name: "PF1LIGHTING.Keybind.toggleReadout.Name",
    hint: "PF1LIGHTING.Keybind.toggleReadout.Hint",
    // Alt+L, the same as `pf1-light-level-tooltip`, which this replaces.
    editable: [{ key: "KeyL", modifiers: ["Alt"] }],
    onDown: () => {
      // Not this user's: return `false` so the press falls through to other bindings.
      if (!available()) return false;

      const next = !showing();
      game.settings.set(MODULE_ID, SETTING_ENABLED, next);
      ui.notifications?.info(t(next ? "Notify.ReadoutShown" : "Notify.ReadoutHidden"));
      return true;
    },
    restricted: false,
    precedence: CONST.KEYBINDING_PRECEDENCE.NORMAL,
  });
}

/**
 * Hide the user-scoped preference row from a user who cannot have the readout. Foundry hides only
 * world settings from players. Re-run when the GM's switch changes.
 */
function syncVisibility() {
  setSettingVisibility(SETTING_ENABLED, available());
}

export function registerHooks() {
  Hooks.once("ready", () => {
    element = document.createElement("div");
    element.id = "pf1-lighting-readout";
    element.className = "pf1-lighting-readout";
    element.style.display = "none";
    document.body.append(element);

    const board = () => canvas?.app?.view ?? null;

    window.addEventListener("mousemove", (event) => {
      pointer = { x: event.clientX, y: event.clientY };
      overBoard = !!board() && event.target === board();
      schedule();
    });

    // Leaving the window fires no further `mousemove`.
    document.addEventListener("mouseleave", () => {
      overBoard = false;
      schedule();
    });

    syncVisibility();
  });

  Hooks.on("hoverToken", (token, isHovered) => {
    hovered = isHovered ? token : hovered === token ? null : hovered;
    schedule();
  });

  // The light under a still cursor can change (a token walks past, a door opens). `refreshToken` also
  // drives `hoverLost`: every silent hover end sets `refreshState`.
  Hooks.on("refreshToken", schedule);
  Hooks.on("refreshAmbientLight", schedule);
  Hooks.on("initializeLightSources", schedule);

  // Covers everything else the chip reports, the unseen clamp included.
  Hooks.on(PAINTED_HOOK, schedule);

  // Deletion and canvas teardown fire no `hoverToken`. Clearing here puts the chip back on the
  // cursor point at once.
  Hooks.on("deleteToken", (doc) => {
    // Compare documents: `token.id` reads through a placeable being torn down and can throw.
    if (hovered && (hovered.document === doc || hovered.document?.id === doc?.id)) hovered = null;
    // Always: the deleted token may have carried a light.
    schedule();
  });

  Hooks.on("canvasTearDown", () => {
    hovered = null;
  });
}
