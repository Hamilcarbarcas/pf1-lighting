import { test } from "node:test";
import assert from "node:assert/strict";
import * as companion from "../../src/scripts/model/companion.mjs";
import * as carry from "../../src/scripts/model/carry.mjs";
import * as fuel from "../../src/scripts/model/light-items.mjs";
import { applyPreset, BUILT_IN } from "../../src/scripts/model/presets.mjs";
import * as socket from "../../src/scripts/socket.mjs";

const gm = { id: "gm", isGM: true, isSelf: true };
const users = new Map([[gm.id, gm], ["owner", { id: "owner", isGM: false }]]);
users.activeGM = gm;
users.filter = f => [...users.values()].filter(f);
let serial = 0;
const hooks = {};
globalThis.Hooks = { on: (name, fn) => { hooks[name] = fn; } };
globalThis._del = Symbol("delete");
globalThis.foundry = { utils: { randomID: () => "light" + (++serial) } };
globalThis.ChatMessage = { create() {}, getSpeaker() {} };
companion.registerOperations();
carry.registerHooks();
fuel.setRecordReader(companion.list);

function setup(mode = "ignore") {
  companion.teardown();
  const docs = new Map();
  const active = new Map();
  const scene = { tokens: [] };
  globalThis.game = {
    time: { worldTime: 100 }, modules: new Map(), user: gm, users,
    i18n: { format: key => key }, scenes: [scene], settings: { get: () => mode },
  };
  globalThis.fromUuid = async uuid => docs.get(uuid);
  globalThis.canvas = { ready: true, scene, grid: { size: 100 } };
  class Source {
    constructor({ object }) { this.object = object; }
    initialize(data) { this.data = data; }
    add() { active.set(this.data._id, this.data); }
    remove() { active.delete(this.data._id); }
  }
  globalThis.CONFIG = {
    Canvas: { darknessSourceClass: class extends Source {}, lightSourceClass: Source },
    AmbientLight: {
      documentClass: class {
        constructor(data) { Object.assign(this, data); }
        updateSource(next) { Object.assign(this, next); }
      },
      objectClass: class {
        constructor(doc) { this.doc = doc; this.sourceId = doc._id; }
        _getLightSourceData() { return { ...this.doc }; }
      },
    },
  };
  function token(uuid) {
    const doc = {
      documentName: "Token", uuid, x: 10, y: 20, parent: scene,
      flags: { "pf1-lighting": {} }, canUserModify: u => u?.id === "owner",
      async update(change) {
        const list = change["flags.pf1-lighting.effects"];
        this.flags["pf1-lighting"].effects = list === _del ? [] : structuredClone(list);
      },
    };
    const items = [];
    items.get = id => items.find(i => i.id === id);
    doc.actor = { documentName: "Actor", uuid: "actor" + uuid, items, testUserPermission: u => u.id === "owner", getActiveTokens: () => [doc] };
    docs.set(uuid, doc);
    scene.tokens.push(doc);
    return doc;
  }
  return { docs, active, token, doc: token("bearer") };
}

function torch(doc, id) {
  const item = {
    id, actor: doc.actor, name: "Torch", system: { quantity: 2 },
    async update(change) { this.system.quantity = change["system.quantity"]; },
  };
  doc.actor.items.push(item);
  return item;
}

const record = (doc, id) => companion.list(doc).find(r => r.id === id);
const cover = (doc, r, covered = true) => companion.setCovered(doc.uuid, r.id, r.docId, covered);
const tick = () => new Promise(resolve => setImmediate(resolve));

test("the GM's active Lighting sidebar cannot filter out synthetic equipment or darkness", async () => {
  const { doc, active } = setup();
  const Base = CONFIG.AmbientLight.objectClass;
  CONFIG.AmbientLight.objectClass = class extends Base {
    get isFilteredOut() { return true; } // v14 sidebar has no row for this document
    _getLightSourceData() { return { ...this.doc, disabled: this.isFilteredOut }; }
  };
  for (const preset of ["torch", "deeperDarkness"]) {
    await companion.apply(doc, { id: preset, preset });
    companion.sync();
    assert.equal(active.get(record(doc, preset).docId).disabled, false);
  }
  const mapLight = new CONFIG.AmbientLight.objectClass({ _id: "map" });
  assert.equal(mapLight.isFilteredOut, true);
});

test("cover is local to one source, survives reload and follows movement for both polarities", async () => {
  for (const negative of [true, false]) {
    const { doc, active } = setup();
    await companion.apply(doc, { id: "a", expires: 220, light: { negative } });
    await companion.apply(doc, { id: "b", light: { negative: !negative } });
    const [a, b] = companion.list(doc);
    assert.equal(companion.sync().built, 2);
    assert.ok(await cover(doc, a));
    assert.equal(companion.sync().removed, 1);
    assert.deepEqual([...active.keys()], [b.docId]);
    companion.teardown();
    doc.flags = JSON.parse(JSON.stringify(doc.flags));
    doc.x = 42;
    game.time.worldTime = 140;
    assert.equal(companion.sync().built, 1);
    assert.ok(await cover(doc, a, false));
    assert.equal(companion.sync().built, 1);
    assert.equal(active.get(a.docId).x, 42);
    assert.deepEqual(companion.list(doc), [a, b]);
  }
});

test("cover follows the same item through a refresh but not a replacement in the HUD slot", async () => {
  const { doc, active } = setup("consume");
  const first = torch(doc, "first"), second = torch(doc, "second");
  const effect = { id: "hud", item: first.id, preset: "torch" };
  await companion.apply(doc, effect);
  const old = record(doc, "hud");
  assert.ok(await cover(doc, old));
  game.user = users.get("owner");
  await companion.apply(doc, { ...effect, covered: false });
  const refreshed = record(doc, "hud");
  assert.ok(refreshed.covered);
  game.time.worldTime = 120;
  await companion.apply(doc, { id: "hud", item: second.id, preset: "torch", covered: true,
    fuel: { itemId: second.id, item: "Torch", hours: 1 } });
  const replacement = record(doc, "hud");
  assert.equal(replacement.covered, undefined);
  assert.equal(replacement.litAt, 120);
  companion.sync();
  assert.deepEqual([...active.keys()], [replacement.docId]);
  game.user = gm;
  assert.equal(await cover(doc, refreshed, false), false);
});

test("GM only, reject stale windows, inactive buffs, expiry and deleted sources", async () => {
  const { doc, docs } = setup();
  const buff = { documentName: "Item", type: "buff", system: { active: true } };
  docs.set("buff", buff);
  const effect = { id: "a", source: "buff", expires: 150 };
  await companion.apply(doc, effect);
  const a = record(doc, "a");
  for (const id of ["owner", "unknown"]) {
    game.user = { id };
    assert.equal(await cover(doc, a), false);
  }
  game.user = gm;
  assert.ok(await cover(doc, a));
  await companion.apply(doc, { ...effect, label: "updated" });
  const updated = record(doc, "a");
  assert.ok(updated.covered);
  assert.equal(await cover(doc, a, false), false);
  buff.system.active = false;
  assert.equal(await cover(doc, updated, false), false);
  docs.delete("buff");
  assert.equal(await cover(doc, updated, false), false);
  docs.set("buff", buff);
  buff.system.active = true;
  game.time.worldTime = 150;
  assert.equal(await cover(doc, updated, false), false);
  assert.equal((await companion.sweep()).expired, 1);
  assert.equal(await cover(doc, updated, false), false);
  assert.equal(companion.list(doc).length, 0);
});

test("fuel continues while covered and a late charge cannot reveal or recreate a light", async () => {
  const { doc } = setup("consume");
  const item = torch(doc, "i");
  await companion.apply(doc, { id: "hud", item: "i", fuel: { itemId: "i", item: "Torch", hours: 1 } });
  const a = record(doc, "hud");
  await Promise.all([cover(doc, a), fuel.burn(3700), fuel.burn(3701)]);
  assert.equal(item.system.quantity, 1);
  assert.equal(record(doc, "hud").fuel.consumed, 1);
  assert.ok(record(doc, "hud").covered);
  game.time.worldTime = 7300;
  assert.equal(await cover(doc, a, false), false);
  assert.equal((await fuel.burn()).extinguished, 1);
  assert.equal(await socket.request("bill", { anchorUuid: doc.uuid, id: "hud", docId: a.docId, worldTime: 10900 }), false);
  assert.equal(companion.list(doc).length, 0);
});

test("the inventory handoff retains cover, expiry and the burn clock", async () => {
  const { doc, token } = setup();
  const receiver = token("receiver");
  const item = torch(doc, "a");
  await companion.apply(doc, { id: "hud", item: "a", expires: 9000, fuel: { itemId: "a", item: "Torch", hours: 1 } });
  await cover(doc, record(doc, "hud"));
  game.time.worldTime = 3700;
  await fuel.burn();
  hooks.deleteItem(item);
  await tick();
  hooks.createItem(torch(receiver, "b"));
  await tick();
  const received = record(receiver, "hud");
  assert.ok(received.covered);
  assert.equal(received.litAt, 100);
  assert.equal(received.expires, 9000);
  assert.equal(received.fuel.consumed, 1);
  assert.equal(received.fuel.itemId, "b");
  assert.equal(companion.sync().built, 0);
  assert.ok(await cover(receiver, received, false));
  assert.equal(companion.sync().built, 1);
  assert.equal(companion.list(doc).length, 0);
});

test("one logical effect on two tokens has independent sources and owner refresh retains cover", async () => {
  const { doc, token, active } = setup();
  const other = token("other");
  await companion.apply([doc, other], { id: "one" });
  const a = record(doc, "one");
  const b = record(other, "one");
  companion.sync();
  assert.equal(active.size, 2);
  assert.ok(await cover(doc, a));
  companion.sync();
  assert.deepEqual([...active.keys()], [b.docId]);
  game.user = users.get("owner");
  await companion.apply(doc, a);
  await companion.apply(other, { ...b, covered: true });
  assert.ok(record(doc, "one").covered);
  assert.ok(!record(other, "one").covered);
});

test("picking the same covered torch keeps its remaining burn time", async () => {
  const { doc } = setup("consume");
  const item = torch(doc, "torch1");
  const pick = { id: "hud", item: item.id, preset: "torch",
    fuel: { itemId: item.id, item: item.name, hours: 1, consumed: 0 } };
  await companion.apply(doc, pick);
  await cover(doc, record(doc, "hud"));
  game.time.worldTime = 3699;
  game.user = users.get("owner");
  await companion.apply(doc, pick);
  game.user = gm;
  await fuel.burn(3700);
  assert.equal(item.system.quantity, 1);
  assert.equal(record(doc, "hud").litAt, 100);
  assert.equal(record(doc, "hud").fuel.consumed, 1);
  assert.ok(record(doc, "hud").covered);
});

test("a spare torch cannot restore an empty or deleted covered stack", async () => {
  const { doc } = setup("consume");
  const original = torch(doc, "original");
  torch(doc, "spare");
  await companion.apply(doc, { id: "hud", item: original.id, preset: "torch",
    fuel: { itemId: original.id, item: original.name, hours: 1 } });
  const r = record(doc, "hud");
  await cover(doc, r);
  original.system.quantity = 0;
  assert.equal(await cover(doc, r, false), false);
  doc.actor.items.shift();
  assert.equal(await cover(doc, r, false), false);
  assert.ok(record(doc, "hud").covered);
  assert.equal(companion.sync().built, 0);
});

test("an inventory transfer waits for a pending cover write on the former bearer", async () => {
  const { doc, token } = setup();
  const receiver = token("receiver");
  const item = torch(doc, "item1");
  await companion.apply(doc, { id: "hud", item: item.id, preset: "torch" });
  const update = doc.update.bind(doc);
  const gate = Promise.withResolvers();
  const entered = Promise.withResolvers();
  doc.update = async change => {
    entered.resolve();
    await gate.promise;
    return update(change);
  };
  const pending = cover(doc, record(doc, "hud"));
  await entered.promise;
  hooks.deleteItem(item);
  hooks.createItem(torch(receiver, "item2"));
  await tick();
  gate.resolve();
  assert.ok(await pending);
  await tick();
  assert.equal(companion.list(doc).length, 0);
  assert.equal(record(receiver, "hud").covered, true);
  assert.equal(companion.sync().built, 0);
});

// ---- Lanterns: the flask is paid for when it is poured in ----

const HOUR = 3600;
function lantern(doc, id, flasks = null, burn = null) {
  const flags = burn ? { burn } : {};
  const item = {
    id, actor: doc.actor, name: "Lantern, hooded", system: { quantity: 1 }, flags,
    getFlag: (scope, key) => flags[key],
    async update(change) {
      for (const [path, value] of Object.entries(change)) {
        const key = path.split(".").at(-1);
        flags.burn ??= {};
        if (value === _del) delete flags.burn[key];
        else flags.burn[key] = value;
      }
    },
  };
  doc.actor.items.push(item);
  if (flasks !== null) {
    const oil = torch(doc, id + "oil");
    oil.name = "Oil (flask)";
    oil.system.quantity = flasks;
    item.oil = oil;
  }
  return item;
}
const light = (doc, item, more = {}) => companion.apply(doc, { id: "hud", item: item.id, preset: "lanternHooded",
  fuel: { itemId: item.id, item: "Oil (flask)", hours: 6, consumed: 0 }, ...more });
const at = (hours) => (game.time.worldTime = 100 + hours * HOUR);

test("lighting a lantern takes a flask at once, and dousing keeps what is left of it", async () => {
  const { doc } = setup("consume");
  const item = lantern(doc, "l", 1);
  await light(doc, item);
  assert.equal(item.oil.system.quantity, 0);
  assert.equal(record(doc, "hud").fuel.consumed, 1);
  at(2);
  await fuel.burn();
  assert.equal(companion.list(doc).length, 1, "the last flask burns to its end");
  await fuel.douse(doc, record(doc, "hud"));
  assert.deepEqual(item.flags.burn, { left: 4 * HOUR });
  at(50);
  await light(doc, item);
  at(53);
  assert.equal((await fuel.burn()).extinguished, 0);
  at(54);
  assert.equal((await fuel.burn()).extinguished, 1);
  assert.deepEqual(item.flags.burn, { left: 0 });
  assert.equal(companion.list(doc).length, 0);
});

test("a lantern refills from the pack, once per flask however often time is announced", async () => {
  const { doc } = setup("consume");
  const item = lantern(doc, "l", 4);
  await light(doc, item);
  at(13);
  await Promise.all([fuel.burn(), fuel.burn()]);
  assert.equal(item.oil.system.quantity, 1);
  assert.equal(record(doc, "hud").fuel.consumed, 3);
  assert.deepEqual(item.flags.burn, { left: 5 * HOUR, at: game.time.worldTime });
});

test("an empty lantern with no oil does not light, and leaves what was lit alone", async () => {
  const { doc } = setup("consume");
  globalThis.ui = { notifications: { warn() {} } };
  const quiet = console.error;
  console.error = () => {};
  const a = lantern(doc, "a", 1), b = lantern(doc, "b");
  await light(doc, a);
  assert.equal(await light(doc, b), null);
  console.error = quiet;
  assert.equal(record(doc, "hud").item, "a");
});

test("swapping lights, clearing one and losing its token all keep a lantern's oil", async () => {
  const ways = {
    swap: (doc) => companion.apply(doc, { id: "hud", preset: "torch" }),
    relight: (doc, item) => light(doc, item),
    clear: (doc) => companion.clear(doc, "hud"),
    token: async (doc) => { fuel.registerHooks(); doc.actorLink = true; hooks.deleteToken(doc); await tick(); },
  };
  for (const [name, way] of Object.entries(ways)) {
    const { doc } = setup("consume");
    const item = lantern(doc, "l", 1);
    await light(doc, item);
    at(1);
    await way(doc, item);
    assert.equal(item.flags.burn.left, 5 * HOUR, name);
    assert.equal(item.oil.system.quantity, 0, name);
  }
});

test("a lit lantern handed over burns what is in it, without oil from its new bearer", async () => {
  for (const merged of [false, true]) {
    const { doc, token } = setup("consume");
    const receiver = token("receiver");
    const item = lantern(doc, "a", 3);
    await light(doc, item);
    at(2);
    doc.actor.items.shift();
    hooks.deleteItem(item);
    await tick();
    // A new item brings its flags; one merged into a stack finds that stack's.
    const arrived = lantern(receiver, "b", null, merged ? null : { ...item.flags.burn });
    hooks.createItem(arrived);
    await tick();
    assert.equal(record(receiver, "hud")?.fuel.itemId, "b");
    at(5);
    assert.equal((await fuel.burn()).extinguished, 0);
    at(6);
    assert.equal((await fuel.burn()).extinguished, 1);
    assert.equal(item.oil.system.quantity, 2);
  }
});

test("a lantern handed to someone already holding a light goes out with its oil", async () => {
  const { doc, token } = setup("consume");
  const receiver = token("receiver");
  await companion.apply(receiver, { id: "hud", preset: "torch" });
  const item = lantern(doc, "a", 1);
  await light(doc, item);
  at(2);
  doc.actor.items.shift();
  hooks.deleteItem(item);
  await tick();
  const arrived = lantern(receiver, "b", null, { ...item.flags.burn });
  hooks.createItem(arrived);
  await tick();
  assert.deepEqual(arrived.flags.burn, { left: 4 * HOUR });
  assert.equal(record(receiver, "hud").preset, "torch");
});

test("ignoring fuel touches no flask, and switching it on bills only from then", async () => {
  const { doc } = setup("ignore");
  const item = lantern(doc, "l", 2);
  await light(doc, item);
  at(30);
  await fuel.burn();
  assert.equal(item.oil.system.quantity, 2);
  assert.equal(item.flags.burn, undefined);
  game.settings.get = () => "consume";
  await fuel.burn();
  assert.equal(item.oil.system.quantity, 1);
  at(35);
  await fuel.burn();
  assert.equal(item.oil.system.quantity, 1);
});

test("announce only reports each flask and never puts the light out", async () => {
  const { doc } = setup("announce");
  const item = lantern(doc, "l", 0);
  await light(doc, item);
  at(6);
  assert.deepEqual(await fuel.burn(), { charged: 1, extinguished: 0 });
  assert.equal(record(doc, "hud").fuel.consumed, 2);
});

test("both the PF1 compendium bullseye name and the original alias resolve to a cone", () => {
  setup();
  for (const name of ["Bullseye lantern", "Lantern, bullseye"]) {
    assert.equal(fuel.resolve({ name }).preset, "lanternBullseye");
  }
  assert.equal(fuel.resolve({ name: "Bullseye" }), null);
});

test("only an authorized cone can lock a map bearing, move, reload, and unlock at zero", async () => {
  const { doc, active } = setup();
  doc.rotation = 180;
  await companion.apply(doc, { id: "beam", preset: "lanternBullseye", expires: 250 });
  await companion.apply(doc, { id: "round", preset: "torch" });
  const [beam, round] = companion.list(doc);
  const aim = angle => companion.aim(doc.uuid, beam.id, beam.docId, angle);
  assert.equal(beam.light.angle, 90);
  assert.equal(round.light.angle, 360);
  assert.equal(applyPreset("lanternBullseye")["config.angle"], 90);
  assert.equal(applyPreset("torch")["config.angle"], 360);
  const saved = { ...BUILT_IN.lanternBullseye, light: { angle: 55 } };
  game.settings.get = () => ({ lanternBullseye: saved });
  assert.equal(applyPreset("lanternBullseye")["config.angle"], 55);
  game.user = { id: "absent" };
  assert.equal(await aim(30), false);
  game.user = users.get("owner");
  assert.equal(await companion.aim(doc.uuid, round.id, round.docId, 0), false);
  assert.equal(await companion.aim(doc.uuid, beam.id, "stale", 0), false);
  for (const value of [-1, 360, NaN, "45"]) assert.equal(await aim(value), false);
  companion.sync();
  assert.equal(active.get(beam.docId).rotation, 180);
  assert.ok(await aim(0));
  companion.sync();
  assert.equal(active.get(beam.docId).rotation, 0);
  assert.equal(doc.rotation, 180);
  assert.deepEqual(record(doc, "beam"), { ...beam, aim: 0 });
  doc.x = 110;
  doc.rotation = 90;
  companion.moved(doc);
  assert.equal(active.get(beam.docId).x, 110);
  assert.equal(active.get(beam.docId).rotation, 0);
  assert.equal(active.get(round.docId).rotation, 90);
  assert.deepEqual(record(doc, "round"), round);
  companion.teardown();
  companion.sync();
  assert.equal(active.get(beam.docId).rotation, 0);
  assert.ok(await aim(null));
  companion.sync();
  assert.equal(active.get(beam.docId).rotation, 90);
  doc.hidden = true;
  assert.equal(await aim(260), false);
});

const pointBeam = (doc, r, degrees) => companion.aim(doc.uuid, r.id, r.docId, degrees);

test("aim, cover and handoff keep the oil, duration and other lights intact", async () => {
  const { doc, token } = setup("consume");
  const receiver = token("receiver");
  const item = lantern(doc, "first", 1);
  item.name = "Bullseye lantern";
  await light(doc, item, { preset: "lanternBullseye", expires: 100 + 8 * HOUR });
  await companion.apply(doc, { id: "other", preset: "candle" });
  const beam = record(doc, "hud");
  const other = record(doc, "other");
  assert.equal(item.oil.system.quantity, 0);
  at(2);
  const before = structuredClone(item.flags.burn);
  game.user = users.get("owner");
  assert.ok(await pointBeam(doc, beam, 270));
  assert.deepEqual(record(doc, "hud"), { ...beam, aim: 270 });
  assert.deepEqual(item.flags.burn, before);
  game.user = gm;
  assert.ok(await cover(doc, beam));
  game.user = users.get("owner");
  assert.equal(await pointBeam(doc, beam, 30), false);
  game.user = gm;
  assert.ok(await cover(doc, beam, false));
  assert.equal(record(doc, "hud").aim, 270);
  doc.actor.items.shift();
  hooks.deleteItem(item);
  await tick();
  const arrived = lantern(receiver, "second", null, { ...item.flags.burn });
  arrived.name = item.name;
  hooks.createItem(arrived);
  await tick();
  const passed = record(receiver, "hud");
  assert.notEqual(passed.docId, beam.docId);
  assert.equal(passed.fuel.itemId, arrived.id);
  assert.equal(passed.aim, 270);
  assert.equal(passed.litAt, beam.litAt);
  assert.equal(passed.expires, beam.expires);
  assert.equal(fuel.fuelOf(arrived).left, 4 * HOUR);
  assert.deepEqual(companion.list(doc), [other]);
  assert.equal(await pointBeam(doc, beam, 0), false);
  assert.equal(await pointBeam(receiver, beam, 0), false);
  assert.ok(await pointBeam(receiver, passed, null));
  assert.equal(record(receiver, "hud").aim, undefined);
  at(6);
  assert.equal(await pointBeam(receiver, passed, 90), false);
  assert.equal((await fuel.burn()).extinguished, 1);
});

test("refresh keeps a bearing for the same item only and rejects stale controls", async () => {
  const { doc } = setup();
  const a = lantern(doc, "a"), b = lantern(doc, "b");
  const cone = { preset: "lanternBullseye" };
  await light(doc, a, cone);
  const first = record(doc, "hud");
  assert.ok(await pointBeam(doc, first, 0));
  await light(doc, a, cone);
  const refreshed = record(doc, "hud");
  assert.equal(refreshed.aim, 0);
  assert.equal(await pointBeam(doc, first, 40), false);
  await light(doc, b, cone);
  assert.equal(record(doc, "hud").aim, undefined);
  assert.equal(await pointBeam(doc, refreshed, 20), false);
  assert.ok(await pointBeam(doc, record(doc, "hud"), 45));
  await light(doc, b);
  assert.equal(record(doc, "hud").aim, undefined);
});

test("custom cones can aim, stale, orphaned and expired effects cannot", async () => {
  const { doc, docs } = setup();
  const buff = { documentName: "Item", type: "buff", system: { active: true } };
  docs.set("source", buff);
  const effect = { id: "cone", source: "source", light: { angle: 35, bright: 10 }, expires: 120 };
  await companion.apply(doc, effect);
  const beam = record(doc, "cone");
  assert.ok(await pointBeam(doc, beam, 82));
  await companion.apply(doc, { ...effect, label: "Renewed" });
  const current = record(doc, "cone");
  assert.equal(current.aim, 82);
  assert.equal(await pointBeam(doc, beam, 10), false);
  buff.system.active = false;
  assert.equal(await pointBeam(doc, current, 30), false);
  docs.delete("source");
  assert.equal(await pointBeam(doc, current, 40), false);
  docs.set("source", buff);
  buff.system.active = true;
  game.time.worldTime = 120;
  assert.equal(await pointBeam(doc, current, 50), false);
  assert.equal(record(doc, "cone").aim, 82);
});

test("existing circular records and edited tables keep their saved shape and names", async () => {
  const { doc, active } = setup();
  const saved = { id: "lamp", docId: "legacy", preset: "lanternBullseye",
    light: { bright: 60, dim: 120 }, config: {} };
  doc.flags["pf1-lighting"].effects = [structuredClone(saved)];
  companion.sync();
  assert.deepEqual(record(doc, "lamp"), saved);
  assert.equal(active.get("legacy").config.angle, undefined);
  assert.equal(await pointBeam(doc, saved, 10), false);
  const custom = { ...BUILT_IN.lanternBullseye, light: { bright: 10, dim: 25 } };
  game.settings.get = (_, key) => key === "lightItems" ? { "Old lens": { preset: "lanternBullseye" } }
    : { lanternBullseye: custom };
  assert.equal(applyPreset("lanternBullseye")["config.angle"], undefined);
  assert.equal(fuel.resolve({ name: "Bullseye lantern" }), null);
  assert.equal(fuel.resolve({ name: "Old lens" }).preset, "lanternBullseye");
});

test("a turning cone invalidates lighting once and following it restores the next rotation", async () => {
  const { doc, active } = setup();
  const updates = [];
  canvas.perception = { update: options => updates.push(options) };
  await companion.apply(doc, { id: "east", light: { angle: 45, dim: 25 } });
  const east = record(doc, "east");
  companion.sync();
  updates.length = 0;
  assert.ok(await pointBeam(doc, east, 270));
  companion.sync();
  assert.equal(updates.length, 1);
  assert.equal(updates[0].refreshLighting, true);
  assert.equal(updates[0].initializeLighting, false);
  assert.equal(active.get(east.docId).rotation, 270);
  companion.sync();
  assert.equal(updates.length, 1);
  await pointBeam(doc, east, null);
  companion.sync();
  doc.rotation = 125;
  companion.moved(doc);
  assert.equal(active.get(east.docId).rotation, 125);
});

test("the GM validates the requester and only the chosen cone changes", async () => {
  const { doc } = setup();
  const stranger = { id: "stranger", isGM: false };
  users.set(stranger.id, stranger);
  for (const id of ["first", "second"]) await companion.apply(doc, { id, preset: "lanternBullseye" });
  const [first, second] = companion.list(doc);
  game.user = stranger;
  assert.equal(await pointBeam(doc, first, 80), false);
  game.user = gm;
  assert.ok(await pointBeam(doc, second, 90));
  game.user = users.get("owner");
  assert.ok(await pointBeam(doc, first, 270));
  assert.equal(record(doc, "first").aim, 270);
  assert.equal(record(doc, "second").aim, 90);
  assert.ok(await pointBeam(doc, first, null));
  assert.deepEqual(record(doc, "first"), first);
  assert.equal(record(doc, "second").aim, 90);
  users.delete(stranger.id);
});
