// Run with PF1_CLIPPER_PATH set to Foundry's clipper.js, or with clipper-lib@6.4.2 installed.
import { containsPoint } from "../../src/scripts/geometry.mjs";
import assert from "node:assert/strict";
import { TIER, darknessTable } from "../../src/scripts/model/tiers.mjs";
import { evaluate } from "../../src/scripts/model/evaluate.mjs";
import * as areas from "../../src/scripts/model/areas.mjs";
import * as field from "../../src/scripts/model/field.mjs";
import * as registry from "../../src/scripts/model/registry.mjs";
import * as settings from "../../src/scripts/settings-cache.mjs";
import { elevationBand } from "../../src/scripts/render/darkness-shaders.mjs";
import { invalidate, rampsFrom } from "../../src/scripts/render/light-ramps.mjs";
import { geometryTests, scene, source } from "./lighting-scene.mjs";

const test = geometryTests();
const { DARK, DIM, NORMAL } = TIER;
let blur = false;
globalThis.game = { settings: { get: (_, key) => key === "transitionWidth" ? 0 : key === "blurTransitions" ? blur : true } };
PIXI.Rectangle = class {
  constructor(x, y, width, height) { Object.assign(this, { x, y, width, height }); }
};
// A fan covers a convex outline, which is what every tier here is read from. A hole is left under the
// brighter zone, which wins there as it does in the MIN_COLOR pass.
PIXI.utils = { earcut: (points, holes) => {
  const out = [];
  for (let i = 1; i < (holes?.[0] ?? points.length / 2) - 1; i++) out.push(0, i, i + 1);
  return out;
} };

/** Both ways of drawing a light: a radial grid, and two flat zones under the field blur. */
function eachPath(run) {
  for (blur of [false, true]) {
    settings.invalidate();
    invalidate();
    run(blur ? "flat zones" : "radial grid");
  }
}

const paint = () => rampsFrom(field.get().cells, DARK);
const rebuilt = () => {
  invalidate();
  return rampsFrom(field.compute().cells, DARK);
};

/** The brightest level drawn over a point, as the tier the texture's reader sees. */
function painted(ramps, x, y = 0.5) {
  let level = 1;
  for (const { vertices: v, levels, indices } of ramps) {
    for (let i = 0; i < indices.length; i += 3) {
      const [a, b, c] = indices.subarray(i, i + 3);
      const abx = v[2*b] - v[2*a], aby = v[2*b+1] - v[2*a+1];
      const acx = v[2*c] - v[2*a], acy = v[2*c+1] - v[2*a+1];
      const det = abx * acy - acx * aby;
      if (Math.abs(det) < 1e-3) continue;
      const s = ((x - v[2*a]) * acy - acx * (y - v[2*a+1])) / det;
      const t = (abx * (y - v[2*a+1]) - (x - v[2*a]) * aby) / det;
      if (s < 0 || t < 0 || s + t > 1) continue;
      level = Math.min(level, levels[a] * (1 - s - t) + levels[b] * s + levels[c] * t);
    }
  }
  return [DARK, DIM, NORMAL].find((tier) => Math.abs(darknessTable()[tier] - level) < 0.01);
}

// A closed room swept to its walls has one outline wherever the light stands inside it. A new object
// every time, as Foundry makes one. Points along each wall keep the radial grid's circles round.
function room(half = 24) {
  const points = [];
  for (let i = -half; i < half; i += 2) points.push(i, -half);
  for (let i = -half; i < half; i += 2) points.push(half, i);
  for (let i = half; i > -half; i -= 2) points.push(i, half);
  for (let i = half; i > -half; i -= 2) points.push(-half, i);
  return new PIXI.Polygon(points);
}

/** A region over the room that limits its ambient light, so the light's cell is cut to it. */
function roof() {
  const polygonTree = [{ polygon: room(60), isHole: false }];
  polygonTree.testPoint = (p) => polygonTree[0].polygon.contains(p.x, p.y);
  return { id: "roof", polygonTree, includedInLevel: () => true,
    behaviors: [{ id: "limit", type: areas.BEHAVIOR_TYPE, system: { mode: areas.MODE.AT_MOST, tier: DARK } }] };
}

test("a light crossing a closed room takes its bright zone with it", () => {
  for (const regions of [[], [roof()]]) {
    eachPath((path) => {
      const torch = source("torch", -4);
      torch.shape = room();
      scene([torch]);
      canvas.scene = { regions };
      assert.equal(field.get().cells.find((c) => c.kind === "clip").clipped === true, regions.length > 0);
      assert.equal(painted(paint(), -20), NORMAL, path);
      for (const [x, near, far] of [[4, DIM, NORMAL], [-4, NORMAL, DIM]]) {
        Object.assign(torch, { x, shape: room() });
        const ramps = paint();
        assert.equal(evaluate({ x: -20, y: 0.5 }).tier, near);
        assert.equal(painted(ramps, -20), near, path);
        assert.equal(evaluate({ x: 20, y: 0.5 }).tier, far);
        assert.equal(painted(ramps, 20), far, path);
        assert.deepEqual(ramps, rebuilt(), path);
      }
      // PF1 resizes lights for low-light vision without a registry refresh.
      for (const change of [{ y: 6 }, { radius: 80 }]) {
        Object.assign(torch, change, { shape: room() });
        assert.deepEqual(paint(), rebuilt(), path);
      }
    });
  }
});

test("raising a light moves its mesh without a change of outline", () => {
  eachPath((path) => {
    const torch = source("torch");
    scene([torch]);
    assert.equal(paint()[0].elevation, 0);
    for (const elevation of [10, 25, 0]) {
      Object.assign(torch, { elevation, shape: source("torch").shape });
      const [ramp] = paint();
      assert.equal(ramp.elevation, elevation, path);
      assert.equal(elevationBand(ramp.elevation).bottom, elevation, path);
    }
  });
});

test("shrinking the bright radius within the same reach repaints the ring it leaves", () => {
  eachPath((path) => {
    const torch = source("torch");
    scene([torch]);
    assert.equal(painted(paint(), 15), NORMAL, path);
    for (const [bright, tier] of [[10, DIM], [20, NORMAL]]) {
      const { data, ratio, shape } = source("torch", 0, {}, { radii: { bright } });
      Object.assign(torch, { data, ratio, shape });
      registry.invalidate(); // updateAmbientLight
      assert.equal(evaluate({ x: 15, y: 0.5 }).tier, tier);
      assert.equal(painted(paint(), 15), tier, path);
    }
  });
});

test("only the light that moved is rebuilt, and an unchanged sweep reuses its ramp", () => {
  eachPath((path) => {
    const torch = source("torch", -4), other = source("torch", 200);
    torch.shape = room();
    scene([torch, other]);
    const [before, still] = paint();
    torch.shape = room();
    assert.ok(paint()[0] === before, path);
    Object.assign(torch, { x: 4, shape: room() });
    const after = paint();
    assert.ok(after[0] !== before, path);
    assert.ok(after[1] === still, path);
  });
});

test("the light ramp only answers inside the part of a torch that survives Darkness", () => {
  scene([source("torch", 10), source("darkness")]);
  eachPath((path) => {
    const ramps = paint();
    const lit = x => ramps.some(r => containsPoint(r.outline, { x, y: 0.5 }));
    assert.ok(ramps.length > 0);
    assert.equal(lit(10), false, path);
    assert.equal(lit(25), true, path);
  });
});

test("a stacked light does not answer inside a hole in its illumination", () => {
  scene([]);
  const cell = {
    kind: "stack", tier: NORMAL, base: DARK,
    polygon: new PIXI.Polygon([-40, -40, 40, -40, 40, 40, -40, 40]),
    holes: [new PIXI.Polygon([-10, -10, -10, 10, 10, 10, 10, -10])],
  };
  eachPath((path) => {
    const [ramp] = rampsFrom([cell], DARK);
    assert.equal(containsPoint(ramp.outline, { x: 0, y: 0 }), false, path);
    assert.equal(containsPoint(ramp.outline, { x: 20, y: 0 }), true, path);
  });
});
