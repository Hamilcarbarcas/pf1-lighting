// Light levels, and light against darkness, as the README and the PF1 rules give them.
import assert from "node:assert/strict";
import { test } from "node:test";
const src = "../../src/scripts/model";
const { TIER, activationRange, darknessBand, resolveTier, stepTier, tierCeiling, tierFromDarkness, tierOf } = await import(`${src}/tiers.mjs`);
const { castsUmbra, contest } = await import(`${src}/contest.mjs`);
const { contributionAt } = await import(`${src}/ramp.mjs`);
const { BUILT_IN, CUSTOM, newKey } = await import(`${src}/presets.mjs`);
const { SUPERNATURAL_DARK, DARK, DIM, NORMAL, BRIGHT } = TIER;

/** A preset's light as it reaches a spot so many feet away. */
const lit = (preset, feet = 0) => {
  const { config, light } = BUILT_IN[preset];
  return { ...config, ...contributionAt(feet, { tier: config.emitTier, inner: light.bright, outer: light.dim, steps: config.steps, cap: config.cap }) };
};
const ambient = (tier) => ({ kind: "ambient", level: 0, B: tierCeiling(tier) });
const dark = (preset, changes) => ({ eligibility: "preset:darkness", ...BUILT_IN[preset].config, ...changes });
/** The level at a spot, from what reaches it. */
const level = (scene, lights = [], darks = []) => {
  const r = contest([ambient(scene), ...lights], darks);
  return resolveTier(r.B, { suppressed: r.applied, floor: r.winner?.floor });
};

test("a torch: normal to 20 ft, one step up to 40 ft, never past normal", () => {
  assert.equal(level(DARK, [lit("torch", 20)]), NORMAL);
  assert.equal(level(DARK, [lit("torch", 21)]), DIM);
  assert.equal(level(DARK, [lit("torch", 40)]), DIM);
  assert.equal(level(DARK, [lit("torch", 41)]), DARK);
  assert.equal(level(DIM, [lit("torch", 30)]), NORMAL);
  assert.equal(level(NORMAL, [lit("torch", 30)]), NORMAL);
});

test("light never darkens brighter ground", () => assert.equal(level(BRIGHT, [lit("torch"), lit("candle", 3)]), BRIGHT));

test("a candle only raises, by one step to 5 ft", () => {
  assert.equal(level(DARK, [lit("candle")]), DIM);
  assert.equal(level(DARK, [lit("candle", 6)]), DARK);
});

test("overlapping increases add up, to the cap", () => {
  assert.equal(level(DARK, [lit("torch", 30), lit("torch", 30)]), NORMAL);
  assert.equal(level(DARK, [lit("torch", 30), lit("torch", 30), lit("torch", 30)]), NORMAL);
});

test("daylight: bright to 60 ft, one step up to 120 ft", () => {
  assert.equal(level(DARK, [lit("daylight", 60)]), BRIGHT);
  assert.equal(level(DARK, [lit("daylight", 120)]), DIM);
  assert.equal(level(NORMAL, [lit("daylight", 120)]), BRIGHT);
});

test("darkness takes one step off the scene, and no lower than dark", () => {
  for (const [scene, want] of [[BRIGHT, NORMAL], [NORMAL, DIM], [DIM, DARK], [DARK, DARK]]) assert.equal(level(scene, [], [dark("darkness")]), want);
});

test("deeper darkness takes two, down to supernatural dark", () => {
  for (const [scene, want] of [[BRIGHT, DIM], [NORMAL, DARK], [DIM, SUPERNATURAL_DARK], [DARK, SUPERNATURAL_DARK]])
    assert.equal(level(scene, [], [dark("deeperDarkness")]), want);
});

test("darkness puts out mundane light, and magical light of its level or lower", () => {
  for (const light of ["torch", "sunrod", "light", "continualFlame"]) assert.equal(level(DIM, [lit(light)], [dark("darkness")]), DARK, light);
});

test("magical light of a higher level shines over the darkened ground", () => {
  const third = { ...lit("continualFlame"), level: 3 };
  assert.equal(level(DIM, [third], [dark("darkness")]), NORMAL);
  // A dim scene, reduced to dark, raised one step.
  assert.equal(level(DIM, [lit("torch"), { ...lit("continualFlame", 30), level: 3 }], [dark("darkness")]), DIM);
});

test("overlapping darkness uses the darkest independent reduction", () => {
  assert.equal(level(BRIGHT, [], [dark("darkness"), dark("darkness")]), NORMAL);
  assert.equal(level(BRIGHT, [], [dark("darkness"), dark("deeperDarkness")]), DIM);
  assert.equal(level(BRIGHT, [], [dark("deeperDarkness"), dark("darkness")]), DIM);
  const fourth = dark("darkness", { level: 4 });
  const deep = dark("deeperDarkness");
  for (const spells of [[fourth, deep], [deep, fourth]]) {
    assert.equal(level(BRIGHT, [], spells), DIM);
    assert.equal(level(DARK, [{ ...lit("continualFlame"), level: 4 }], spells), SUPERNATURAL_DARK);
    assert.equal(level(DARK, [{ ...lit("continualFlame"), level: 5 }], spells), NORMAL);
  }
});

test("daylight and a darkness of its level or lower cancel each other", () => {
  for (const spell of ["darkness", "deeperDarkness"]) {
    assert.equal(level(DIM, [lit("daylight")], [dark(spell)]), DIM, spell);
    // Mundane light returns. Spells that failed to penetrate stay suppressed.
    assert.equal(level(DARK, [lit("daylight"), lit("torch")], [dark(spell)]), NORMAL, spell);
    assert.equal(level(DARK, [lit("daylight"), lit("light")], [dark(spell)]), DARK, spell);
  }
});

test("Daylight restores prevailing light even against higher-level darkness if no other spell penetrates", () => {
  const deep = dark("deeperDarkness", { level: 4 });
  assert.equal(level(DIM, [], [deep]), SUPERNATURAL_DARK);
  assert.equal(level(DIM, [lit("daylight")], [deep]), DIM);
  assert.equal(level(DIM, [lit("daylight"), { ...lit("continualFlame"), level: 5 }], [deep]), NORMAL);
});

test("non-magical darkness dims the scene, puts out no light, and casts no umbra", () => {
  const cellar = dark("darkness", { kind: "mundane", level: 0 });
  assert.equal(level(DIM, [], [cellar]), DARK);
  assert.equal(level(DIM, [lit("torch")], [cellar]), NORMAL);
  assert.equal(castsUmbra(cellar), false);
  assert.equal(castsUmbra(dark("darkness")), true);
});

test("a penetrating spell keeps the reduction in force inside Daylight", () => {
  const band = { ...lit("continualFlame", 30), level: 4 };
  const lights = [lit("daylight"), lit("torch"), lit("continualFlame"), band];
  assert.equal(level(NORMAL, lights, [dark("deeperDarkness")]), DIM);
  assert.equal(level(NORMAL, lights), BRIGHT);
});

test("Set level to: brings brighter ground down to the level", () => {
  const set = dark("darkness", { transform: { op: "clamp", max: DIM } });
  assert.equal(level(BRIGHT, [], [set]), DIM);
  assert.equal(level(DIM, [], [set]), DIM);
});

test("nothing there is dark", () => {
  assert.deepEqual([contest([], []).B, contest([], []).winner], [0, null]);
  assert.equal(level(DARK), DARK);
});

test("the ladder: steps stop at dark and bright", () => {
  assert.equal(stepTier(DARK, -1), DARK);
  assert.equal(stepTier(NORMAL, 5), BRIGHT);
  for (const tier of [DARK, DIM, NORMAL, BRIGHT]) assert.equal(tierOf(tierCeiling(tier)), tier);
});

test("the scene's darkness: 0 is bright, 1 is dark, every band answers its own tier", () => {
  assert.equal(tierFromDarkness(0), BRIGHT);
  assert.equal(tierFromDarkness(1), DARK);
  assert.equal(tierFromDarkness(undefined), BRIGHT);
  let at = 0;
  for (const tier of [BRIGHT, NORMAL, DIM, DARK]) {
    const { from, to } = darknessBand(tier);
    assert.equal(from, at, "the bands meet");
    assert.equal(tierFromDarkness((from + to) / 2), tier);
    assert.equal(tierFromDarkness(from), tier, "a tie goes to the darker");
    at = to;
  }
});

test("Active when scene is: the range holds those levels and no others", () => {
  const on = ({ min, max }, tier) => { const { from, to } = darknessBand(tier); const d = (from + to) / 2; return d >= min && d <= max; };
  assert.deepEqual(activationRange(BRIGHT, DARK), { min: 0, max: 1 });
  const night = activationRange(DIM, DARK);
  assert.deepEqual([BRIGHT, NORMAL, DIM, DARK].map((t) => on(night, t)), [false, false, true, true]);
  const day = activationRange(BRIGHT, NORMAL);
  assert.deepEqual([BRIGHT, NORMAL, DIM, DARK].map((t) => on(day, t)), [true, true, false, false]);
  assert.ok(day.max < darknessBand(DIM).from, "the edge belongs to the darker level");
});

test("the shipped presets are the README's table", () => {
  const says = {
    candle: ["mundane", 0, 0, 5], torch: ["mundane", 0, 20, 40], lampCommon: ["mundane", 0, 15, 30], lanternBullseye: ["mundane", 0, 60, 120],
    lanternHooded: ["mundane", 0, 30, 60], sunrod: ["mundane", 0, 30, 60], continualFlame: ["magical", 2, 20, 40], light: ["magical", 0, 20, 40],
    daylight: ["magical", 3, 60, 120], darkness: ["magical", 2, 0, 20], deeperDarkness: ["magical", 3, 0, 60],
  };
  assert.deepEqual(Object.fromEntries(Object.entries(BUILT_IN).map(([k, p]) => [k, [p.config.kind, p.config.level, p.light.bright, p.light.dim]])), says);
  assert.deepEqual(Object.keys(BUILT_IN).filter((k) => BUILT_IN[k].config.cancelsDarkness), ["daylight"]);
  assert.deepEqual(Object.keys(BUILT_IN).filter((k) => BUILT_IN[k].negative), ["darkness", "deeperDarkness"]);
});

test("a new preset never takes a key in use", () => {
  assert.equal(newKey("Bull's Eye Lamp"), "bullSEyeLamp");
  assert.equal(newKey("Torch", BUILT_IN), "torch2");
  assert.notEqual(newKey("Custom"), CUSTOM);
  assert.equal(newKey("  "), "preset");
});
