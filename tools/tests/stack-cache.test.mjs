import assert from "node:assert/strict";
import { TIER } from "../../src/scripts/model/tiers.mjs";
import { compute } from "../../src/scripts/model/field.mjs";
import { rampsFrom } from "../../src/scripts/render/light-ramps.mjs";
import { evaluate } from "../../src/scripts/model/evaluate.mjs";
import { at, geometryTests, scene, source } from "./lighting-scene.mjs";

const test = geometryTests();
const overlaps = () => compute().cells.filter(c => c.kind === "stack");

test("moving Daylight clips each fresh overlap once when the shadow stays inside", () => {
  const day = source("daylight", 90);
  const dark = source("darkness", 8);
  const torches = Array.from({ length: 8 }, (_, i) =>
    source("torch", 30 * Math.cos(i * Math.PI / 4), {}, { y: 30 * Math.sin(i * Math.PI / 4) }));
  scene([day, ...torches, dark]);
  const first = compute();
  const count = first.cells.filter(c => c.kind === "stack").length;
  assert.ok(count > 80);
  // A second cut on all 28 pairs and 16 individual bands/cores would
  // raise the initial cost to 140 polygon operations and each move to 96.
  assert.ok(first.stats.ops < 120);
  for (const x of [94, 95, 90]) {
    Object.assign(day, { x, shape: source("daylight", x).shape });
    const { cells, stats } = compute();
    assert.ok(stats.ops < 75);
    assert.equal(stats.droppedHoles, 0);
    assert.ok(at(cells, 0, 22.5).some(c => c.tier === TIER.BRIGHT));
    assert.equal(evaluate({ x: 0, y: 22.5 }).tier, TIER.BRIGHT);
    const again = compute();
    assert.ok(again.stats.ops < 10);
    for (const [i, c] of cells.entries()) {
      if (c.kind === "stack") assert.equal(again.cells[i].polygon, c.polygon);
    }
  }
  for (const x of [7, 6, 8]) {
    Object.assign(dark, { x, shape: source("darkness", x).shape });
    const { stats } = compute();
    if (x !== 7) assert.ok(stats.ops < 60);
  }
});

test("a cut tangent to Daylight has the same contour before and after the shadow moves", () => {
  const dark = source("darkness");
  const lights = Array.from({ length: 6 }, (_, i) =>
    source("torch", Math.round(300 * Math.cos(i * Math.PI / 3)) / 10, {},
      { y: Math.round(300 * Math.sin(i * Math.PI / 3)) / 10 }));
  scene([...lights, source("daylight", 100), dark]);
  const contours = () => overlaps().map(c => [c.polygon.points, ...(c.holes ?? []).map(h => h.points)]);
  const initial = contours();
  Object.assign(dark, { x: 4, shape: source("darkness", 4).shape });
  assert.notDeepEqual(contours(), initial);
  Object.assign(dark, { x: 0, shape: source("darkness").shape });
  assert.deepEqual(contours(), initial);
});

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

test("Daylight cut across the inner rim reuses only an identical footprint", () => {
  const dark = source("darkness", 11);
  scene([source("torch", -26), source("torch", 26), source("daylight", 90), dark]);
  // The same two rings remain, but their vertices change when the shadow
  // moves. At -8 ft the torch core gains and loses Daylight's increase.
  for (const [x, bright] of [[11, false], [13, true], [11, false]]) {
    Object.assign(dark, { x, shape: source("darkness", x).shape });
    const first = overlaps();
    const again = overlaps();
    assert.ok(first.some(c => c.tier === TIER.BRIGHT && c.emitters.length === 3));
    assert.equal(again.length, first.length);
    for (const [i, cell] of again.entries()) assert.equal(cell.polygon, first[i].polygon);
    assert.equal(at(again, -8, 0.3).some(c => c.tier === TIER.BRIGHT), bright);
    assert.equal(evaluate({ x: -8, y: 0.3 }).tier, bright ? TIER.BRIGHT : TIER.NORMAL);
  }
});

test("opposite sides of a three-band overlap follow a cut crossing Daylight's rim", () => {
  const dark = source("darkness", 13);
  scene([source("torch", -26), source("torch", 26), source("daylight", 90), dark]);
  for (const y of [-10, 10, -10]) {
    Object.assign(dark, { y, shape: source("darkness", 13, {}, { y }).shape });
    const cells = overlaps();
    for (const sample of [-22.5, 22.5]) {
      const tier = sample * y > 0 ? TIER.NORMAL : TIER.BRIGHT;
      const hits = at(cells, 0, sample);
      assert.equal(Math.max(...hits.map(c => c.tier)), tier);
      assert.equal(evaluate({ x: 0, y: sample }).tier, tier);
    }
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
