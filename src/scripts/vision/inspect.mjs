/** On-demand, GM-only snapshot. Nothing here registers or controls a vision source. */
import { distanceBetween, pointOf, visionSourceFor } from "../api.mjs";
import { VISION_RANK } from "../constants.mjs";
import { evaluate } from "../model/evaluate.mjs";
import { ambientTier } from "../model/registry.mjs";
import { flag } from "../settings-cache.mjs";
import { SETTING_LLV_AMBIENT } from "./llv.mjs";
import { perceives, withProbe } from "./perception.mjs";

function attempt(fn) {
  try { return fn() ?? null; } catch { return null; }
}

function detection(source, target, config, tier) {
  const Mode = foundry.canvas.perception.DetectionMode;
  const modes = [];
  const savedFilter = target?.detectionFilter;
  try {
    for (const [id, mode] of Object.entries(source.object.document.detectionModes ?? {})) {
      if (!mode?.enabled) continue;
      const basic = id === "basicSight" || id === "lightPerception";
      if (!target && !basic) continue; // Core only runs special modes on tokens.
      const impl = CONFIG.Canvas.detectionModes?.[id];
      const sight = basic || (impl?.type != null && impl.type === Mode.DETECTION_TYPES.SIGHT);
      const kind = sight ? "Sight" : impl?.type == null ? "Unknown" : "Other";
      let success = null;
      if (basic && source.isBlinded) success = false;
      else if (impl && config && (!sight || tier !== null)) {
        success = attempt(() => impl.testVisibility(source, mode, config));
      }
      modes.push({ id, name: impl?.label ?? id, kind, success: typeof success === "boolean" ? success : null });
    }
    return modes;
  } finally {
    if (target && target.detectionFilter !== savedFilter) target.detectionFilter = savedFilter;
  }
}

function any(modes, kind) {
  const group = modes.filter(m => m.kind === kind);
  if (group.some(m => m.success)) return true;
  return group.length && group.every(m => m.success === false) ? false : null;
}

/** Returns only scalar results and mode labels. The scene control supplies live tokens. */
export function inspect(observer, target, location) {
  if (!game.user.isGM || !canvas.ready || !observer) return null;
  if (observer.isPreview || observer.destroyed || target?.isPreview || target?.destroyed) return null;
  const point = pointOf(target ?? location);
  const from = pointOf(observer);
  if (!point || !from || ![point.x, point.y, point.elevation].every(Number.isFinite)) return null;
  const rect = canvas.dimensions.sceneRect;
  if (!target && rect && !rect.contains(point.x, point.y)) return null;
  const report = {
    distance: attempt(() => distanceBetween(from, point)),
    ambient: attempt(() => ambientTier(point)),
    physical: attempt(() => evaluate(point, { vision: { lowLight: false } }).tier),
    perceived: null, wall: null, blocked: null, blinded: null,
    sight: null, other: null, modes: [], lightMismatch: false,
  };
  if (observer.document.sight?.enabled === false) return report;
  const { source, dispose } = visionSourceFor(observer, { quiet: true });
  try {
    if (!source?.los) return report;
    if (rect && rect.contains(point.x, point.y) !== rect.contains(source.x ?? from.x, source.y ?? from.y)) {
      return report; // Foundry excludes observers across the scene padding boundary.
    }
    report.blinded = !!source.isBlinded;
    const config = attempt(() => canvas.visibility._createVisibilityTestConfig([point], {
      object: target ?? null, tolerance: 0,
    }));
    const valid = config?.tests?.length === 1;
    if (valid) {
      const collision = options => foundry.canvas.perception.DetectionMode._testCollision(
        source, config.tests[0], { type: "sight", ...options }
      );
      report.wall = attempt(() => collision({ useThreshold: true, priority: VISION_RANK.PIERCING }));
      report.blocked = attempt(() => collision({}));
    }
    const raw = attempt(() => {
      const v = observer.actorVision ?? {};
      const lowLight = v.lowLight === true && game.settings.get("pf1", "systemVision") &&
        observer.document.getFlag?.("pf1", "customVisionRules") !== true;
      const vision = {
        lowLight, lowLightMultiplier: v.lowLightMultiplier,
        lowLightMultiplierBright: v.lowLightMultiplierBright,
        liftAmbient: lowLight && flag(SETTING_LLV_AMBIENT, true),
      };
      return evaluate(point, { vision }).tier;
    });
    withProbe(source, point, raw, tier => {
      report.perceived = tier;
      report.modes = detection(source, target, valid ? config : null, tier);
      // A registered detection mode may also use a different light model.
      // Keep its real verdict and explain the discrepancy to the GM.
      report.lightMismatch = report.modes.some(m => m.id === "lightPerception" && m.success === true)
        && attempt(() => perceives(point, source)) === false;
      report.sight = any(report.modes, "Sight");
      report.other = any(report.modes, "Other");
    });
    return report;
  } finally {
    dispose();
  }
}
