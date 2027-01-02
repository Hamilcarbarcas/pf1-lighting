import { test } from "node:test";
import assert from "node:assert/strict";
import { bearing, pickPoint } from "../../src/scripts/ui/aim.mjs";
import * as field from "../../src/scripts/model/field.mjs";
import { at as cellsAt, geometryTests, source, scene } from "./lighting-scene.mjs";
import { TIER } from "../../src/scripts/model/tiers.mjs";
import { evaluate } from "../../src/scripts/model/evaluate.mjs";
import { contributionAt, emissionOf, ZONE } from "../../src/scripts/model/ramp.mjs";

geometryTests()("the bullseye respects core's wall-clipped cone, normal cap and range boundaries", () => {
  const lamp = source("lanternBullseye");
  const emission = emissionOf(lamp);
  assert.equal(contributionAt(60, emission).zone, ZONE.INNER);
  assert.equal(contributionAt(60.01, emission).zone, ZONE.BAND);
  assert.equal(contributionAt(120, emission).zone, ZONE.BAND);
  assert.equal(contributionAt(120.01, emission).zone, ZONE.NONE);
  assert.equal(emission.cap, TIER.NORMAL);
  assert.equal(emission.steps, 1);
  // Model a right-facing 90° sweep with a wall blocking its lower half past x=40.
  lamp.shape = new PIXI.Polygon([0,0, 84,-84, 120,0, 40,0, 40,40]);
  scene([lamp]);
  const at = (x, y) => evaluate({ x, y }).tier;
  assert.equal(at(30, 29), TIER.NORMAL);
  assert.equal(at(30, 31), TIER.DARK);
  assert.equal(at(80, 1), TIER.DARK);
  assert.equal(at(80, -1), TIER.DIM);
  assert.equal(at(-2, 0), TIER.DARK);
  const cells = field.get().cells;
  for (const [x, y] of [[30,29], [30,31], [80,1], [80,-1], [-2,0]]) {
    assert.equal(cellsAt(cells, x, y).some(c => c.kind === "clip"), at(x,y) > TIER.DARK);
  }
  scene([lamp], TIER.NORMAL);
  assert.equal(at(80, -1), TIER.NORMAL);
});

test("preview is local and only a confirming click accepts a coordinate", () => {
  const hooks = {};
  globalThis.Hooks = { on: (name, fn) => { hooks[name] = fn; }, off: name => { delete hooks[name]; } };
  globalThis.canvas = {};
  const start = { x: 0, y: 0 };
  assert.deepEqual([[0,1],[-1,0],[0,-1],[1,0],[0,0]].map(([x,y]) =>
    bearing(start, { x, y })), [0, 90, 180, 270, null]);
  let destroyed = 0, previews = 0, accepted = 0;
  globalThis.window = new EventTarget();
  globalThis.PIXI = { Graphics: class { clear() {} destroy() { destroyed++; } } };
  canvas.app = { view: window };
  canvas.interface = { addChild() {} };
  canvas.canvasCoordinatesFromClient = p => p;
  function send(type, data = {}) {
    window.dispatchEvent(Object.assign(new Event(type), data));
  }
  const run = () => pickPoint(() => previews++, () => accepted++);
  run();
  send("pointermove");
  send("keydown", { key: "Escape" });
  send("pointerdown", { button: 0 });
  assert.equal(previews, 1);
  assert.equal(accepted, 0);
  run();
  send("contextmenu");
  run();
  hooks.canvasTearDown();
  assert.equal(accepted, 0);
  run();
  send("pointerdown", { button: 0 });
  send("pointerdown", { button: 0 });
  assert.equal(accepted, 1);
  assert.equal(destroyed, 4);
  run();
  send("pointerdown", { button: 2 });
  send("pointerdown", { button: 0 });
  assert.equal(accepted, 1);
  pickPoint(() => previews++, () => accepted++, () => false);
  send("pointermove");
  send("pointerdown", { button: 0 });
  assert.equal(accepted, 1);
  assert.equal(previews, 1);
  assert.equal(destroyed, 6);
  run();
  run(); // The second preview replaces the first.
  send("blur");
  send("pointerdown", { button: 0 });
  assert.equal(destroyed, 8);
  assert.equal(accepted, 1);
});
