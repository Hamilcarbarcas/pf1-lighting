import { t } from "../i18n.mjs";
import * as companion from "../model/companion.mjs";

// Foundry uses screen coordinates and a downward zero for limited-angle sweeps.
export function bearing(origin, point) {
  const x = point.x - origin.x, y = point.y - origin.y;
  if (!Number.isFinite(x + y) || (!x && !y)) return null;
  return (Math.atan2(y, x) * 180 / Math.PI + 270) % 360;
}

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

export async function aimControl({ anchor, record, key, follow }) {
  const doc = await fromUuid(anchor);
  if (!doc || !canvas.ready || doc.parent !== canvas.scene) return;
  const current = () => companion.list(doc).find(r => r.id === record && r.docId === key);
  const effect = current();
  if (!companion.canAim(doc, effect)) return;
  async function commit(angle) {
    try {
      if (!await companion.aim(anchor, record, key, angle)) ui.notifications.warn(t("Effects.Unavailable"));
    } catch {
      ui.notifications.warn(t("Effects.Unavailable"));
    }
  }
  if (follow === "true") {
    cancelPreview?.();
    return commit(null);
  }

  const origin = () => companion.emissionPoint(doc, current());
  const { bright, dim, angle } = effect.light;
  const half = angle * Math.PI / 360;
  const scale = canvas.dimensions.distancePixels;
  ui.notifications.info(t("Effects.AimHint"));
  pickPoint((ink, point) => {
    const start = origin();
    const degrees = bearing(start, point);
    if (degrees === null) return;
    const middle = (degrees + 90) * Math.PI / 180;
    ink.lineStyle(2, 0xffd17a, 0.95);
    for (const radius of new Set([Math.max(dim || 0, bright || 0), bright])) {
      if (!(radius > 0)) continue;
      ink.beginFill(0xffd17a, 0.14);
      ink.moveTo(start.x, start.y);
      ink.arc(start.x, start.y, radius * scale, middle - half, middle + half);
      ink.lineTo(start.x, start.y);
      ink.endFill();
    }
  }, point => {
    const degrees = bearing(origin(), point);
    if (degrees !== null) return commit(degrees);
  }, () => {
    if (!canvas.ready || doc.parent !== canvas.scene || fromUuidSync(anchor) !== doc) return false;
    const latest = current();
    // A refresh can reuse the same id with a differently shaped light.
    return companion.canAim(doc, latest) && latest.light.angle === angle &&
      latest.light.bright === bright && latest.light.dim === dim;
  });
}
