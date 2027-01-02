import { test } from "node:test";
import assert from "node:assert/strict";
import * as sunken from "../../src/scripts/model/sunken.mjs";
import { source, scene, geometryTests } from "./lighting-scene.mjs";
import { TIER } from "../../src/scripts/model/tiers.mjs";
import * as perception from "../../src/scripts/vision/perception.mjs";
import { evaluate } from "../../src/scripts/model/evaluate.mjs";

globalThis.PIXI = new Proxy(PIXI, { get: (obj, key) => obj[key] ?? class {} });
const { inspect } = await import("../../src/scripts/vision/inspect.mjs");

const point = { x: 25, y: 0, elevation: 0 };
const enabled = { enabled: true };
class Token {
  constructor(id, modes, lowLight) {
    this.id = id;
    this.document = { detectionModes: modes, elevation: 0 };
    this.actorVision = { lowLight, lowLightMultiplier: 2, lowLightMultiplierBright: 2 };
    this.center = { x: 0, y: 0 };
  }
  _getVisionSourceData() { return {}; }
}

function setup(sources = [], ambient = TIER.DARK, selectedLLV = false) {
  scene(sources, ambient, selectedLLV);
  const controlled = [new Token("a"), new Token("b")];
  const target = new Token("target");
  target.center = point;
  target.detectionFilter = "original";
  let destroyed = 0;
  globalThis.game = { user: { isGM: true }, settings: { get: () => true } };
  canvas.ready = true;
  canvas.dimensions.sceneRect.contains = (x, y) => Math.max(Math.abs(x), Math.abs(y)) < 500;
  canvas.tokens = { controlled };
  canvas.grid = { measurePath: ([a, b]) => ({ distance: b.x - a.x }) };
  canvas.visibility = {
    _createVisibilityTestConfig([p], { tolerance, object }) {
      assert.equal(tolerance, 0);
      return { object, tests: [{ point: p }] };
    },
  };
  const Mode = { DETECTION_TYPES: { SIGHT: 0 }, _testCollision: () => false };
  globalThis.foundry = { canvas: { perception: { DetectionMode: Mode } } };
  globalThis.CONFIG = {
    Token: { objectClass: Token },
    Canvas: {
      visionSourceClass: class {
        constructor({ object }) { this.object = object; this.los = {}; }
        initialize() {}
        destroy() { destroyed++; }
      },
      detectionModes: {
        basicSight: { type: 0, testVisibility: (s, m, c) =>
          !Mode._testCollision() && c.tests[0].point.x <= m.range && perception.darkvisionSees(c.tests[0].point, s) },
        lightPerception: { type: 0, testVisibility: (s, m, c) =>
          !Mode._testCollision() && perception.perceives(c.tests[0].point) },
        tremor: { type: 2, testVisibility: (s, m, c) => {
          c.object.detectionFilter = "changed";
          return true;
        } },
      },
    },
  };
  return { target, controlled, Mode, disposed: () => destroyed };
}

test("the same dark target, ordinary vision, ranged darkvision and a nonvisual sense", () => {
  const { target, Mode, disposed, controlled } = setup();
  const guard = new Token("guard", { lightPerception: enabled });
  const scout = new Token("scout", { basicSight: { enabled: true, range: 25 }, tremor: enabled });
  const ordinary = inspect(guard, target);
  assert.equal(ordinary.physical, TIER.DARK);
  assert.equal(ordinary.distance, 25);
  assert.equal(ordinary.sight, false);
  assert.equal(ordinary.other, null);
  assert.equal(inspect(scout, target).sight, true);
  scout.document.detectionModes.basicSight.range = 24;
  assert.equal(inspect(scout, target).sight, false);
  Mode._testCollision = () => true;
  const result = inspect(scout, target);
  assert.deepEqual([result.wall, result.blocked, result.sight, result.other], [true, true, false, true]);
  assert.equal(inspect(scout, null, point).other, null);
  assert.equal(target.detectionFilter, "original");
  assert.equal(disposed(), 5);
  assert.deepEqual(controlled.map(t => t.id), ["a", "b"]);
  assert.equal(perception.observer(), null);
});

test("a successful light check outside the model is explained without changing the verdict", () => {
  const { target } = setup();
  const guard = new Token("guard", { lightPerception: enabled });
  assert.equal(inspect(guard, target).lightMismatch, false);
  CONFIG.Canvas.detectionModes.lightPerception.testVisibility = () => true;
  const alternate = inspect(guard, target);
  assert.equal(alternate.sight, true);
  assert.equal(alternate.lightMismatch, true);
  guard.actor = { system: { traits: { senses: { sid: true } } } };
  assert.equal(inspect(guard, target).lightMismatch, false);
});

test("selected low-light tokens cannot enlarge physical illumination or a guard's vision", () => {
  const torch = source("torch", 0, {}, { multiplier: 2 });
  torch.object.document.getFlag = (module, key) => key === "config" ? {} : false;
  const { target } = setup([torch], TIER.DARK, true);
  const ordinary = new Token("guard", { lightPerception: enabled });
  const elf = new Token("elf", { lightPerception: enabled }, true);
  assert.equal(evaluate(point).tier, TIER.NORMAL);
  assert.equal(inspect(ordinary, target).physical, TIER.DIM);
  assert.equal(inspect(ordinary, target).perceived, TIER.DIM);
  assert.equal(inspect(elf, target).perceived, TIER.NORMAL);
  assert.equal(evaluate(point).tier, TIER.NORMAL);
  setup([], TIER.DIM);
  assert.equal(inspect(elf, null, point).perceived, TIER.NORMAL);
  assert.equal(inspect(ordinary, null, point).perceived, TIER.DIM);
});

test("a longer probe radius still respects the wall-clipped shape and skips registration", () => {
  const torch = source("torch");
  torch.object.document.getFlag = () => false;
  const { target } = setup([torch]);
  const elf = new Token("elf", { lightPerception: enabled }, true);
  target.center = { x: 50, y: 0 };
  assert.equal(inspect(elf, target).perceived, null);
  torch._getPolygonConfiguration = () => ({ angle: 90 });
  torch._getPolygonBackend = () => ({ create: (origin, config) => {
    assert.deepEqual(config, { angle: 90, radius: 80 });
    return { contains: x => x < 60 };
  } });
  assert.equal(inspect(elf, target).sight, true);
  target.center.x = 65;
  assert.equal(inspect(elf, target).sight, false);
  assert.equal(torch.radius, 40);
});

test("supernatural darkness, a missing source, unsupported tests and a thrown mode are distinct", () => {
  const { target, disposed } = setup([source("deeperDarkness")]);
  const scout = new Token("scout", { basicSight: { enabled: true, range: 60 }, broken: enabled });
  const result = inspect(scout, target);
  assert.equal(result.physical, TIER.SUPERNATURAL_DARK);
  assert.equal(result.sight, false);
  assert.equal(result.modes[1].success, null);
  CONFIG.Canvas.detectionModes.basicSight.testVisibility = () => {
    target.detectionFilter = "changed";
    throw new Error("unsupported");
  };
  assert.equal(inspect(scout, target).sight, null);
  assert.equal(target.detectionFilter, "original");
  assert.equal(perception.observer(), null);
  assert.equal(disposed(), 2);
  scout.vision = { object: scout };
  assert.equal(inspect(scout, target).perceived, null);
  assert.equal(inspect(scout, null, { x: 999, y: 0 }), null);
  game.user.isGM = false;
  assert.equal(inspect(scout, target), null);
  assert.equal(disposed(), 2);
});

test("system and token vision settings and scene padding gate the isolated observer", () => {
  const { target } = setup([], TIER.DIM);
  const elf = new Token("elf", { lightPerception: enabled }, true);
  game.settings.get = () => false;
  assert.equal(inspect(elf, target).perceived, TIER.DIM);
  game.settings.get = () => true;
  elf.document.getFlag = () => true;
  assert.equal(inspect(elf, target).perceived, TIER.DIM);
  elf.center.x = 501;
  assert.equal(inspect(elf, target).sight, null);
});

test("blinded sources skip basic sight but let special modes decide", () => {
  const { target } = setup();
  const guard = new Token("guard", { lightPerception: enabled, special: enabled });
  guard.vision = { object: guard, los: {}, isBlinded: true };
  CONFIG.Canvas.detectionModes.special = { type: 0, testVisibility: () => true };
  const result = inspect(guard, target);
  assert.equal(result.blinded, true);
  assert.deepEqual(result.modes.map(m => m.success), [false, true]);
  assert.equal(result.sight, true);
});

test("disabled sight, a malformed visibility test and invalid points stay unavailable", () => {
  const { target, disposed } = setup();
  const guard = new Token("guard", { lightPerception: enabled });
  guard.document.sight = { enabled: false };
  const report = inspect(guard, target);
  assert.equal(report.distance, 25);
  assert.equal(report.physical, TIER.DARK);
  assert.equal(report.perceived, null);
  assert.equal(report.sight, null);
  assert.equal(disposed(), 0);
  guard.document.sight.enabled = true;
  canvas.visibility._createVisibilityTestConfig = () => ({ tests: [] });
  assert.equal(inspect(guard, target).sight, null);
  assert.equal(inspect(guard, null, { ...point, elevation: NaN }), null);
  target.destroyed = true;
  assert.equal(inspect(guard, target), null);
  assert.equal(disposed(), 1);
});

test("a live observer keeps its own memo and a nested probe restores the previous observer", () => {
  const { target, disposed } = setup([], TIER.DIM, true);
  const guard = new Token("guard", { lightPerception: enabled });
  const live = guard.vision = { sourceId: "live", object: guard, los: {} };
  const outer = { sourceId: "other" };
  const frame = globalThis.requestAnimationFrame;
  let clear;
  globalThis.requestAnimationFrame = fn => { clear = fn; };
  try {
    perception.withObserver(outer, () => {
      assert.equal(perception.perceivedTier(point, live), TIER.NORMAL);
      assert.equal(inspect(guard, target).perceived, TIER.DIM);
      assert.equal(perception.observer(), outer);
      assert.equal(perception.perceivedTier(point, live), TIER.NORMAL);
    });
    assert.equal(disposed(), 0);
  } finally {
    clear?.();
    if (frame) globalThis.requestAnimationFrame = frame;
    else delete globalThis.requestAnimationFrame;
  }
});

test("an active darkness setting Dim still prevents the low-light ambient lift", () => {
  const dark = source("darkness", 25, { transform: { op: "clamp", max: TIER.DIM } });
  const { target } = setup([dark], TIER.DIM);
  const elf = new Token("elf", { lightPerception: enabled }, true);
  assert.equal(inspect(elf, target).perceived, TIER.DIM);
});

test("a light with low-light scaling disabled keeps its authored range", () => {
  const torch = source("torch");
  torch.object.document.getFlag = (module, key) => key === "disableLowLight" ? true : {};
  const { target } = setup([torch]);
  const elf = new Token("elf", { lightPerception: enabled }, true);
  assert.equal(inspect(elf, target).perceived, TIER.DIM);
});

geometryTests()("only a light projected into a pit pays the drop against its spell radius", t => {
  const day = Object.assign(source("daylight"), { elevation: -10 });
  const dark = Object.assign(source("deeperDarkness", 32), { elevation: -10 });
  const { target } = setup([day, dark], TIER.NORMAL);
  canvas.scene = {};
  canvas.perception = { update() {} };
  const polygons = [new PIXI.Polygon([-55, -65, 55, -65, 55, 65, -55, 65])];
  t.after(sunken.register("test", () => [{ polygons, top: 0, bottom: -125 }]));
  target.center = { x: 45, y: 0.5 };
  target.document.elevation = -10;
  const point = { ...target.center, elevation: -10 };
  for (const [height, expected] of [[-10, TIER.NORMAL], [5, TIER.DARK], [-10, TIER.NORMAL]]) {
    day.elevation = height;
    assert.equal(evaluate(point).tier, expected);
    for (const lowLight of [false, true]) {
      const guard = new Token("guard", { lightPerception: enabled }, lowLight);
      const report = inspect(guard, target);
      assert.equal(report.physical, expected);
      assert.equal(report.perceived, expected);
      assert.equal(evaluate(point).tier, expected);
    }
  }
});

geometryTests()("a probe preserves a sunken floor and the live emission", t => {
  const torch = Object.assign(source("torch"), { elevation: 10 });
  const { target } = setup([torch]);
  const guard = new Token("guard", { lightPerception: enabled });
  canvas.scene = {};
  canvas.perception = { update() {} };
  const polygons = [new PIXI.Polygon([-55, -65, 55, -65, 55, 65, -55, 65])];
  t.after(sunken.register("test", () => [{ polygons, top: 0, bottom: -5 }]));
  target.document.elevation = -5;
  for (const [x, tier] of [[11, TIER.NORMAL], [15, TIER.DIM], [38, TIER.DARK]]) {
    target.center = { x, y: 0.5 };
    const sample = { ...target.center, elevation: -5 };
    assert.equal(evaluate(sample).tier, tier);
    const report = inspect(guard, target);
    assert.equal(report.physical, tier);
    assert.equal(report.perceived, tier);
    assert.equal(evaluate(sample).tier, tier);
  }
  assert.equal(inspect(guard, null, { x: 15, y: 0.5, elevation: 0 }).physical, TIER.NORMAL);
});

test("unknown shadow geometry still permits nonvisual tests", t => {
  const { target } = setup();
  const guard = new Token("guard", { lightPerception: enabled, tremor: enabled });
  perception.setUmbraModel({ clampAt() { throw new Error("no geometry"); } });
  t.after(() => perception.setUmbraModel(null));
  const report = inspect(guard, target);
  assert.equal(report.physical, TIER.DARK);
  assert.equal(report.perceived, null);
  assert.equal(report.sight, null);
  assert.equal(report.other, true);
  assert.equal(target.detectionFilter, "original");
});

test("only the GM gets a Test Vision control and the handler rechecks permissions", async () => {
  setup();
  const hooks = {};
  globalThis.Hooks = { on: (event, fn) => { hooks[event] = fn; } };
  foundry.applications = { api: { ApplicationV2: class {} } };
  const { registerSceneControls } = await import("../../src/scripts/ui/test-vision.mjs");
  registerSceneControls();
  const controls = { lighting: { tools: {} }, tokens: { tools: {} } };
  game.user.isGM = false;
  hooks.getSceneControlButtons(controls);
  assert.deepEqual(controls.lighting.tools, {});
  assert.deepEqual(controls.tokens.tools, {});
  game.user.isGM = true;
  hooks.getSceneControlButtons(controls);
  const button = controls.lighting.tools.pf1TestVision;
  assert.equal(button.title, "PF1LIGHTING.TestVision.Title");
  assert.equal(controls.tokens.tools.pf1TestVision.onChange, button.onChange);
  game.user.isGM = false;
  assert.equal(button.onChange(), undefined);
});
