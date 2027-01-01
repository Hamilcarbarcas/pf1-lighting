import assert from "node:assert/strict";
import test from "node:test";
import { stack } from "../../src/scripts/model/contest.mjs";
import { ZONE } from "../../src/scripts/model/ramp.mjs";
import { TIER, tierOf } from "../../src/scripts/model/tiers.mjs";

const fixed = (tier) => ({ zone: ZONE.INNER, tier });
const band = (cap, steps = 1) => ({ zone: ZONE.BAND, steps, cap });
const { DARK, DIM, NORMAL, BRIGHT } = TIER;
const terrain = [DARK, DIM, NORMAL, BRIGHT];

// Independent oracle: try every possible application order, retaining the
// brightest outcome that respects each increase and its own maximum.
function reachable(base, bands) {
  let best = base;
  for (const [i, b] of bands.entries()) {
    const raised = Math.min(base + b.steps, b.cap);
    if (raised > base) best = Math.max(best, reachable(raised, bands.filter((_, j) => i !== j)));
  }
  return best;
}

test("all three-band permutations respect each ceiling, including zero and multiple steps", () => {
  const choices = [DIM, NORMAL, BRIGHT].flatMap((cap) => [0, 1, 2, 4].map((n) => band(cap, n)));
  for (const base of terrain) {
    for (const a of choices) for (const b of choices) for (const c of choices) {
      assert.equal(tierOf(stack([a, b, fixed(base), c])), reachable(base, [a, b, c]));
    }
  }
});

test("the 1,184 mixed standard outer-area cases retain the original cumulative result", () => {
  // Light and Continual Flame have the same ceiling but are distinct contributions.
  const choices = [band(NORMAL), band(NORMAL), band(BRIGHT)];
  let cases = 0;
  function visit(bands) {
    if (bands.some((b) => b.cap === NORMAL) && bands.some((b) => b.cap === BRIGHT)) {
      for (const base of terrain) {
        assert.equal(tierOf(stack([fixed(base), ...bands])), Math.min(BRIGHT, base + bands.length));
        cases++;
      }
    }
    if (bands.length < 5) for (const b of choices) visit([...bands, b]);
  }
  visit([]);
  assert.equal(cases, 1184);
});

test("the brightest fixed light is established once and never dimmed", () => {
  assert.equal(tierOf(stack([fixed(NORMAL), fixed(DIM), band(BRIGHT)])), BRIGHT);
  assert.equal(tierOf(stack([fixed(BRIGHT), band(DIM), band(NORMAL)])), BRIGHT);
  assert.equal(tierOf(stack([band(DIM), band(DIM), band(BRIGHT)])), NORMAL);
  assert.equal(tierOf(stack([band(NORMAL), band(NORMAL), band(NORMAL)])), NORMAL);
});
