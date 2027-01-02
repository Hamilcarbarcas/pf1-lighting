import test from "node:test";
import assert from "node:assert/strict";
import { TIER } from "../../src/scripts/model/tiers.mjs";
import { evaluate } from "../../src/scripts/model/evaluate.mjs";
import { blocksSight } from "../../src/scripts/model/contest.mjs";
import { scene, source } from "./lighting-scene.mjs";

const point = { x: 0, y: 0 };
const dark = source("darkness", 2);
const deep = source("deeperDarkness", -4);
const terrain = [TIER.DARK, TIER.DIM, TIER.NORMAL, TIER.BRIGHT];
const reduced = [TIER.SUPERNATURAL_DARK, TIER.SUPERNATURAL_DARK, TIER.DARK, TIER.DIM];

test("duplicate castings never add their reductions", () => {
  for (const spell of [dark, deep]) {
    for (const base of terrain) {
      scene([spell], base);
      const alone = evaluate(point).tier;
      scene([spell, { ...spell, sourceId: "another" }], base);
      assert.equal(evaluate(point).tier, alone);
    }
  }
});

test("3,584 level, terrain and order combinations separate penetration from reduction", () => {
  let checked = 0;
  for (let d = 2; d <= 9; d++) {
    for (let x = 3; x <= 9; x++) {
      const one = source("darkness", 2, { level: d });
      const two = source("deeperDarkness", -4, { level: x });
      for (let c = 2; c <= 9; c++) {
        const flame = source("continualFlame", 10, { level: c });
        for (const spells of [[one, two], [two, one]]) {
          for (const [i, base] of terrain.entries()) {
            scene([...spells, flame], base);
            const result = evaluate(point);
            const expected = c > Math.max(d, x) ? TIER.NORMAL : reduced[i];
            assert.equal(result.tier, expected, JSON.stringify({ d, x, c, base }));
            assert.equal(result.winner.id, two.sourceId);
            assert.ok(blocksSight(result.winner));
            checked++;
          }
        }
      }
    }
  }
  assert.equal(checked, 3584);
});
