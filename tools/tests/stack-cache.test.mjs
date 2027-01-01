import assert from "node:assert/strict";
import { TIER } from "../../src/scripts/model/tiers.mjs";
import { compute } from "../../src/scripts/model/field.mjs";
import { rampsFrom } from "../../src/scripts/render/light-ramps.mjs";
import { evaluate } from "../../src/scripts/model/evaluate.mjs";
import { at, geometryTests, scene, source } from "./lighting-scene.mjs";

const test = geometryTests();
const overlaps = () => compute().cells.filter(c => c.kind === "stack");

test("moving a light only reuses overlap polygons of stationary contributors", () => {
  const moving = source("torch", -30);
  scene([moving, source("torch", 30), source("daylight", 90)]);
  const old = overlaps();
  const polygons = new Set(old.map(cell => cell.polygon));
  assert.ok(old.some(cell => cell.emitters.length === 3));
  Object.assign(moving, { x: -28, shape: source("torch", -28).shape });
  const updated = overlaps();
  assert.ok(updated.some(c => polygons.has(c.polygon)));
  assert.ok(updated.some(c => !polygons.has(c.polygon)));
  for (const cell of updated) {
    assert.equal(polygons.has(cell.polygon), !cell.emitters.some(e => e.source === moving));
  }
});

test("a moving cut inside Daylight invalidates only the affected stack geometry", () => {
  const dark = source("darkness");
  scene([source("torch", -26), source("torch", 26), source("daylight", 90), dark]);
  const first = overlaps();
  const again = overlaps();
  assert.ok(first.some(c => c.emitters.length === 3 && c.tier === TIER.BRIGHT));
  assert.equal(again.length, first.length);
  for (const [i, c] of again.entries()) assert.equal(c.polygon, first[i].polygon);

  // Move the hole, cross the band edge, then restore the original footprint.
  for (const [x, expected] of [[0, true], [7, false], [11, false], [48, true], [0, true]]) {
    Object.assign(dark, { x, shape: source("darkness", x).shape });
    const cells = overlaps();
    assert.equal(at(cells, 22, 0.3).some(c => c.tier === TIER.BRIGHT), expected);
    assert.equal(evaluate({ x: 22, y: 0.3 }).tier, expected ? TIER.BRIGHT : TIER.NORMAL);
    assert.equal(at(cells, 0, 0.3).some(c => c.tier === TIER.BRIGHT), x === 48);
  }
});

test("reusing ramp vertices updates the stack ID and the lowest contributor's height", () => {
  // Only the buffers' identity matters here. Do not require a GPU or a PIXI runtime.
  globalThis.game = { settings: { get: () => true } };
  PIXI.Rectangle = class {};
  PIXI.utils = { earcut: () => [0, 1, 2] };
  const lights = [source("torch", -30), source("torch", 30), source("daylight", 90)];
  scene(lights);
  const cells = overlaps();
  const before = rampsFrom(cells, TIER.DARK);
  assert.equal(before.length, cells.length);
  for (const [i, light] of lights.entries()) light.elevation = i + 5;
  const reordered = overlaps().reverse();
  const after = rampsFrom(reordered, TIER.DARK);
  assert.equal(after.length, before.length);
  for (const [i, ramp] of after.entries()) {
    const old = before[before.length - i - 1];
    assert.equal(ramp.vertices, old.vertices);
    assert.equal(ramp.id, before[i].id);
    assert.equal(ramp.elevation, Math.min(...reordered[i].emitters.map(e => e.source.elevation)));
    assert.equal(old.elevation, 0);
  }
});
