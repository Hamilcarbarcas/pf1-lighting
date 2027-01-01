/**
 * Sight edges derived from the model, not from source shapes. DESIGN.md §4.3, §4.5.2.
 *
 * `PointDarknessSource#_createEdges` traces only the raw polygon, but where a darkness is in effect
 * differs: daylight cancels parts (§4.1.2), and a two-band suppressor (§3.3.1) casts two strengths.
 * So edges come from `field()` cells, unioned per umbra rank first (cells tile a darkness, and
 * their shared boundaries are not real). Union holes are real and emitted.
 *
 * A post-field pass that requests vision only: requesting lighting would close the loop §8.3 warns
 * about, and light sweeps ignore these edges.
 */

import { MODULE_ID, umbraRank } from "../constants.mjs";
import { CLIPPER_SCALE, toClipperPath } from "../geometry.mjs";
import * as field from "../model/field.mjs";
import { castsUmbra } from "../model/contest.mjs";

/** Every edge this module owns is keyed under this, so reconciliation never touches a wall. */
const EDGE_PREFIX = `${MODULE_ID}.umbra`;

/**
 * Ids currently registered in `canvas.edges`, the viewed level's edges. Edges belong to a Level and
 * outlive a canvas draw on v14, so these are removed at teardown, while `canvas.edges` still points
 * at the old level, and forgotten when core rebuilds the scene's edges itself (`initializeEdges`).
 */
let owned = new Set();

/** The field object the current edges were derived from. */
let lastField = null;

let scheduled = false;
let lastStats = null;

/** Cell kinds inside a suppressor's effective region: `dark` covers all of it since §4.1.1a. */
const SUPPRESSED_KINDS = new Set(["dark"]);

function unionPaths(paths) {
  if (!paths.length) return [];
  const c = new ClipperLib.Clipper();
  c.AddPaths(paths, ClipperLib.PolyType.ptSubject, true);
  const solution = new ClipperLib.Paths();
  c.Execute(
    ClipperLib.ClipType.ctUnion,
    solution,
    ClipperLib.PolyFillType.pftNonZero,
    ClipperLib.PolyFillType.pftNonZero
  );
  return solution;
}

/**
 * Group the field's suppressed cells into one union per umbra rank.
 *
 * @returns {Map<number, {X: number, Y: number}[][]>} rank → union paths
 */
function ringsByRank(cells) {
  const byRank = new Map();

  for (const cell of cells) {
    if (!SUPPRESSED_KINDS.has(cell.kind)) continue;
    if (!cell.suppressor || !castsUmbra(cell.suppressor)) continue;

    // Rank from this region's resolved tier (§4.3), so a lit patch casts a weaker umbra.
    const rank = umbraRank(cell.tier);
    if (rank <= 0) continue;

    const path = toClipperPath(cell.polygon, CLIPPER_SCALE);
    if (path.length < 3) continue;

    if (!byRank.has(rank)) byRank.set(rank, []);
    byRank.get(rank).push(path);
  }

  for (const [rank, paths] of byRank) byRank.set(rank, unionPaths(paths));
  return byRank;
}

/** Drop every owned edge. */
export function clear() {
  for (const id of owned) canvas?.edges?.delete(id);
  owned = new Set();
  lastField = null;
}

/**
 * Rebuild the edges from the current field.
 *
 * @param {object} [options]
 * @param {boolean} [options.force]
 * @returns {object|null} stats, or null if nothing was done
 */
export function sync({ force = false } = {}) {
  if (!canvas?.ready || !canvas.edges || !canvas.scene?.initializedEdges) return null;

  const current = field.get();
  if (!force && current === lastField) return lastStats;
  lastField = current;

  const t0 = performance.now();
  const byRank = ringsByRank(current.shadowCells);

  const next = new Set();
  const Edge = foundry.canvas.geometry.edges.Edge;
  let count = 0;
  let changed = false;

  for (const [rank, rings] of byRank) {
    for (let r = 0; r < rings.length; r++) {
      const ring = rings[r];
      for (let i = 0; i < ring.length; i++) {
        const a = ring[i];
        const b = ring[(i + 1) % ring.length];
        const id = `${EDGE_PREFIX}.${rank}.${r}.${i}`;
        next.add(id);
        count++;
        const ax = a.X / CLIPPER_SCALE;
        const ay = a.Y / CLIPPER_SCALE;
        const bx = b.X / CLIPPER_SCALE;
        const by = b.Y / CLIPPER_SCALE;
        // The rank is in the id, so an edge with the same ends is the same edge.
        const old = canvas.edges.get(id);
        if (old && (old.a.x === ax) && (old.a.y === ay) && (old.b.x === bx) && (old.b.y === by)) continue;
        changed = true;

        canvas.edges.set(
          id,
          new Edge(
            { x: ax, y: ay },
            { x: bx, y: by },
            {
              id,
              // Core's type for source-made edges; sweeps drop unknown types (`clockwise-sweep.mjs:162-174`).
              type: "source",
              // Light passes through, keeping the contest's unsuppressed baseline (§4.1.1 path 1);
              // darkness too, so one darkness does not stop at another's umbra.
              light: CONST.EDGE_SENSE_TYPES.NONE,
              darkness: CONST.EDGE_SENSE_TYPES.NONE,
              sight: CONST.EDGE_SENSE_TYPES.NORMAL,
              // Bidirectional: one-way edges facing away are ignored (`clockwise-sweep.mjs:250-253`),
              // which would delete the 360° umbra from inside a darkness (§4.3).
              direction: CONST.EDGE_DIRECTIONS.BOTH,
              priority: rank,
            }
          )
        );
      }
    }
  }

  // Reconcile, not rebuild: an unchanged scene does no deletion work.
  for (const id of owned) {
    if (next.has(id)) continue;
    canvas.edges.delete(id);
    changed = true;
  }
  owned = next;

  lastStats = {
    ranks: [...byRank.keys()].sort(),
    rings: [...byRank.values()].reduce((n, rings) => n + rings.length, 0),
    // Every sight sweep pays per edge; watch this if vision slows.
    edges: count,
    ms: Math.round((performance.now() - t0) * 100) / 100,
    changed,
  };

  // Vision only (§8.3), and only on a change: `initializeVision` re-sweeps every observer (§9.14).
  if (changed) canvas.perception.update({ initializeVision: true, refreshVision: true });

  return lastStats;
}

/** Coalesce to one sync per frame; the driving hooks fire well above frame rate. */
export function schedule() {
  if (scheduled) return;
  scheduled = true;
  requestAnimationFrame(() => {
    scheduled = false;
    sync();
  });
}

export function stats() {
  const report = lastStats ?? sync({ force: true });
  console.error("PF1 Lighting | umbra edges", report);
  return report;
}

export function registerHooks() {
  // Same hooks as the renderer: `initializeLightSources` misses a moving light-bearing token
  // (`placeables/token.mjs:792-798`). `sync` early-outs on an unchanged field.
  for (const hook of [
    "initializeLightSources",
    "canvasReady",
    "refreshAmbientLight",
    "refreshToken",
  ]) {
    Hooks.on(hook, () => schedule());
  }

  Hooks.on("canvasTearDown", () => clear());

  // Core cleared every level's edges, ours included: forget the ids and put them back once.
  Hooks.on("initializeEdges", (scene) => {
    if (scene !== canvas?.scene) return;
    owned = new Set();
    lastField = null;
    schedule();
  });
}
