/**
 * Wall and token heights, from pf1-cover-and-sight.
 *
 * @remarks
 * On Foundry v14 pf1-cover-and-sight is the height engine (wall-height has no v14 version) and
 * publishes `api.heights`. Without it there are no heights: every wall is unbounded and every token
 * emits from core's light origin. This module takes no dependency on it.
 */

const COVER_ID = "pf1-cover-and-sight";

const UNBOUNDED = Object.freeze({ bottom: -Infinity, top: Infinity });

/** pf1-cover-and-sight's height readers, or null without it. */
function provider() {
  const cover = game.modules.get(COVER_ID);
  return (cover?.active && cover.api?.heights?.ready?.()) ? cover.api.heights : null;
}

/** Whether walls and tokens have heights at all. */
export const heightsOn = () => provider() !== null;

/** Heights on and not switched off for this scene. */
export const sceneHeightsOn = (scene = canvas.scene) => provider()?.sceneOn(scene) ?? false;

/**
 * The document behind a wall edge: the WallDocument (`edge.object` on v14), or the stand-in a solid
 * tile's edges carry.
 */
export const ownerOf = (edge) => provider()?.ownerOf?.(edge) ?? edge?.object ?? null;

/** A wall's (or a solid tile stand-in's) bottom and top; unbounded without heights. */
export function wallBounds(wall) {
  const p = provider();
  if (!p || !wall) return { ...UNBOUNDED };
  try {
    return p.wallBounds(wall);
  } catch (_) {
    return { ...UNBOUNDED };
  }
}

/** A wall edge's bottom and top; other edges, and every edge without heights, are unbounded. */
export const edgeBounds = (edge) => ((edge?.type === "wall") ? wallBounds(ownerOf(edge)) : { ...UNBOUNDED });

/** The elevation a token sees and emits from, or undefined without heights. */
export const eyeOf = (tokenOrDoc) => provider()?.eyeOf(tokenOrDoc);

/** Whether a changed world setting moves every token's eye height. */
export const isEyeSetting = (key) => (typeof key === "string")
  && [`${COVER_ID}.autoTokenHeight`, `${COVER_ID}.defaultTokenHeight`, `${COVER_ID}.tokenHeightMultiplier`].includes(key);
