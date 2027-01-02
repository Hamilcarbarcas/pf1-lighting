/** A GM snapshot of physical illumination. No live documents leave the inspection. */
import { ambientTierAt } from "./areas.mjs";
import { countsAsDaylight, magicalDarkness, mundaneDarkness, pierces, stack } from "./contest.mjs";
import { evaluate } from "./evaluate.mjs";
import { table } from "./presets.mjs";
import { ambientTier } from "./registry.mjs";
import { ZONE } from "./ramp.mjs";
import { resolveTier, tierOf, TIER } from "./tiers.mjs";

const capOf = e => e.cap ?? e.tier ?? TIER.NORMAL;

// Compare whole groups using the installed stacking rule. Removing one light
// from a tie would incorrectly give the last light credit for the shared gain.
// Keep spell cancellation and penetration fixed during these comparisons.
function increases(trace, result) {
  const { inputs, reduced } = trace;
  // As in contest(), a bare transformed ground keeps the suppressor's floor.
  function level(entries) {
    if (reduced != null && entries.length <= 1) {
      return resolveTier(reduced, { floor: result.winner?.floor });
    }
    return tierOf(stack(entries));
  }
  const fixed = level(inputs.filter(e => e.zone !== ZONE.BAND));
  const groups = new Map();
  for (const e of inputs) {
    if (e.zone !== ZONE.BAND) continue;
    const cap = capOf(e);
    if (!groups.has(cap)) {
      const without = level(inputs.filter(i => i.zone !== ZONE.BAND || capOf(i) !== cap));
      const reason = without < result.tier ? "Increase" : fixed >= cap ? "Ceiling" : "Overlap";
      groups.set(cap, { cap, without, reason, count: 0, steps: 0 });
    }
    const group = groups.get(cap);
    group.count++;
    group.steps += e.steps;
  }
  return { fixed, groups };
}

export function explain(point, labels = new Map()) {
  if (!game.user.isGM || !canvas.ready || !point) return null;
  const { x, y, elevation = 0 } = point;
  if (![x, y, elevation].every(Number.isFinite) || !canvas.dimensions.sceneRect.contains(x, y)) return null;

  const scene = ambientTier();
  const areas = [];
  const local = ambientTierAt(point, scene, { trace: areas });
  const trace = { excluded: new Map() };
  const result = evaluate({ x, y, elevation }, { vision: { lowLight: false, trace } });
  const { winner, negated, emitters, suppressors } = result;
  const { fixed, groups } = increases(trace, result);
  const global = emitters.find(e => e.isGlobal);
  const presets = table();
  function identity(e) {
    const doc = e.source?.object?.document;
    const label = labels.get(e.id) || doc?.name || presets[e.preset]?.label;
    return { id: String(e.id), name: label ? String(label) : null, level: e.level ?? 0 };
  }

  const blocker = trace.blocker;
  const opposed = blocker && magicalDarkness(blocker);
  const lights = emitters.filter(e => !e.isGlobal).map(e => {
    const light = identity(e);
    const excluded = trace.excluded.get(e);
    if (excluded) return { ...light, reason: excluded };
    light.restored = negated.length > 0 && e.kind === "mundane";
    light.penetrates = !!opposed && pierces(e, blocker);
    if (e.zone === ZONE.BAND) {
      const cap = capOf(e);
      return { ...light, reason: groups.get(cap).reason, cap, steps: e.steps };
    }
    return { ...light, reason: e.tier < fixed ? "Outshone" : "Fixed", tier: e.tier };
  });

  const base = resolveTier(trace.base, { floor: trace.room?.source.floor });
  const darkness = suppressors.map(s => {
    const info = identity(s);
    if (negated.includes(s)) return { ...info, reason: "Negated" };
    if (s === trace.room?.source) {
      return { ...info, reason: "Room", before: tierOf(trace.room.before), after: base };
    }
    if (s !== winner) return { ...info, reason: "NoStack" };
    return {
      ...info, reason: mundaneDarkness(s) ? "Room" : "Reduction",
      before: base, after: resolveTier(trace.reduced, { floor: s.floor }),
    };
  });

  return {
    scene, local, global: !!global, blockedAmbient: !!global && trace.excluded.has(global),
    areas: areas.map(({ area, before, after }) => ({
      name: area.region?.name ?? null, derived: !!area.derived, mode: area.mode, tier: area.tier, before, after,
    })),
    blocker: blocker?.level > 0 ? identity(blocker) : null,
    daylight: negated.length > 0,
    ordinaryDaylight: !!opposed && !negated.length &&
      emitters.some(e => countsAsDaylight(e) && e.inSpellArea !== false),
    darkness, lights, groups: Array.from(groups.values()), fixed, physical: result.tier,
  };
}
