import assert from "node:assert/strict";
import test from "node:test";
import { TIER } from "../../src/scripts/model/tiers.mjs";
import { evaluate } from "../../src/scripts/model/evaluate.mjs";
import { darkvisionSees, invalidate, perceivedTier, perceives } from "../../src/scripts/vision/perception.mjs";
import { scene, source } from "./lighting-scene.mjs";

const { SUPERNATURAL_DARK, DARK, DIM, NORMAL } = TIER;
// One animation frame for the whole pair: the memo is only cleared by running these.
const frame = [];
globalThis.requestAnimationFrame = (fn) => frame.push(fn);
const nextFrame = () => { for (const fn of frame.splice(0)) fn(); };
const observer = { sourceId: "viewer", x: 90, y: 0 };

/**
 * Ask 0.05 px either side of a boundary, in both orders, with and without an observer, going right
 * and going down from a source at `centre`, `centre`.
 */
function straddle(centre, edge, inside, outside, check = () => {}) {
  for (const order of [[-0.05, 0.05], [0.05, -0.05]]) {
    for (const viewer of [observer, null]) {
      for (const axis of ["x", "y"]) {
        invalidate();
        for (const offset of [...order, ...order]) {
          const point = { x: centre, y: centre, elevation: 0 };
          point[axis] += edge + offset;
          const expected = offset < 0 ? inside : outside;
          assert.equal(evaluate(point).tier, expected);
          assert.equal(perceivedTier(point, viewer), expected, `${edge} px along ${axis}, ${offset}`);
          check(point, viewer, offset < 0);
        }
      }
    }
  }
}

// Edges on whole pixels catch a key rounded to the nearest one, edges on half pixels a key rounded down.
const CENTRES = [0, 0.5];

test("points either side of a light's edges in one frame each get their own answer", () => {
  for (const centre of CENTRES) {
    scene([source("torch", centre, {}, { y: centre, multiplier: 10 })]); // 200 and 400 px
    straddle(centre, 200, NORMAL, DIM);
    straddle(centre, 400, DIM, DARK, (point, viewer, inside) => assert.equal(perceives(point, viewer), inside));
  }
});

test("darkvision does not borrow an answer across the edge of a deeper darkness", () => {
  for (const centre of CENTRES) {
    scene([source("deeperDarkness", centre, {}, { y: centre, radii: { dim: 200, bright: 200 } })]);
    straddle(centre, 200, SUPERNATURAL_DARK, DARK, (point, viewer, inside) =>
      assert.equal(darkvisionSees(point, viewer), !inside));
  }
});

test("points that differ only in height are separate, and a new frame asks again", () => {
  const torch = source("torch", 0, {}, { multiplier: 10 });
  scene([torch]);
  const point = { x: 390, y: 0, elevation: 0 };
  assert.equal(perceivedTier(point, observer), DIM);
  Object.assign(torch, { x: -40, shape: source("torch", -40, {}, { multiplier: 10 }).shape });
  assert.equal(perceivedTier({ ...point, elevation: 0.25 }, observer), DARK);
  assert.equal(perceivedTier(point, observer), DIM);
  nextFrame();
  assert.equal(perceivedTier(point, observer), DARK);
});
