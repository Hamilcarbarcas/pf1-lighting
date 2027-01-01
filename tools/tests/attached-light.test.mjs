// Run with PF1_CLIPPER_PATH set to Foundry's clipper.js, or with clipper-lib@6.4.2 installed.
import assert from "node:assert/strict";
import { TIER, stepTier } from "../../src/scripts/model/tiers.mjs";
import { evaluate } from "../../src/scripts/model/evaluate.mjs";
import * as companion from "../../src/scripts/model/companion.mjs";
import * as field from "../../src/scripts/model/field.mjs";
import * as registry from "../../src/scripts/model/registry.mjs";
import { at, geometryTests, scene } from "./lighting-scene.mjs";

const test = geometryTests();
const { DARK, DIM, NORMAL } = TIER;
const gm = { id: "gm", isGM: true, isSelf: true };
const users = new Map([[gm.id, gm]]);
users.activeGM = gm;
let serial = 0;
globalThis._del = Symbol("delete");
globalThis.foundry = { utils: { randomID: () => "random" + (++serial) } };
globalThis.game = {
  time: { worldTime: 0 }, modules: new Map(), user: gm, users, scenes: [],
  settings: { get: () => { throw new Error("unregistered"); } },
};
companion.registerOperations();

/** Merge as an update does: a key the change omits keeps its old value. */
function merge(target, change) {
  for (const [key, value] of Object.entries(change)) {
    if (value && typeof value === "object" && !Array.isArray(value)) merge(target[key] ??= {}, value);
    else target[key] = value;
  }
}

/** A canvas whose sources come from their documents, with 1 px to the foot, and one token at 0, 0. */
function setup() {
  companion.teardown();
  scene([]);
  const lights = [canvas.environment.globalLightSource], darknesses = [];
  canvas.environment.globalLightSource.active = false;
  Object.assign(canvas.effects, { lightSources: lights, darknessSources: darknesses });
  const updates = [];
  canvas.perception = { update: (flags) => updates.push(flags) };
  canvas.grid = { size: 1 };
  canvas.ready = true;

  const Source = (list) => class {
    updateId = 0;
    data = {};
    constructor({ sourceId, object }) { Object.assign(this, { sourceId, object, active: false }); }
    initialize(change = {}) {
      Object.assign(this.data, change);
      const { x, y, elevation, dim, bright } = this.data, radius = Math.max(dim, bright);
      Object.assign(this, { x, y, elevation, radius, shape: new PIXI.Circle(x, y, radius).toPolygon() });
      this.updateId++;
    }
    add() { if (!list.includes(this)) list.push(this); this.active = true; }
    remove() { const i = list.indexOf(this); if (i >= 0) list.splice(i, 1); this.active = false; }
  };
  globalThis.CONFIG = {
    Canvas: { lightSourceClass: Source(lights), darknessSourceClass: Source(darknesses) },
    AmbientLight: {
      documentClass: class {
        constructor(data) { Object.assign(this, structuredClone(data)); }
        updateSource(change) { merge(this, structuredClone(change)); }
        getFlag(scope, key) { return this.flags[scope]?.[key]; }
      },
      objectClass: class {
        constructor(document) { Object.assign(this, { document, sourceId: "AmbientLight." + document._id }); }
        _getLightSourceData() {
          const { x, y, elevation, rotation, config } = this.document;
          return { x, y, elevation, rotation, color: null, ...config, dim: config.dim ?? 0, bright: config.bright ?? 0 };
        }
      },
    },
  };

  const doc = {
    documentName: "Token", uuid: "bearer", id: "bearer", x: 0, y: 0, elevation: 0, rotation: 0, flags: {},
    parent: canvas.scene = { tokens: [], regions: [] },
    async update(change) {
      const records = change["flags.pf1-lighting.effects"];
      this.flags = { "pf1-lighting": { effects: records === _del ? [] : structuredClone(records) } };
    },
  };
  canvas.scene.tokens.push(doc);
  globalThis.fromUuid = async () => doc;
  const sources = () => [...lights.slice(1), ...darknesses];
  return { doc, updates, sources };
}

const torch = { id: "glow", docId: "fixed", preset: "torch" };
/** Write a record to the token and reconcile, as `updateToken` does. */
async function apply(doc, effect) {
  assert.ok(await companion.apply(doc, effect));
  return companion.sync();
}

/** The tier the point query and the cached field give at a distance from the token. */
function check(x, expected) {
  assert.equal(evaluate({ x, y: 0.5 }).tier, expected, "point");
  const tiers = at(field.get().cells, x, 0.5).filter((c) => c.kind === "clip").map(({ emission: e, base }) =>
    Math.hypot(x, 0.5) <= e.inner ? e.tier : Math.min(stepTier(base, e.steps), e.cap));
  assert.equal(Math.max(DARK, ...tiers), expected, "field");
}

test("reapplying an effect under the same IDs replaces the light it emits", async () => {
  const { doc, updates, sources } = setup();
  await apply(doc, { ...torch, light: { bright: 20, dim: 40 } });
  check(15, NORMAL);
  for (const [bright, tier] of [[10, DIM], [20, NORMAL]]) {
    updates.length = 0;
    await apply(doc, { ...torch, light: { bright, dim: 40 } });
    assert.equal(companion.list(doc)[0].light.bright, bright);
    const [live, ...others] = sources();
    assert.deepEqual(others, []);
    assert.equal(live.sourceId, "AmbientLight.fixed");
    assert.equal(live.data.bright, bright);
    assert.equal(registry.emitters().find((e) => e.source === live).emission.inner, bright);
    check(15, tier);
    assert.ok(updates.length, "the canvas was asked to redraw");
  }
});

test("a field the new record leaves out returns to its default", async () => {
  const { doc, sources } = setup();
  await apply(doc, { id: "glow", docId: "fixed", light: { dim: 40, bright: 20, color: "#ff0000" }, config: { cap: DIM } });
  assert.equal(sources()[0].data.color, "#ff0000");
  await apply(doc, { id: "glow", docId: "fixed", light: { dim: 40, bright: 20 } });
  assert.equal(sources()[0].data.color, null);
  assert.equal(sources()[0].object.document.getFlag("pf1-lighting", "config").cap, undefined);
});

test("model flags follow the record", async () => {
  const { doc, sources } = setup();
  await apply(doc, torch);
  check(5, NORMAL);
  const { light } = companion.list(doc)[0];
  await apply(doc, { ...torch, light, config: { emitTier: DIM, cap: DIM } });
  assert.equal(sources()[0].object.document.getFlag("pf1-lighting", "config").emitTier, DIM);
  check(5, DIM);
});

test("a darkness changes in place too, and trades places with a light", async () => {
  const { doc, updates, sources } = setup();
  // Only a darkness moves edges, so only one coming, changing or going re-sweeps the other lights.
  const swept = () => updates.splice(0).some((u) => u.initializeLighting);
  await apply(doc, torch);
  assert.equal(swept(), false);
  await apply(doc, { ...torch, preset: "darkness" });
  assert.equal(registry.suppressors()[0].level, 2);
  assert.ok(swept());
  const [shroud] = sources();
  await apply(doc, { ...torch, preset: "darkness", config: { level: 5 }, light: { dim: 60 } });
  assert.equal(registry.suppressors().length, 1);
  assert.equal(registry.suppressors()[0].level, 5);
  assert.equal(sources()[0], shroud);
  assert.equal(shroud.radius, 60);
  assert.ok(swept());
  await apply(doc, torch);
  assert.equal(registry.suppressors().length, 0);
  assert.equal(sources().length, 1);
  check(5, NORMAL);
  assert.ok(swept());
});

test("a reapplied light keeps its source, so its update count goes on under the same ID", async () => {
  const { doc, sources } = setup();
  await apply(doc, torch);
  const [live] = sources();
  let last = live.updateId;
  for (const bright of [10, 20, 5]) {
    await apply(doc, { ...torch, light: { bright, dim: 40 } });
    assert.equal(sources()[0], live);
    // Core's light cache redraws a light only when the count under its ID has changed.
    assert.ok(live.updateId > last);
    // PF1 re-initializes every light through its placeable when low-light vision changes.
    live.object.initializeLightSource();
    assert.equal(live.object.lightSource, live);
    assert.equal(live.data.bright, bright);
    last = live.updateId;
  }
});

test("a change that cannot be built leaves no light behind, and the next good one works", async (t) => {
  const { doc, sources } = setup();
  await apply(doc, torch);
  const errors = t.mock.method(console, "error", () => {});
  const { objectClass } = CONFIG.AmbientLight;
  CONFIG.AmbientLight.objectClass = class extends objectClass {
    _getLightSourceData() { throw new Error("invalid"); }
  };
  await apply(doc, { ...torch, light: { bright: 10, dim: 40 } });
  assert.equal(errors.mock.callCount(), 1);
  assert.deepEqual(sources(), []);
  check(5, DARK);
  CONFIG.AmbientLight.objectClass = objectClass;
  assert.equal(companion.sync().built, 1);
  assert.equal(sources().length, 1);
  check(15, DIM);
});

test("changes that are not in the document keep the live source", async () => {
  const { doc, sources } = setup();
  const lamp = { ...torch, light: { bright: 20, dim: 40, angle: 90 }, fuel: { hours: 6 } };
  assert.equal((await apply(doc, lamp)).built, 1);
  const [live] = sources();
  for (const change of [{}, { fuel: { hours: 6, consumed: 1 } }, { expires: 900 }, { source: "buff" }, { label: "Lamp" }]) {
    const report = await apply(doc, { ...lamp, ...change });
    assert.deepEqual(report, { built: 0, refreshed: 1, removed: 0 });
    assert.equal(sources()[0], live);
  }
});
