import assert from "node:assert/strict";
import { at, geometryTests, scene, source } from "./lighting-scene.mjs";
import * as field from "../../src/scripts/model/field.mjs";
import * as sunken from "../../src/scripts/model/sunken.mjs";
import { evaluate } from "../../src/scripts/model/evaluate.mjs";
import { TIER, raiseTier } from "../../src/scripts/model/tiers.mjs";

const test = geometryTests();
const { DARK, DIM, NORMAL } = TIER;
function setup(t, lights, bottom, { ambient = DARK } = {}) {
  scene(lights, ambient);
  canvas.ready = true;
  canvas.perception = { update() {} };
  const polygons = [new PIXI.Polygon([-55, -65, 55, -65, 55, 65, -55, 65])];
  const pit = { polygons, bottom, top: 0 };
  t.after(sunken.register("test", () => [pit]));
  return pit;
}

function check(x, expected) {
  const point = { x, y: 0.5 };
  assert.equal(evaluate(point).tier, expected, "query at " + x);
  const cells = at(field.get().cells, x, point.y);
  const levels = cells.map(c => {
    if (c.kind !== "clip" && c.kind !== "reduced") return c.tier;
    const e = c.emission;
    const d = Math.hypot(x - c.emitter.source.x, point.y - c.emitter.source.y);
    return e.inner > 0 && d <= e.inner ? e.tier : raiseTier(c.base, e.steps, e.cap);
  });
  assert.equal(Math.max(...levels), expected, "painted field at " + x);
  return cells;
}

test("penetrating lights stack on a reached floor only and never seed the unreachable part", t => {
  const lamps = [source("light", -1, { level: 4 }), source("light", 1, { level: 4 })];
  setup(t, [...lamps, source("darkness", 10)], -36);
  assert.ok(check(9, NORMAL).some(c => c.kind === "stack"));
  check(16, NORMAL);
  check(18, DIM);
  check(19, DARK);
});

test("a low-light extension cannot negate Deeper Darkness below Daylight's authored reach", t => {
  const day = source("daylight", 0, {}, { multiplier: 2 });
  const pit = setup(t, [day, source("deeperDarkness")], -115, { ambient: NORMAL });
  check(25, NORMAL);
  check(40, DARK);
  assert.equal(evaluate({ x: 40, y: 0.5, elevation: 0 }).tier, NORMAL);
  assert.equal(at(field.get().shadowCells, 40, 0.5)[0].tier, DARK);
  pit.bottom = -10;
  sunken.invalidate();
  check(40, NORMAL);
});

test("raising Daylight above a pit changes its opposition even with an unchanged outline", t => {
  const sun = Object.assign(source("daylight", 0, {}, { multiplier: 2 }), { elevation: 0 });
  setup(t, [sun, source("deeperDarkness")], -100, { ambient: NORMAL });
  check(40, NORMAL);
  sun.elevation = 17;
  check(40, DARK);
  sun.elevation = 0;
  check(40, NORMAL);
});

test("only the projected part of a fixed light can raise the start of a band on a pit floor", t => {
  const lamp = source("light", 0, { steps: 0 }, { radii: { bright: 80, dim: 80 } });
  const pit = setup(t, [lamp, source("daylight")], -70);
  assert.ok(check(10, TIER.BRIGHT).some(c => c.kind === "stack"));
  check(50, DIM);
  pit.bottom = -85;
  sunken.invalidate();
  check(10, DIM);
});
