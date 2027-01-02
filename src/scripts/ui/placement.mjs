import { t } from "../i18n.mjs";
import * as companion from "../model/companion.mjs";

let cancelPreview;

/** A single local gesture. No documents, sources, perception updates or socket previews. */
export function pickPoint(draw, accept, valid = () => true) {
  cancelPreview?.();
  const view = canvas.app.view;
  const ink = new PIXI.Graphics();
  ink.eventMode = "none";
  canvas.interface.addChild(ink);
  const listeners = new AbortController();
  const listen = (event, handler) => window.addEventListener(event, handler, {
    capture: true, signal: listeners.signal,
  });
  const stop = event => {
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  const point = event => canvas.canvasCoordinatesFromClient({ x: event.clientX, y: event.clientY });
  const finish = () => {
    listeners.abort();
    Hooks.off("canvasTearDown", finish);
    ink.parent?.removeChild(ink);
    if (!ink.destroyed) ink.destroy();
    cancelPreview = null;
  };
  cancelPreview = finish;
  Hooks.on("canvasTearDown", finish);
  listen("blur", finish);
  listen("keydown", event => {
    if (event.key === "Escape") { stop(event); finish(); }
  });
  listen("contextmenu", event => {
    if (event.target === view) { stop(event); finish(); }
  });
  listen("pointermove", event => {
    if (event.target !== view) return;
    if (!valid()) return finish();
    ink.clear();
    draw(ink, point(event));
  });
  listen("pointerdown", event => {
    if (event.target !== view || ![0, 2].includes(event.button)) return;
    stop(event);
    if (!valid()) return finish();
    if (event.button !== 0) return finish();
    const destination = point(event);
    finish();
    accept(destination);
  });
}

export async function placeControl({ anchor, record, key, operation }) {
  const doc = await fromUuid(anchor);
  const current = () => companion.list(doc).find(r => r.id === record && r.docId === key);
  const valid = () => doc && canvas.ready && doc.parent === canvas.scene && fromUuidSync(anchor) === doc &&
    companion.canMove(doc, current());
  if (!valid()) return;
  async function commit(destination) {
    try {
      if (!valid() || !await companion.move(anchor, record, key, destination)) {
        ui.notifications.warn(t("Effects.Unavailable"));
      }
    } catch {
      ui.notifications.warn(t("Effects.Unavailable"));
    }
  }
  if (operation === "Return") return commit(null);
  const attach = operation === "Attach";
  if (!attach && operation !== "Drop") return;
  const candidate = point => {
    const matches = canvas.tokens.placeables.filter(token => !token.isPreview && !token.destroyed &&
      token.isVisible !== false && companion.canAttach(doc, token.document) && token.bounds.contains(point.x, point.y));
    return matches.length === 1 ? matches[0] : null;
  };
  ui.notifications.info(t(attach ? "Effects.AttachHint" : "Effects.DropHint"));
  pickPoint((ink, point) => {
    const token = attach ? candidate(point) : null;
    const allowed = attach ? !!token : !!companion.placementAt(doc, current(), point);
    const center = token?.center ?? point;
    ink.lineStyle(2, allowed ? 0xffd17a : 0xcc4545, 0.95);
    ink.drawCircle(center.x, center.y, canvas.grid.size / 5);
  }, point => {
    if (!attach && companion.placementAt(doc, current(), point)) return commit({ x: point.x, y: point.y });
    if (!attach) return ui.notifications.warn(t("Effects.Unavailable"));
    const token = candidate(point);
    if (token) return commit({ tokenId: token.id });
    ui.notifications.warn(t("Effects.Unavailable"));
  }, valid);
}
