import assert from "node:assert/strict";
import { TIER } from "../../src/scripts/model/tiers.mjs";
import { evaluate } from "../../src/scripts/model/evaluate.mjs";
import * as field from "../../src/scripts/model/field.mjs";
import { at, geometryTests, scene, source } from "./lighting-scene.mjs";

const test = geometryTests();
const visible = (result, x) => at(result.cells, x, 0.5)
  .filter((cell) => cell.kind === "clip").map((cell) => cell.emitter.id).sort();

test("a cancelled region restores the torch alone and leaves the rest of the spell active", () => {
  const day = source("daylight", 90);
  const torch = source("torch", 4);
  const deep = source("deeperDarkness", 0, { level: 4 });
  const weak = source("light", 8);
  scene([day, torch, deep, weak]);
  const result = field.get();
  assert.deepEqual(visible(result, 0), [torch.sourceId]);
  assert.equal(at(result.shadowCells, 0, 0.5).length, 0);
  assert.equal(at(result.shadowCells, -40, 0.5)[0].tier, TIER.SUPERNATURAL_DARK);
  assert.deepEqual(visible(result, 75), [day.sourceId]);
  assert.equal(result.stats.droppedHoles, 0);
});

test("moving a penetrating source changes only the affected shadow and light polygons", () => {
  const flame = source("continualFlame", 30, { level: 4 });
  scene([source("daylight"), source("deeperDarkness"), source("torch"), flame]);
  const result = field.get();
  assert.deepEqual(visible(result, 0), [flame.sourceId]);
  assert.deepEqual(at(result.shadowCells, 0, 0.5).map((c) => c.tier), [TIER.DIM]);
  assert.deepEqual(at(result.shadowCells, 30, 0.5).map((c) => c.tier), [TIER.NORMAL]);
  assert.equal(at(result.shadowCells, -25, 0.5).length, 0);
  assert.equal(evaluate({ x: 0, y: 0.5 }).tier, TIER.DIM);
  Object.assign(flame, { x: 90, shape: source("continualFlame", 90).shape });
  assert.deepEqual(visible(field.get(), 0), ["torch.0.0"]);
  assert.equal(at(field.get().shadowCells, 0, 0.5).length, 0);
});

test("perceived extensions cannot pierce or negate outside the spell area", () => {
  const deep = source("deeperDarkness");
  const flame = source("continualFlame", 55, { level: 4 }, { multiplier: 2 });
  scene([deep, flame, source("daylight", 150, {}, { multiplier: 2 })], TIER.DARK, true);
  const result = field.compute();
  assert.deepEqual(visible(result, 0), []);
  assert.equal(at(result.shadowCells, 0, 0.5)[0].tier, TIER.SUPERNATURAL_DARK);
  assert.deepEqual(visible(result, 25), [flame.sourceId]);
  assert.deepEqual(visible(result, 40), [flame.sourceId]);
});

test("failed outer lights never contribute to a restored mundane stack", () => {
  const lights = [source("light", -30), source("light", 30), source("torch", 32)];
  scene([source("daylight"), source("deeperDarkness"), ...lights]);
  const { cells } = field.compute();
  assert.equal(at(cells, 0, 0.5).some((c) => c.kind === "stack"), false);
  assert.equal(evaluate({ x: 0, y: 0.5 }).tier, TIER.DIM);
});

test("a zero-step outer zone cannot prevent Daylight negation", () => {
  scene([source("daylight"), source("deeperDarkness"), source("light", 30, { level: 4, steps: 0 })]);
  assert.equal(evaluate({ x: 0, y: 0.5 }).tier, TIER.DARK);
  assert.equal(at(field.compute().shadowCells, 0, 0.5).length, 0);
});

test("darkness geometry and shadow rank follow the deeper reduction in either order", () => {
  const weak = source("light", 5);
  for (const level of [3, 4]) {
    const dark = source("darkness", 4, { level });
    const deep = source("deeperDarkness", -5);
    for (const sources of [[dark, deep, weak], [deep, dark, weak]]) {
      for (const ambient of [TIER.DARK, TIER.DIM, TIER.NORMAL, TIER.BRIGHT]) {
        scene(sources, ambient);
        const result = field.get();
        const expected = evaluate({ x: 0, y: 0.5 });
        const ground = at(result.cells, 0, 0.5).find((c) => c.kind === "dark");
        assert.equal(ground.suppressor.id, deep.sourceId);
        assert.equal(ground.tier, expected.tier);
        assert.deepEqual(at(result.shadowCells, 0, 0.5).map((c) => c.tier), [expected.tier]);
      }
    }
  }
});

test("a completely enclosed, lower-level effect still determines its own reduction", () => {
  const large = source("darkness", 0, { level: 4 }, { radii: { dim: 90 } });
  const small = source("deeperDarkness", 5);
  for (const level of [4, 5]) {
    const flame = source("continualFlame", 10, { level });
    scene([large, small, flame]);
    const result = field.compute();
    assert.deepEqual(visible(result, 0), level === 5 ? [flame.sourceId] : []);
    const tiers = (x) => at(result.shadowCells, x, 0.5).map((c) => c.tier);
    assert.deepEqual(tiers(0), [level === 5 ? TIER.NORMAL : TIER.SUPERNATURAL_DARK]);
    assert.deepEqual(tiers(75), [TIER.DARK]);
    assert.equal(result.stats.droppedHoles, 0);
  }
});

test("Daylight leaves a nonmagical reduction under the spells intact", () => {
  scene([source("darkness"), source("daylight"), source("darkness", 4, { level: 0 })], TIER.NORMAL);
  assert.equal(evaluate({ x: 0, y: 0.5 }).tier, TIER.DIM);
  const ground = at(field.compute().cells, 0, 0.5).find((c) => c.kind === "dark");
  assert.equal(ground.tier, TIER.DIM);
  assert.equal(ground.suppressor.level, 0);
});

test("outer areas can still raise a prior pair at its ceiling", () => {
  for (const cap of [TIER.NORMAL, TIER.DIM]) {
    const a = source("light", 30, { cap });
    const b = source("continualFlame", -30, { cap });
    const c = source("daylight", 90);
    for (const order of [[a, b, c], [b, a, c], [a, c, b], [b, c, a], [c, a, b], [c, b, a]]) {
      scene(order);
      const stacks = at(field.get().cells, 0, 0.5).filter((c) => c.kind === "stack");
      const expected = cap === TIER.NORMAL ? TIER.BRIGHT : TIER.NORMAL;
      assert.equal(Math.max(...stacks.map((c) => c.tier)), expected);
      assert.equal(evaluate({ x: 0, y: 0.5 }).tier, expected);
    }
  }
});

test("a fixed inner light provides the starting tier for another source’s band", () => {
  const inner = source("light", 5, { steps: 0 });
  const raise = source("daylight", 90);
  for (const sources of [[inner, raise], [raise, inner]]) {
    scene(sources);
    const stacks = field.compute().cells.filter((c) => c.kind === "stack");
    assert.deepEqual(at(stacks, 0, 0.5).map((c) => c.tier), [TIER.BRIGHT]);
    assert.deepEqual(at(stacks, -20, 0.5), []);
    assert.equal(evaluate({ x: 0, y: 0.5 }).tier, TIER.BRIGHT);
  }
});

test("only penetrating bands raise supernatural darkness and change shadow ranks", () => {
  const deep = source("deeperDarkness");
  const a = source("light", 30, { level: 4 });
  const b = source("continualFlame", -30, { level: 4 });
  scene([deep, a, b, source("torch", -32)]);
  const result = field.compute();
  const stacks = at(result.cells, 0, 0.5).filter((c) => c.kind === "stack");
  assert.deepEqual(stacks.map((c) => c.tier), [TIER.NORMAL]);
  assert.deepEqual(at(result.shadowCells, 0, 0.5).map((c) => c.tier), [TIER.NORMAL]);
  assert.equal(evaluate({ x: 0, y: 0.5 }).tier, TIER.NORMAL);
});

test("a darkness spell never brightens a nonmagically darkened room", () => {
  const room = source("darkness", 4, { level: 0, transform: { op: "clamp", max: TIER.DARK } });
  const dim = source("darkness", 0, { level: 0, transform: { op: "clamp", max: TIER.DIM } });
  const dark = source("darkness", 0);
  const deep = source("deeperDarkness", 1);
  for (const [sources, expected] of [
    [[room, dim], TIER.DARK], [[room, dark], TIER.DARK], [[dim, dark], TIER.DARK],
    [[room, dim, dark, deep], TIER.SUPERNATURAL_DARK],
    [[room, dim, deep, source("daylight")], TIER.DARK],
  ]) {
    for (const order of [sources, [...sources].reverse()]) {
      scene(order, TIER.BRIGHT);
      for (const x of [0.5, 8, 15]) {
        assert.equal(evaluate({ x, y: 0.5 }).tier, expected);
        const ground = at(field.get().cells, x, 0.5).filter(c => c.kind === "dark");
        assert.deepEqual(ground.map(c => c.tier), [expected]);
      }
    }
  }
  scene([room, dark], TIER.BRIGHT);
  assert.equal(evaluate({ x: -18, y: 0.5 }).tier, TIER.NORMAL);
  assert.equal(at(field.get().cells, -18, 0.5).find(c => c.kind === "dark").tier, TIER.NORMAL);
});

test("when another spell penetrates, higher-level Daylight also shines through ordinary Darkness", () => {
  const dark = source("darkness");
  const day = source("daylight", 4);
  const stronger = source("continualFlame", 10, { level: 3 });
  for (const order of [[day, dark, stronger], [stronger, dark, day]]) {
    scene(order);
    const result = evaluate({ x: 0, y: 0.5 });
    assert.equal(result.tier, TIER.BRIGHT);
    assert.equal(result.negated.length, 0);
    assert.deepEqual(visible(field.get(), 0), [stronger.sourceId, day.sourceId]);
  }
  scene([day, dark]);
  assert.equal(evaluate({ x: 0, y: 0.5 }).tier, TIER.DARK);
});

test("only magical Daylight can cancel, and ambient low light never lowers the baseline", () => {
  const dark = source("darkness");
  scene([source("torch", 4, { cancelsDarkness: true }), dark]);
  assert.deepEqual(visible(field.get(), 0), []);
  assert.equal(evaluate({ x: 0, y: 0.5 }).negated.length, 0);
  scene([source("daylight", 4), dark], TIER.DIM, true);
  const result = evaluate({ x: 0, y: 0.5 });
  assert.equal(result.tier, TIER.NORMAL);
  assert.equal(result.baselineTier, TIER.BRIGHT);
});

test("authored token-edge radius counts for penetration but low-light multiplication does not", () => {
  const token = source("continualFlame", 0, { level: 4 }, { multiplier: 2 });
  const doc = token.object.document;
  doc.documentName = "Token";
  doc.light = doc.config;
  delete doc.config;
  token.object.getLightRadius = feet => feet ? feet + 5 : 0;
  token.data.externalRadius = 5;
  scene([token, source("deeperDarkness")]);
  assert.deepEqual(visible(field.get(), 43), [token.sourceId]);
  assert.equal(evaluate({ x: 43, y: 0.5 }).tier, TIER.DIM);
  assert.deepEqual(visible(field.get(), 47), []);
  assert.equal(evaluate({ x: 47, y: 0.5 }).tier, TIER.SUPERNATURAL_DARK);
});

test("a moving Daylight updates spill geometry without treating identical sweeps as movement", async () => {
  const { oppositionGeometry } = await import("../../src/scripts/model/spill.mjs");
  const day = source("daylight", 0);
  scene([day, source("darkness")]);
  const first = oppositionGeometry();
  day.shape = source("daylight", 0).shape;
  assert.equal(oppositionGeometry(), first);
  Object.assign(day, { x: 150, shape: source("daylight", 150).shape });
  assert.notEqual(oppositionGeometry(), first);
});

test("a moving light leaves spill alone unless a Daylight is on the scene", async () => {
  const { oppositionGeometry } = await import("../../src/scripts/model/spill.mjs");
  for (const withDay of [false, true]) {
    const lamp = source("light", 60), shroud = source("darkness");
    scene([lamp, shroud, ...(withDay ? [source("daylight", 150)] : [])]);
    const first = oppositionGeometry();
    Object.assign(lamp, { x: 90, shape: source("light", 90).shape });
    assert.equal(oppositionGeometry() !== first, withDay);
    // The darkness itself always counts.
    const next = oppositionGeometry();
    Object.assign(shroud, { x: 20, shape: source("darkness", 20).shape });
    assert.notEqual(oppositionGeometry(), next);
  }
});

test("a penetrating dim light over darkened ground is not ambient even at equal brightness", () => {
  const shadow = source("darkness", 0, { level: 1 });
  const lamp = source("light", 0, { level: 2, emitTier: TIER.DIM, steps: 0, cap: TIER.DIM });
  const point = { x: 3, y: 3 };
  for (const lowLight of [false, true]) {
    for (const lights of [[lamp, shadow], [shadow, lamp]]) {
      scene(lights, TIER.DIM, lowLight);
      const result = evaluate(point);
      assert.equal(result.applied, false);
      assert.equal(result.tier, TIER.DIM);
      const { cells, shadowCells } = field.compute();
      assert.equal(at(cells, 3, 3).find(c => c.kind === "clip").emission.tier, TIER.DIM);
      assert.deepEqual(at(shadowCells, 3, 3).map(c => c.tier), [TIER.DIM]);
    }
  }
  // Daylight negation restores actual ambient dim and its low-light benefit.
  scene([shadow, source("daylight")], TIER.DIM, true);
  assert.equal(evaluate(point).tier, TIER.NORMAL);
});
