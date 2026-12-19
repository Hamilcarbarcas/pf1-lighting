/**
 * Wall and token heights, from whichever module provides them.
 *
 * @remarks
 * pf1-cover-and-sight publishes `api.heights`, which answers from the wall-height module while that is
 * active and from its own engine otherwise. When pf1-cover-and-sight is not active, wall-height is read
 * directly, as before. With neither, there are no heights: every wall is unbounded and every token emits
 * from its elevation. This module takes no dependency on either.
 */

const COVER_ID = "pf1-cover-and-sight";
const WALL_HEIGHT_ID = "wall-height";

const finiteOr = (value, fallback) => {
  if (value === null || value === undefined || value === "") return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
};

/** wall-height read directly, for worlds without pf1-cover-and-sight. */
const wallHeightOnly = {
  sceneOn: (scene) => scene?.flags?.[WALL_HEIGHT_ID]?.advancedVision ?? true,
  wallBounds(wall) {
    const { top, bottom } = globalThis.WallHeight.getWallBounds(wall);
    return { bottom: finiteOr(bottom, -Infinity), top: finiteOr(top, Infinity) };
  },
  eyeOf: (tokenOrDoc) => (tokenOrDoc?.object ?? tokenOrDoc)?.losHeight,
};

/** The height provider's readers, or null without one. */
function provider() {
  const cover = game.modules.get(COVER_ID);
  if (cover?.active && cover.api?.heights?.ready?.()) return cover.api.heights;
  if (game.modules.get(WALL_HEIGHT_ID)?.active && typeof globalThis.WallHeight?.getWallBounds === "function") {
    return wallHeightOnly;
  }
  return null;
}

/** Whether walls and tokens have heights at all. */
export const heightsOn = () => provider() !== null;

/** Heights on and not switched off for this scene. */
export const sceneHeightsOn = (scene = canvas.scene) => provider()?.sceneOn(scene) ?? false;

/** A wall's (or a solid tile stand-in's) bottom and top; unbounded without heights. */
export function wallBounds(wall) {
  const p = provider();
  if (!p || !wall) return { bottom: -Infinity, top: Infinity };
  try {
    return p.wallBounds(wall);
  } catch (_) {
    return { bottom: -Infinity, top: Infinity };
  }
}

/** The elevation a token sees and emits from, or undefined without heights. */
export const eyeOf = (tokenOrDoc) => provider()?.eyeOf(tokenOrDoc);

/** Whether a changed world setting moves every token's eye height. */
export const isEyeSetting = (key) => (typeof key === "string")
  && (key.startsWith(`${WALL_HEIGHT_ID}.`)
    || [`${COVER_ID}.autoTokenHeight`, `${COVER_ID}.defaultTokenHeight`, `${COVER_ID}.tokenHeightMultiplier`].includes(key));
