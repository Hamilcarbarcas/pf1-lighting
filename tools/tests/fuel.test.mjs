// Which items give light, and what burning them costs (README: Light effects).
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { addActor, openWorld, setting } from "../../../../tools/test-kit/world.mjs";

await openWorld("pf1-lighting");
const { carriedBy, fillOf, owedBy, resolve } = await import("../../src/scripts/model/light-items.mjs");
const { BUILT_IN_ITEMS } = await import("../../src/scripts/model/light-items.mjs");
const { BUILT_IN } = await import("../../src/scripts/model/presets.mjs");

const HOUR = 3600;
const ID = "pf1-lighting";
const item = (name, quantity = 1, emits, more = {}) => ({ name, type: "loot", isPhysical: true, system: { quantity }, ...(emits ? { flags: { [ID]: { emits } } } : {}), ...more });
const carry = (...items) => addActor({ items });
const lit = (hours, name, more = {}) => ({ litAt: 0, fuel: { item: name, hours, ...more } });

beforeEach(() => { setting(`${ID}.fuelConsumption`, "consume"); setting(`${ID}.lightItems`, {}); setting(`${ID}.presetTable`, {}); });

test("every shipped light item names a shipped preset", () => {
  for (const [name, entry] of Object.entries(BUILT_IN_ITEMS)) assert.ok(BUILT_IN[entry.preset], name);
});

test("items are known by name in any letter case, and by other names", () => {
  const actor = carry(item("TORCH"), item("Lamp, Common"), item("Rope"));
  assert.deepEqual(actor.items.map((i) => resolve(i)?.preset ?? null), ["torch", "lampCommon", null]);
});

test("an item's own light wins over the table; a blank fuel burns forever", () => {
  const actor = carry(item("Torch", 1, { enabled: true, preset: "sunrod", fuel: { item: "", hours: "" } }));
  const entry = resolve(actor.items.contents[0]);
  assert.equal(entry.preset, "sunrod");
  assert.equal("fuel" in entry, false);
  assert.equal(carriedBy(actor)[0].supply, Infinity);
});

test("an item light that is off, or whose preset was deleted, falls back to the table", () => {
  const actor = carry(item("Torch", 1, { enabled: false, preset: "sunrod" }), item("Glow stone", 1, { enabled: true, preset: "gone" }));
  assert.deepEqual(actor.items.map((i) => resolve(i)?.preset ?? null), ["torch", null]);
});

test("a custom light is the item's own; one never saved lights nothing", () => {
  const custom = { negative: false, light: { dim: 10 }, config: { steps: 2 } };
  const actor = carry(item("Gem", 1, { enabled: true, preset: "custom", custom }), item("Dull gem", 1, { enabled: true, preset: "custom" }));
  const [gem, dull] = actor.items.map(resolve);
  assert.deepEqual([gem.light, gem.config], [{ dim: 10, negative: false }, { steps: 2 }]);
  assert.equal(dull, null);
});

test("the list: fuel left beside each, spent ones exhausted, none left not listed", () => {
  const actor = carry(item("Lantern, hooded"), item("Oil (flask)", 3), item("oil (flask)", 1), item("Sunrod", 0));
  assert.deepEqual(carriedBy(actor).map((r) => [r.item.name, r.supply, r.exhausted]), [["Lantern, hooded", 4, false]]);
  assert.deepEqual(carriedBy(carry(item("Lantern, hooded"))).map((r) => r.exhausted), [true]);
});

test("ignoring fuel, everything can be lit", () => {
  setting(`${ID}.fuelConsumption`, "ignore");
  assert.deepEqual(carriedBy(carry(item("Lantern, hooded"))).map((r) => [r.supply, r.exhausted]), [[Infinity, false]]);
});

test("a lantern takes a flask when lit, and another each time it runs empty", () => {
  const fill = (left, held, hours) => {
    const r = fillOf({ left: left * HOUR, at: 0 }, 6 * HOUR, held, hours * HOUR);
    return [r.owed, r.dry];
  };
  assert.deepEqual(fill(0, 1, 0), [1, false], "lit empty");
  assert.deepEqual(fill(0, 0, 0), [1, true], "lit empty with no oil");
  assert.deepEqual(fill(6, 0, 5.9), [0, false], "burning on its last flask");
  assert.deepEqual(fill(6, 1, 6), [1, false]);
  assert.deepEqual(fill(6, 0, 6), [1, true]);
  assert.deepEqual(fill(6, 5, 13), [2, false], "a long rest");
  assert.deepEqual(fill(3, 0, -4), [0, false], "turning the clock back costs nothing");
});

test("a lantern with something in it can be lit with no oil left", () => {
  const half = (burn) => carriedBy(carry(item("Lantern, hooded", 1, undefined, { flags: { [ID]: { burn } } }))).map((r) => [r.left, r.exhausted])[0];
  assert.deepEqual(half({ left: 2 * HOUR }), [2 * HOUR, false]);
  assert.deepEqual(half({ carried: 4 * HOUR }), [2 * HOUR, false], "doused before flasks were paid for up front");
  assert.deepEqual(half({ left: 0 }), [0, true]);
  // Left over from a light that is gone: the world clock has not been burning it.
  game.time.worldTime = 99 * HOUR;
  assert.deepEqual(half({ left: 2 * HOUR, at: 0 }), [2 * HOUR, false]);
  game.time.worldTime = 0;
});

test("time burned before counts toward the next one", () => {
  const actor = carry(item("Torch", 2, undefined, { flags: { [ID]: { burn: { carried: 45 * 60 } } } }));
  const r = owedBy(lit(1, "Torch"), actor.items.contents[0], actor, 20 * 60);
  assert.deepEqual([r.owed, r.dry], [1, false]);
});

test("the last torch goes out when it is spent, however far time jumps", () => {
  const actor = carry(item("Torch", 2));
  const torch = actor.items.contents[0];
  const r = owedBy(lit(1, "Torch"), torch, actor, 8 * HOUR);
  assert.deepEqual([r.owed, r.affordable, r.dry, r.wentOutAt], [8, 2, true, 2 * HOUR]);
  const last = owedBy(lit(1, "Torch", { consumed: 0 }), torch, actor, 1 * HOUR);
  assert.deepEqual([last.affordable, last.dry], [1, false]);
});

test("a light with no fuel owes nothing", () => {
  const actor = carry(item("Everburning torch"));
  assert.deepEqual(owedBy({ litAt: 0 }, actor.items.contents[0], actor, 99 * HOUR), { owed: 0, affordable: 0, total: 0, dry: false, wentOutAt: null });
});
