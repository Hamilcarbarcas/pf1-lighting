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

for (const [name, make, local] of [["Darkness", () => source("darkness"), true], ["a total suppressor", total, false]]) {
  test(`a torch crossing ${name} updates both sides of the boundary`, () => {
    const torch = source("torch", 30);
    scene([make(), torch]);
    check(25, NORMAL);
    for (const [x, y, tier] of [[10, 0, local ? NORMAL : DARK], [30, 0, NORMAL], [0, 30, DIM], [0, 10, local ? DIM : DARK], [0, 30, DIM]]) {
      move(torch, x, y);
      check(25, tier);
      check(5, DARK);
    }
  });

  test(`${name} moving over a standing torch updates both sides of the boundary`, () => {
    const torch = source("torch", 30), shroud = make();
    scene([torch, shroud, source("torch", 140)]);
    check(55, DIM);
    for (const [x, tier] of [[25, local ? DIM : DARK], [0, DIM]]) {
      move(shroud, x);
      check(55, tier);
      check(30, x === 25 ? DARK : NORMAL);
      check(140, NORMAL);
    }
  });
}

for (const local of [true, false]) {
  test(local ? "turning Darkness only affects its cone" : "a turning total suppressor extinguishes the whole source", () => {
    // A cone turning in place changes its outline and nothing else.
    const cone = (side) => new PIXI.Polygon([0, 0, 20 * side, -15 * side, 20 * side, 15 * side]);
    const torch = source("torch", 10), shroud = local ? source("darkness") : total();
    shroud.shape = cone(-1);
    scene([shroud, torch]);
    check(25, NORMAL);
    for (const [side, tier] of [[1, DARK], [-1, NORMAL]]) {
      shroud.shape = cone(side);
      check(25, local ? NORMAL : tier);
      check(10, tier);
    }
  });
}

test("a light Darkness may not block stays lit as it crosses", () => {
  const spell = source("torch", 30, { kind: "magical", level: 3 });
  scene([source("darkness"), spell]);
  for (const x of [30, 10, 30]) {
    move(spell, x);
    check(25, NORMAL);
    assert.ok(registry.emitters().every((e) => !e.suppressedAtOrigin));
  }
});

test("moving Daylight restores torchlight only inside the overlap", () => {
  const torch = source("torch", 10), day = source("daylight", 400);
  scene([source("darkness"), torch, day]);
  check(10, DARK);
  check(25, NORMAL);
  for (const x of [40, 400]) {
    move(day, x);
    check(10, x === 40 ? NORMAL : DARK);
    check(25, x === 40 ? TIER.BRIGHT : NORMAL);
    assert.ok(registry.activeEmitters().some((e) => e.source === torch));
  }
});

test("one light entering as another leaves swaps which of them is lit", () => {
  const a = source("torch", 10), b = source("torch", -60);
  scene([total(), a, b]);
  check(-70, NORMAL);
  check(40, DARK);
  move(a, 40);
  move(b, -10);
  check(-40, DARK);
  check(40, NORMAL);
});

test("registry consumers see one new version per change of state, and none for other movement", () => {
  const torch = source("torch", 30);
  scene([total(), torch]);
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
