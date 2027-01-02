import test from "node:test";
import assert from "node:assert/strict";
import { TIER } from "../../src/scripts/model/tiers.mjs";
import { evaluate } from "../../src/scripts/model/evaluate.mjs";
import { source, scene } from "./lighting-scene.mjs";

const here = { x: 0, y: 0 };
const day = source("daylight", 4);
const deep = source("deeperDarkness");
const weak = source("light", 8);
const torch = source("torch", 5);

test("Daylight restores prevailing illumination across levels and orderings", () => {
  for (const level of [2, 3, 4, 9]) {
    const dark = source(level === 2 ? "darkness" : "deeperDarkness", 0, { level });
    for (const ambient of [TIER.DARK, TIER.DIM, TIER.NORMAL, TIER.BRIGHT]) {
      for (const sources of [[dark, day, weak], [weak, day, dark], [day, dark, source("daylight", 7)]]) {
        scene(sources, ambient);
        const result = evaluate(here);
        assert.equal(result.tier, ambient);
        assert.equal(result.negated.length, 1);
      }
    }
  }
});

test("mundane light returns, failed spells stay suppressed and overlap does not dispel", () => {
  scene([deep, day, weak, source("darkness"), torch]);
  assert.equal(evaluate(here).tier, TIER.NORMAL);
  assert.equal(evaluate(here).negated.length, 2);
  scene([deep, day, weak]);
  assert.equal(evaluate(here).tier, TIER.DARK);
  assert.equal(evaluate({ x: 63, y: 1 }).tier, TIER.BRIGHT);
  scene([deep, weak]);
  assert.equal(evaluate(here).tier, TIER.SUPERNATURAL_DARK);
});

test("a penetrating light keeps darkness in force and raises the reduced ambient once", () => {
  const strong = source("continualFlame", 30, { level: 4 });
  scene([day, strong, deep, torch, weak], TIER.NORMAL);
  assert.equal(evaluate(here).tier, TIER.DIM);
  assert.deepEqual(evaluate(here).negated, []);
  scene([day, deep, source("continualFlame", 10, { level: 4 })], TIER.BRIGHT);
  assert.equal(evaluate(here).tier, TIER.NORMAL);
});

test("low-light vision never extends magic opposition", () => {
  scene([deep, source("daylight", 150, {}, { multiplier: 2 })], TIER.DARK, true);
  assert.equal(evaluate(here).tier, TIER.SUPERNATURAL_DARK);
  scene([deep, day, source("continualFlame", 55, { level: 4 }, { multiplier: 2 })], TIER.DARK, true);
  assert.equal(evaluate(here).tier, TIER.DARK);
  assert.equal(evaluate(here).negated.length, 1);
});

test("inside and outside origins use the same local overlap rule", () => {
  for (const x of [0, 25]) {
    scene([source("darkness"), source("torch", x)]);
    assert.equal(evaluate(here).tier, TIER.DARK);
    assert.ok(evaluate({ x: 24, y: 1 }).tier > TIER.DARK);
  }
});
