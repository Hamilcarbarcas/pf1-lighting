// Run with PF1_CLIPPER_PATH set to Foundry's clipper.js, or with clipper-lib@6.4.2 installed.
import assert from "node:assert/strict";
import { TIER, tierOf } from "../../src/scripts/model/tiers.mjs";
import { evaluate } from "../../src/scripts/model/evaluate.mjs";
import * as field from "../../src/scripts/model/field.mjs";
import * as registry from "../../src/scripts/model/registry.mjs";
import { at, geometryTests, scene, source } from "./lighting-scene.mjs";

const test = geometryTests();
const { DARK, DIM, NORMAL } = TIER;

/** The scene's Global Illumination checkbox. The update makes the registry stale, and nothing else. */
function setGlobal(active) {
  canvas.environment.globalLightSource.active = active;
  registry.invalidate();
}
const ground = ({ cells }, x) => at(cells, x, 0.5).find((c) => c.kind === "dark" || c.kind === "ambient").tier;

test("toggling global illumination refreshes the ground under a Darkness in both directions", () => {
  for (const first of [false, true]) {
    scene([source("darkness")], NORMAL);
    setGlobal(first);
    field.get();
    for (const active of [!first, first, !first]) {
      setGlobal(active);
      const tier = active ? DIM : DARK;
      assert.equal(evaluate({ x: 0, y: 0.5 }).tier, tier);
      assert.equal(ground(field.compute(), 0), tier, "fresh");
      assert.equal(ground(field.get(), 0), tier, "warm");
    }
  }
});

test("the warm field reports the ambient level global illumination supplies, with or without lights", () => {
  for (const lights of [[], [source("torch")], [source("darkness"), source("torch", 60)]]) {
    scene(lights, NORMAL);
    for (const active of [true, false, true]) {
      setGlobal(active);
      const warm = field.get(), fresh = field.compute();
      assert.equal(warm.stats.ambientB, fresh.stats.ambientB);
      assert.equal(tierOf(warm.stats.ambientB), active ? NORMAL : DARK);
      assert.equal(field.get(), warm);
    }
  }
});

test("a registry refresh that leaves global illumination alone keeps the field", () => {
  scene([source("darkness"), source("torch", 60)], NORMAL);
  for (const active of [true, false]) {
    setGlobal(active);
    const warm = field.get();
    setGlobal(active);
    assert.equal(field.get(), warm);
  }
});
