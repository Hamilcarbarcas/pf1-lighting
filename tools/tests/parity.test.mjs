import assert from "node:assert/strict";
import { at, geometryTests, scene, source } from "./lighting-scene.mjs";
import { compute } from "../../src/scripts/model/field.mjs";
import { evaluate } from "../../src/scripts/model/evaluate.mjs";
import { TIER, raiseTier } from "../../src/scripts/model/tiers.mjs";

const test = geometryTests();

// Reconstruct what the geometric cells supply, without using contest.stack().
function cellTier(cell, x, y) {
  if (cell.kind !== "clip" && cell.kind !== "reduced") return cell.tier;
  const { emission, emitter: { source } } = cell;
  if (emission.inner > 0 && Math.hypot(source.x - x, source.y - y) <= emission.inner) return emission.tier;
  return raiseTier(cell.base, emission.steps, emission.cap);
}

test("point results match light and shadow polygons throughout partial overlaps", () => {
  let samples = 0;
  for (const ambient of [TIER.DARK, TIER.DIM, TIER.NORMAL, TIER.BRIGHT]) {
    for (const llv of [false, true]) {
      const options = { multiplier: llv ? 2 : 1 };
      const all = [
        source("daylight", 80, {}, options), source("torch", -30, {}, options),
        source("light", 38, {}, options), source("continualFlame", 48, { level: 4 }, options),
        source("daylight", -45, {}, options), source("darkness", -18, { level: 4 }),
        source("deeperDarkness", 16), source("darkness", 28),
      ];
      for (const lights of [all, all.slice(0, 5), all.slice(1), all.slice(2)]) {
        scene(lights, ambient, llv);
        const { cells, shadowCells } = compute();
        for (let x = -152.5; x <= 152.5; x += 3.75) {
          for (let y = -65.5; y < 65; y += 4.75) {
            // Omit the polygon approximation strip and deliberate one-pixel sliver filter.
            if (lights.some((s) => [s.radius, s.data.bright, s.object.document.config.dim]
              .some((r) => Math.abs(Math.hypot(s.x - x, s.y - y) - r) < 1.15))) continue;
            const point = evaluate({ x, y });
            const tier = Math.max(...at(cells, x, y).map((cell) => cellTier(cell, x, y)));
            const shadows = at(shadowCells, x, y);
            assert.equal(tier, point.tier, `illumination at ${x}, ${y}, ambient ${ambient}, LLV ${llv}`);
            assert.equal(shadows.length > 0, !!point.winner);
            for (const shadow of shadows) assert.equal(shadow.tier, tier);
            samples++;
          }
        }
      }
    }
  }
  assert.ok(samples >= 64000);
});
