import { test } from "node:test";
import assert from "node:assert/strict";
import { source, scene } from "./lighting-scene.mjs";
import { explain } from "../../src/scripts/model/explanation.mjs";
import { BEHAVIOR_TYPE, invalidate } from "../../src/scripts/model/areas.mjs";
import { evaluate } from "../../src/scripts/model/evaluate.mjs";
import { TIER } from "../../src/scripts/model/tiers.mjs";

const point = { x: 0, y: 0 };
const { BRIGHT, NORMAL, DIM, DARK, SUPERNATURAL_DARK } = TIER;
function setup(lights, ambient = DARK, llv = false) {
  scene(lights, ambient, llv);
  globalThis.game = { user: { isGM: true } };
  canvas.ready = true;
  canvas.dimensions.sceneRect.contains = (x, y) => Math.max(Math.abs(x), Math.abs(y)) < 500;
}
function sample(lights, ambient) {
  setup(lights, ambient);
  const report = explain(point);
  assert.equal(report.physical, evaluate(point).tier);
  assert.deepEqual(JSON.parse(JSON.stringify(report)), report);
  return report;
}

test("two Daylights have distinct identities and the actual preset names", () => {
  const report = sample([source("daylight", 0, { preset: "daylight" }),
    source("daylight", 1, { preset: "daylight" }), source("deeperDarkness", 2, { preset: "deeperDarkness" })]);
  assert.equal(report.blocker.name, "Deeper darkness");
  assert.notEqual(report.lights[0].id, report.lights[1].id);
  for (const e of report.lights) {
    assert.equal(e.name, "Daylight");
    assert.equal(e.reason, "Spent");
  }
  assert.equal(report.darkness[0].reason, "Negated");
});

test("the current label of an attached effect takes priority over a preset", () => {
  const torch = source("torch", 0, { preset: "torch" });
  setup([torch]);
  const names = new Map([[torch.sourceId, "Signal lamp"]]);
  const first = explain(point, names);
  names.set(torch.sourceId, "East gate");
  assert.equal(explain(point, names).lights[0].name, "East gate");
  assert.equal(first.lights[0].name, "Signal lamp");
});

test("Daylight restores mundane light and leaves failed spells suppressed", () => {
  const lights = [source("torch"), source("continualFlame"), source("daylight"), source("darkness")];
  for (const list of [lights, [...lights].reverse()]) {
    const r = sample(list);
    assert.equal(r.physical, NORMAL);
    assert.equal(r.blocker.level, 2);
    assert.equal(r.daylight, true);
    assert.equal(r.darkness[0].reason, "Negated");
    const byId = id => r.lights.find(s => s.id.startsWith(id));
    assert.equal(byId("torch").restored, true);
    assert.equal(byId("daylight").reason, "Spent");
    assert.equal(byId("continualFlame").reason, "Suppressed");
  }
});

test("the highest opposing level and the deepest reduction can come from different spells", () => {
  const lights = [source("deeperDarkness"), source("darkness", 0, { level: 5 }),
    source("continualFlame", 0, { level: 4 })];
  for (const list of [lights, [...lights].reverse()]) {
    const r = sample(list, DIM);
    assert.equal(r.blocker.level, 5);
    const reduction = r.darkness.find(d => d.reason === "Reduction");
    assert.equal(reduction.level, 3);
    assert.equal(reduction.before, DIM);
    assert.equal(reduction.after, SUPERNATURAL_DARK);
    assert.equal(r.lights[0].reason, "Suppressed");
    assert.equal(r.physical, SUPERNATURAL_DARK);
  }
});

test("penetration and actual brightening are different decisions", () => {
  const r = sample([source("darkness"), source("daylight"),
    source("continualFlame", 0, { level: 4 })]);
  assert.equal(r.daylight, false);
  assert.equal(r.ordinaryDaylight, true);
  assert.equal(r.physical, BRIGHT);
  assert.equal(r.lights[1].penetrates, true);
  assert.equal(r.lights[1].reason, "Outshone");
});

test("limits on ambient light and magical reductions occur in order", () => {
  const room = source("darkness", 3, { level: 0, transform: { op: "clamp", max: DIM } });
  const r = sample([room, source("darkness")], BRIGHT);
  assert.deepEqual(r.darkness.map(d => [d.reason, d.before, d.after]),
    [["Room", BRIGHT, DIM], ["Reduction", DIM, DARK]]);
  const cancelled = sample([room, source("darkness"), source("daylight")], BRIGHT);
  assert.equal(cancelled.physical, DIM);
  assert.equal(cancelled.darkness[0].reason, "Room");
  assert.equal(sample([room], BRIGHT).blocker, null);
});

test("region steps follow document order and omit regions outside the point", () => {
  setup([], BRIGHT);
  const region = (name, mode, tier, hit = true) => ({
    name, polygonTree: { testPoint: () => hit },
    behaviors: [{ type: BEHAVIOR_TYPE, system: { mode, tier } }],
  });
  canvas.scene = { regions: [region("Cellar", "atMost", DARK), region("Yard", "set", BRIGHT, false),
    region("Window", "atLeast", DIM)] };
  invalidate();
  const r = explain(point);
  assert.deepEqual(r.areas.map(a => [a.name, a.before, a.after]),
    [["Cellar", BRIGHT, DARK], ["Window", DARK, DIM]]);
  assert.equal(r.local, DIM);
  assert.equal(r.physical, DIM);
});

test("a configured scene level is separate from a disabled global source", () => {
  setup([], NORMAL);
  canvas.environment.globalLightSource.active = false;
  const r = explain(point);
  assert.equal(r.scene, NORMAL);
  assert.equal(r.global, false);
  assert.equal(r.physical, DARK);
});

test("the report excludes inactive, preview and wall-clipped lights", () => {
  const hidden = source("light");
  hidden.active = false;
  const preview = source("sunrod");
  preview.object.isPreview = true;
  const clipped = source("continualFlame");
  clipped.shape.contains = () => false;
  const r = sample([hidden, preview, clipped, source("torch")]);
  assert.equal(r.lights.length, 1);
  assert.equal(r.lights[0].reason, "Fixed");
});

test("equal caps share the increase and a lower saturated ceiling adds nothing", () => {
  const r = sample([source("torch", 30, { cap: NORMAL }),
    source("torch", 31, { cap: BRIGHT }), source("torch", 32, { cap: BRIGHT })], NORMAL);
  assert.equal(r.lights[0].reason, "Ceiling");
  assert.equal(r.lights[1].reason, "Increase");
  assert.equal(r.lights[2].reason, "Increase");
  assert.deepEqual(r.groups.find(g => g.cap === BRIGHT),
    { cap: BRIGHT, reason: "Increase", without: NORMAL, count: 2, steps: 2 });
});

test("mixed ceilings follow the installed stacking rule in either source order", () => {
  const low = [source("light", 30, { cap: DIM }), source("continualFlame", 31, { cap: DIM })];
  const day = source("daylight", 90);
  const withoutDay = sample(low).physical;
  for (const lights of [[...low, day], [day, ...low]]) {
    const r = sample(lights);
    assert.equal(r.groups.find(g => g.cap === BRIGHT).without, withoutDay);
    assert.equal(r.groups.find(g => g.cap === DIM).without, DIM);
    assert.equal(r.groups.find(g => g.cap === DIM).count, 2);
    assert.equal(r.fixed, DARK);
  }
});

test("a selected low-light observer changes neither physical range nor ambient light", () => {
  const torch = source("torch", 30, {}, { multiplier: 2 });
  setup([torch], DARK, true);
  assert.equal(evaluate(point).tier, NORMAL);
  assert.equal(explain(point).physical, DIM);
  assert.equal(evaluate(point).tier, NORMAL);
  setup([], DIM, true);
  assert.equal(evaluate(point).tier, NORMAL);
  assert.equal(explain(point).physical, DIM);
});

test("permission, readiness and scene bounds gate the report", () => {
  setup([source("torch")]);
  assert.equal(explain({ x: 999, y: 0 }), null);
  assert.equal(explain({ x: 0, y: NaN }), null);
  canvas.ready = false;
  assert.equal(explain(point), null);
  canvas.ready = true;
  game.user.isGM = false;
  assert.equal(explain(point), null);
});

test("only a GM sees the controls and a stale handler rechecks access", async () => {
  setup([]);
  const hooks = {};
  globalThis.Hooks = { on: (event, fn) => { hooks[event] = fn; } };
  globalThis.foundry = { applications: { api: { ApplicationV2: class {} } } };
  const { registerSceneControls } = await import("../../src/scripts/ui/breakdown.mjs");
  registerSceneControls();
  const controls = { tokens: { tools: {} }, lighting: { tools: {} } };
  game.user.isGM = false;
  hooks.getSceneControlButtons(controls);
  assert.deepEqual(controls.tokens.tools, {});
  assert.deepEqual(controls.lighting.tools, {});
  game.user.isGM = true;
  hooks.getSceneControlButtons(controls);
  assert.ok(controls.lighting.tools.pf1ExplainLighting);
  game.user.isGM = false;
  assert.equal(controls.tokens.tools.pf1ExplainLighting.onChange(), undefined);
});

test("removing the last penetrating band preserves the supernatural floor", () => {
  const deeper = source("deeperDarkness");
  const r = sample([deeper, source("continualFlame", 30, { level: 4 })], DIM);
  assert.equal(r.physical, DIM);
  assert.equal(r.lights[0].penetrates, true);
  assert.equal(r.groups[0].without, sample([deeper], DIM).physical);
  assert.equal(r.fixed, SUPERNATURAL_DARK);
});

test("a local floor that is darker than the spell survives the comparison", () => {
  const r = sample([source("deeperDarkness", 3, { level: 0 }), source("darkness")], DIM);
  assert.equal(r.physical, SUPERNATURAL_DARK);
  assert.equal(r.darkness[0].after, SUPERNATURAL_DARK);
  assert.equal(r.darkness[1].reason, "NoStack");
});

test("remaining non-spell limits can still block light after Daylight", () => {
  const limit = source("darkness", 15, { level: 1, eligibility: "preset:total" });
  const r = sample([source("darkness"), limit, source("torch", -10), source("daylight", -10)], DIM);
  assert.equal(r.daylight, true);
  assert.equal(r.blockedAmbient, true);
  assert.equal(r.lights[0].reason, "Suppressed");
  assert.ok(!r.lights[0].restored);
});
