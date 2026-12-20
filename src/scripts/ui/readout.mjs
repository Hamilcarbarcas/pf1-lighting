/**
 * The light-level readout — DESIGN.md §8.2 step 2.
 *
 * A fresh implementation against this module's API, not a reparenting of
 * `pf1-light-level-tooltip`; that module stays alive standalone for anyone using it.
 *
 * Two things it does that the standalone cannot, both because it reads the model rather than
 * re-deriving light from Foundry's source data:
 *
 *   - The level under the cursor, continuously, not only on token hover.
 *   - Why: "Dim, reduced from Normal by darkness" rather than just "Dim". The model already
 *     computes the baseline and the deciding suppressor (§4.1), and throwing that away at the last
 *     step would waste the point of `evaluate()`.
 *
 * It is also the first consumer of the public API, which proves the API usable before the renderer
 * depends on it. Two model bugs during development were found by reading `evaluate()` output by
 * hand and noticing a wrong number; this puts that on screen continuously instead.
 *
 * Plain DOM rather than ApplicationV2: a cursor-following chip with no frame, header, interaction
 * or lifecycle worth managing. ApplicationV2 buys nothing and fights the one thing that matters,
 * following the pointer at frame rate.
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

export const SETTING_ENABLED = "readoutEnabled";
export const SETTING_DETAIL = "readoutDetail";

/**
 * Whether the readout is the GM's alone.
 *
 * @remarks
 * World scope. Foundry hides a world-scoped setting from non-GM clients outright
 * (`applications/settings/config.mjs:67`), so the scope does the GM-only half of the job for free.
 *
 * Defaults off since 2026-08-29, reversing the original. The old default was on, on the argument
 * that the light level is information a player's character has to work out, so the GM should opt
 * players in. That argument was answered by the other half of the pair instead:
 * {@link SETTING_ENABLED} now defaults off as well, so nobody including the GM sees the chip until
 * they ask, and this switch decides only whether a player is allowed to ask. Withholding the
 * permission as well made the feature invisible twice over.
 *
 * The two defaults are load-bearing together and neither reads correctly alone: available to
 * everyone, shown to no one.
 */
export const SETTING_DM_ONLY = "readoutGmOnly";

/** CSS modifier per tier, so the chip can carry a colour cue. */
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
 * Is the pointer over the scene itself, with nothing on top of it?
 *
 * @remarks
 * The chip used to follow the cursor across sheets, dialogs and the sidebar, reporting the light
 * level at whatever canvas position happened to be underneath (2026-08-26). It is a readout of the
 * scene and has no business being drawn over a character sheet.
 *
 * Answered from the `mousemove` target rather than by hit-testing rectangles, which makes
 * no-window-in-the-way fall out for free: the target is the topmost element under the pointer, so
 * anything drawn over the board — a sheet, a menu, a tooltip, the HUD's buttons — reports itself
 * instead of `#board` and the chip goes away.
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
 * Is the readout this user's to have at all?
 *
 * @remarks
 * Kept separate from {@link showing}, and the first version's failure to is instructive: the hotkey
 * toggled on and never off (2026-08-26). One function answering both questions returns `false` for
 * a player under the GM-only switch however their own preference is stored, so `!enabled()` is
 * permanently `true` and the keybinding writes `true` every press. A toggle must read the thing it
 * writes, which is never the effective answer when that has a second term in it.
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
 * The name to show for a hovered token, never leaking what this user should not see.
 *
 * @remarks
 * The chip is the module's only player-facing surface that prints a token's name, so it is the only
 * place this can leak from — the probes and the overlay are console tools, and the canvas nameplate
 * is already substituted by the randomizer itself.
 *
 * Two layers, in order, answering different questions:
 *
 * 1. `pf1-token-randomizer`'s obscured name, if that module is present and its gate applies. A DM
 *    authors a replacement name on a token and the module shows it to anyone below Observer; a
 *    feature printing `token.name` instead hands back the real one. Routed through its own
 *    `shouldObscure`/`getObscuredName` rather than re-reading the flags, so the policy lives in one
 *    place and cannot drift — which that module's own comment asks for.
 * 2. Foundry's native nameplate visibility, which applies with or without that module. A token whose
 *    nameplate is hidden from a player is not a token whose name should appear in a tooltip six
 *    inches away.
 *
 * A soft tie-in and nothing more: no manifest relationship, no notification, no startup check. The
 * module is looked up per call and its absence is simply the first layer not applying. `tr?.active`
 * matters as well as `tr?.api` — an installed-but-disabled module keeps its entry in `game.modules`
 * and, its API being assigned at its own `setup`, would have no `api` to call anyway.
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
  // `HOVER` and `ALWAYS` show the plate to everyone; the owner-only and control-only modes are the
  // ones worth hiding a name for.
  const shownToAll = [CONST.TOKEN_DISPLAY_MODES.HOVER, CONST.TOKEN_DISPLAY_MODES.ALWAYS];
  return shownToAll.includes(doc.displayName) ? doc.name : "???";
}

/**
 * @remarks
 * GM-gated in the feature as well as the menu. The world scope already hides the control from
 * players; this makes it impossible for the explanation to reach one even when the GM has shared the
 * readout. The why — reduced from normal, darkness cancelled by daylight — is a statement about
 * causes the character has no way to know, which is a different thing from the level itself.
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
  // The chosen sample is carried out, so the umbra clamp applies where the level was measured.
  return { ...result, point: { x: point.x, y: point.y, elevation } };
}

/* -------------------------------------------- */
/*  Hover liveness                              */
/* -------------------------------------------- */

/**
 * Has this token stopped being the hovered one without the hook saying so?
 *
 * @remarks
 * Two Foundry paths end a hover without firing `hoverToken`, and both froze the chip on a token's
 * name and level until it was hovered again (§10.6): destruction, and release of control, which
 * assigns `hover = false` directly (`placeable-object.mjs:643`) and so silences the later hover-out
 * as well.
 *
 * `token.hover` rather than `canvas.tokens.hover`: it is the flag `_onHoverOut` gates the hook on,
 * and the layer's pointer is nulled unconditionally, so it goes stale when two tokens overlap.
 *
 * @param {Token} token - The placeable, not the document
 * @returns {boolean}
 */
function hoverLost(token) {
  return token.destroyed || token.hover !== true;
}

/**
 * Re-derive the hovered token from the canvas instead of from the hook stream.
 *
 * @remarks
 * The escape hatch, run when the readout is switched off and on (§10.6). {@link hoverLost} clears a
 * stale reference by itself, so this is for the residual — a hover left stuck *true* by a
 * `MouseInteractionManager` state reset (`mouse-handler.mjs:435`) — which only a positional test can
 * see through. That test is restricted to a pointer on the board, so hovering a combatant row still
 * reads out its token.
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

/**
 * The explanatory half of the chip.
 *
 * Deliberately says nothing when nothing happened. A suppressor that is merely present is not news;
 * one that changed the answer is.
 */
function reasonFor(result) {
  if (result.negated?.length) {
    return t(result.negated.length > 1 ? "Readout.CancelledMany" : "Readout.CancelledOne");
  }
  if (!result.winner) return null;
  if (!result.applied) return t("Readout.NoEffect");
  if (result.baselineTier > result.tier) {
    // Lower-cased here rather than carrying a second set of tier strings: the chip runs the sentence
    // on from "reduced from", and a language where that is wrong wants its own phrasing for the
    // whole line, which `Readout.ReducedFrom` is free to give it.
    return t("Readout.ReducedFrom", { tier: tierLabel(result.baselineTier).toLowerCase() });
  }
  return t("Readout.Suppressed");
}

function update() {
  frame = null;
  if (!element) return;

  // A hovered token can stop being hovered without saying so — see `hoverLost`.
  if (hovered && hoverLost(hovered)) hovered = null;

  // `hovered` is allowed through without `overBoard`: a token can be hovered from the combat tracker
  // or with the pointer over the token HUD, and its level is the answer in both cases. The exemption
  // rests on `hovered` being live, which is `hoverLost`'s job above, not `overBoard`'s.
  if (!enabled() || !canvas?.ready || (!overBoard && !hovered)) {
    element.style.display = "none";
    return;
  }

  let result;
  let label = null;
  // Elevation of a roof drawn over the cursor, or null. A hovered token is under any roof, never on
  // it, so only the cursor path asks.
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
    // §6.2.12. The screen shows the roof's light there, not the room's, and so must the chip.
    roof = roofAt(point);
    result = {
      ...evaluate({ x: point.x, y: point.y, elevation: groundElevation() }, { roof }),
      point: { ...point, elevation: roof ?? 0 },
    };
  }

  // The readout is a view, so it reports what the view sees. `evaluate()` is god's eye with no
  // observer, so it cannot know a darkness lies between the selected token and this point (§4.3) —
  // which is why the chip went on calling a lit room bright while the screen correctly had it
  // shadowed. The model was never wrong; the readout asked the wrong one of its two questions.
  //
  // `null` means god's eye, where there is no observer and so no clamp, and the raw tier is then the
  // right answer rather than a fallback.
  //
  // Neither clamp reaches a roof: both are painted at ground and fail its depth test (§6.2.12).
  const seen = roof === null ? viewerTier(result.point) : null;
  const clamped = seen !== null && seen < result.tier ? seen : null;

  // The second half of the same argument, and the term the umbra clamp does not cover: a wall.
  // `viewerTier` asks the model, and §4.3.1's unseen clamp is deliberately render-only, so ground the
  // viewer simply cannot see was reported at whatever the model says is there while the screen drew
  // it dark. Applied as a floor rather than an assignment, for the reason `applyShadows` skips cells
  // already below a clamp: a supernatural darkness behind a wall is not made brighter by the wall.
  //
  // Not for a token this user can see, though. A token seen over a wall (astora-mod's sight over walls)
  // stands on ground the viewer cannot see, so the floor would call it Dark whatever light it stands
  // in; the token itself is what is seen, and its light is the answer (reported 2026-10-08).
  //
  // A roof is unseen the same way, out of every view and not revealed (§4.3.3), which the screen
  // draws as fog whatever light falls on it. Only the withheld term is skipped there, being ground.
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

/**
 * Batch DOM work to one write per frame.
 *
 * `evaluate` is 0.0025 ms (§9.7), so the model could be queried on every mousemove event without
 * noticing. Layout and paint could not, and mousemove fires well above frame rate.
 */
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
    // Off for everyone, GM included (2026-08-29). A per-user preference with a keybinding, so the
    // cost of it being off is one keypress and the cost of it being on is a chip following the
    // cursor of somebody who never asked for one.
    default: false,
    onChange: () => {
      // Off and on again is the escape hatch, so the toggle re-derives the hover rather than
      // resuming with whatever it was holding. See `resync`.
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
    // Off — players may have the readout if they turn it on. See the note on the constant.
    default: false,
    onChange: () => {
      // A player who may no longer have the readout must not keep a row for it: the switch takes
      // the feature away, so it takes its control surface with it.
      syncVisibility();
      resync();
      schedule();
    },
  });

  game.settings.register(MODULE_ID, SETTING_DETAIL, {
    name: "PF1LIGHTING.Setting.readoutDetail.Name",
    hint: "PF1LIGHTING.Setting.readoutDetail.Hint",
    // World rather than client, and the scope does two jobs: it hides the control from players
    // (`applications/settings/config.mjs:67`), and it says what the setting is — whether
    // explanations exist at this table, not whether one GM likes seeing them.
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
    // Alt+L matches `pf1-light-level-tooltip`'s binding, deliberately: this replaces it, and Foundry
    // fires both if that module is also active and bound the same way.
    editable: [{ key: "KeyL", modifiers: ["Alt"] }],
    onDown: () => {
      // Not consumed when the readout is not this user's to toggle. Returning `false` lets the press
      // fall through to any lower-precedence binding — `pf1-light-level-tooltip` binds the same
      // chord — which beats a notification saying no.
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
 * Take the readout's own row away from a user who cannot have the readout.
 *
 * @remarks
 * `SETTING_ENABLED` is user-scoped, being a personal preference, so Foundry's own rule about
 * hiding world settings from players does not reach it and a player under the GM-only switch was
 * left with a control that did nothing (2026-08-26). Re-run whenever the GM's switch changes rather
 * than only at `ready`, since it can change while a player is looking at it.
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

    // Leaving the window entirely fires no further `mousemove`, so without this the chip stays where
    // it was last drawn.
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

  // The light under a stationary cursor can change without the cursor moving — a lit token walking
  // past, a door opening, dawn breaking. Cheap to cover: `update` is rAF-batched and `evaluate` is
  // 0.0025 ms, so re-running on these costs nothing.
  //
  // `refreshToken` also drives `hoverLost`: every path that ends a hover silently sets `refreshState`
  // on the way through, so the guard runs at once rather than waiting for the pointer to move.
  Hooks.on("refreshToken", schedule);
  Hooks.on("refreshAmbientLight", schedule);
  Hooks.on("initializeLightSources", schedule);

  // The picture changing is the one signal that covers everything the chip now reports, the unseen
  // clamp included — a door opening moves the line of sight under a stationary cursor without moving
  // a token or a light.
  Hooks.on(PAINTED_HOOK, schedule);

  // A token can stop being hovered by being deleted or by the canvas going away, neither of which
  // fires `hoverToken`.
  //
  // Deletion was named here and not handled: deleting a hovered token froze the tooltip at that
  // value until another token was hovered (2026-08-29). The chip did not merely go stale — `update`
  // kept re-evaluating a destroyed placeable, and the next `hoverToken(true)` was the only thing
  // that could replace it.
  //
  // Cleared on `deleteToken` rather than left to `update`'s liveness guard, the two answering
  // different questions: the guard stops a destroyed token being read, this puts the chip back on
  // the point under the cursor, which is what it would have shown had the token never been there.
  Hooks.on("deleteToken", (doc) => {
    // Identity through the document, never through `token.id`. `PlaceableObject#id` is a getter for
    // `this.document.id`, and the placeable is being torn down around this hook, so the convenient
    // test is the one that can throw inside a hook callback.
    if (hovered && (hovered.document === doc || hovered.document?.id === doc?.id)) hovered = null;
    // Unconditional rather than only for the hovered case: the token may have been carrying a light,
    // so the level under the cursor can change whichever token went. It also covers an identity test
    // that missed — `update`'s liveness guard then clears the reference, but only if something asks
    // it to run.
    schedule();
  });

  Hooks.on("canvasTearDown", () => {
    hovered = null;
  });
}
