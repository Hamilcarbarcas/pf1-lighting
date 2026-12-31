// Run with node --test tools/tests/low-light.test.mjs. Use a small scene with the sample inside every source.
import assert from "node:assert/strict";
import test from "node:test";
import { evaluate } from "../../src/scripts/model/evaluate.mjs";
import { BUILT_IN } from "../../src/scripts/model/presets.mjs";
import { invalidate, setLowLightProbe } from "../../src/scripts/model/registry.mjs";
import { TIER, TIER_TO_DARKNESS } from "../../src/scripts/model/tiers.mjs";

const sky = { active: true, sourceId: "sky" };
function source(name, config = {}) {
  const preset = BUILT_IN[name];
  return {
    active: true, sourceId: name, x: 0, y: 0,
    data: preset.light,
    shape: { points: [-20, -20, 20, -20, 20, 20, -20, 20], contains: () => true },
    object: { document: { getFlag: (_, key) => key === "config" ? { ...preset.config, ...config } : undefined } },
  };
}

function sample(lowLight, light, darkness) {
  globalThis.canvas = {
    dimensions: { distance: 5, size: 5 },
    environment: { darknessLevel: TIER_TO_DARKNESS[TIER.DIM], globalLightSource: sky },
    effects: { lightSources: light ? [sky, light] : [sky], darknessSources: darkness ? [darkness] : [] },
  };
  setLowLightProbe(() => lowLight);
  invalidate();
  return evaluate({ x: 3, y: 3 });
}

test("a stronger spell restoring Dim on darkened ground does not get the ambient lift", () => {
  const spell = source("light", { level: 3, emitTier: TIER.DIM, steps: 0, cap: TIER.DIM });
  const darkness = source("darkness");
  assert.equal(sample(true, spell).tier, TIER.NORMAL);
  assert.equal(sample(true, null, darkness).tier, TIER.DARK);
  assert.equal(sample(false, spell, darkness).tier, TIER.DIM);
  const result = sample(true, spell, darkness);
  assert.ok(result.winner);
  assert.equal(result.applied, false);
  assert.equal(result.tier, TIER.DIM);
});

test("a surviving Dim clamp still governs ground with a Dim baseline", () => {
  const clamp = source("darkness", { transform: { op: "clamp", max: TIER.DIM } });
  assert.equal(sample(false, null, clamp).tier, TIER.DIM);
  assert.equal(sample(true, null, clamp).tier, TIER.DIM);
});

test("open and restored ambient Dim retain the low-light benefit", () => {
  assert.equal(sample(false).tier, TIER.DIM);
  assert.equal(sample(true).tier, TIER.NORMAL);
  const restored = sample(true, source("daylight"), source("darkness"));
  assert.equal(restored.negated.length, 1);
  assert.equal(restored.tier, TIER.NORMAL);
});
