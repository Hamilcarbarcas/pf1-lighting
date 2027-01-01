// Run with PF1_CLIPPER_PATH set to Foundry's clipper.js, or with clipper-lib@6.4.2 installed.
import assert from "node:assert/strict";
import { TIER, stepTier } from "../../src/scripts/model/tiers.mjs";
import { evaluate } from "../../src/scripts/model/evaluate.mjs";
import * as field from "../../src/scripts/model/field.mjs";
import * as registry from "../../src/scripts/model/registry.mjs";
import { at, geometryTests, scene, source } from "./lighting-scene.mjs";

const test = geometryTests();
const { DARK, DIM, NORMAL } = TIER;
const total = (x = 0) => source("darkness", x, { eligibility: "preset:total" });

/** What Foundry does to a moving source: new coordinates, a new shape, no registry refresh. */
function move(light, x, y = 0) {
  const name = light.sourceId.split(".")[0];
  Object.assign(light, { x, y, shape: source(name, x, {}, { y }).shape });
}

/** The brightest cell over a point, as the renderer draws it. */
function drawn({ cells }, x, y) {
  const tiers = at(cells, x, y).map((c) => {
    if (c.kind !== "clip") return c.tier;
    const e = c.emission ?? c.emitter.emission;
    return Math.hypot(x - c.emitter.source.x, y - c.emitter.source.y) <= e.inner
      ? e.tier : Math.min(stepTier(c.base, e.steps), e.cap);
  });
  return Math.max(DARK, ...tiers);
}

/** Point and field agree as things stand, and a forced registry refresh changes neither. */
function check(x, expected, y = 0.5) {
  for (const when of ["warm", "refreshed"]) {
    // Refresh last, so the registry is always built for the current positions when a light moves.
    if (when === "refreshed") registry.invalidate();
    assert.equal(evaluate({ x, y }).tier, expected, `${when} point at ${x}`);
    assert.equal(drawn(field.get(), x, y), expected, `${when} field at ${x}`);
    assert.equal(drawn(field.compute(), x, y), expected, `${when} recomputed field at ${x}`);
  }
}

for (const [name, make] of [["Darkness", () => source("darkness")], ["a total suppressor", total]]) {
  test(`a torch carried into ${name} goes out at once, and relights on the way back`, () => {
    const torch = source("torch", 30);
    scene([make(), torch]);
    check(25, NORMAL);
    for (const [x, y, tier] of [[10, 0, DARK], [30, 0, NORMAL], [0, 30, DIM], [0, 10, DARK], [0, 30, DIM]]) {
      move(torch, x, y);
      check(25, tier);
    }
  });

  test(`${name} carried over a standing torch puts it out, and only while it covers it`, () => {
    const torch = source("torch", 30), shroud = make();
    scene([torch, shroud, source("torch", 140)]);
    check(55, DIM);
    for (const [x, tier] of [[25, DARK], [0, DIM]]) {
      move(shroud, x);
      check(55, tier);
      check(140, NORMAL);
    }
  });
}

test("a suppressor that turns puts out only the light it turns onto", () => {
  // A cone turning in place changes its outline and nothing else.
  const cone = (side) => new PIXI.Polygon([0, 0, 20 * side, -15 * side, 20 * side, 15 * side]);
  const torch = source("torch", 10), shroud = source("darkness");
  shroud.shape = cone(-1);
  scene([shroud, torch]);
  check(25, NORMAL);
  for (const [side, tier] of [[1, DARK], [-1, NORMAL]]) {
    shroud.shape = cone(side);
    check(25, tier);
  }
});

test("a light Darkness may not block stays lit as it crosses", () => {
  const spell = source("torch", 30, { kind: "magical", level: 3 });
  scene([source("darkness"), spell]);
  for (const x of [30, 10, 30]) {
    move(spell, x);
    check(25, NORMAL);
    assert.ok(registry.emitters().every((e) => !e.suppressedAtOrigin));
  }
});

test("a torch inside Darkness relights while a daylight carried past covers it", () => {
  const torch = source("torch", 10), day = source("daylight", 400);
  scene([source("darkness"), torch, day]);
  const lit = () => registry.activeEmitters().some((e) => e.source === torch);
  assert.equal(lit(), false);
  for (const [x, expected] of [[40, true], [400, false]]) {
    move(day, x);
    assert.equal(lit(), expected);
    registry.invalidate();
    assert.equal(lit(), expected, "refreshed");
  }
});

test("one light entering as another leaves swaps which of them is lit", () => {
  const a = source("torch", 10), b = source("torch", -60);
  scene([source("darkness"), a, b]);
  check(-70, NORMAL);
  check(40, DARK);
  move(a, 40);
  move(b, -10);
  check(-40, DARK);
  check(40, NORMAL);
});

test("registry consumers see one new version per change of state, and none for other movement", () => {
  const torch = source("torch", 30);
  scene([source("darkness"), torch]);
  const entries = registry.emitters();
  let version = registry.version();
  move(torch, 45);
  assert.equal(registry.version(), version);
  for (const x of [10, 30]) {
    move(torch, x);
    assert.notEqual(registry.version(), version);
    version = registry.version();
    assert.equal(registry.activeEmitters().some((e) => e.source === torch), x === 30);
    assert.equal(registry.emitters().find((e) => e.source === torch).suppressedAtOrigin, x === 10);
    assert.equal(registry.version(), version);
  }
  // The same entries throughout: movement is not a rebuild.
  assert.equal(registry.emitters(), entries);
});
