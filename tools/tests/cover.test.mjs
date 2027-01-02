import { test } from "node:test";
import assert from "node:assert/strict";
import * as companion from "../../src/scripts/model/companion.mjs";
import * as carry from "../../src/scripts/model/carry.mjs";
import * as fuel from "../../src/scripts/model/light-items.mjs";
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

function sceneForPlacement(mode = "ignore") {
  const f = setup(mode);
  const scene = f.doc.parent;
  scene.dimensions = { sceneRect: { contains: (x, y) => x >= 0 && y >= 0 && x < 800 && y < 600 } };
  scene.tokens.get = id => scene.tokens.find(d => d.id === id);
  const other = f.token("other");
  other.id = other.uuid;
  other.x = 500;
  f.doc.id = f.doc.uuid;
  globalThis.fromUuidSync = id => f.docs.get(id);
  return { ...f, scene, other };
}

const place = (doc, r, dest) => companion.move(doc.uuid, r.id, r.docId, dest);
const floor = { x: 150, y: 260 };

test("drop one cone and keep its identity, level, facing, clock, cover and sibling through reload", async () => {
  const { doc, active, docs } = sceneForPlacement();
  Object.assign(doc, { level: "ground", rotation: 280, elevation: 5 });
  docs.set("buff", { documentName: "Item", type: "buff", system: { active: true } });
  await companion.apply(doc, { id: "beam", source: "buff", light: { angle: 90 }, expires: 250 });
  await companion.apply(doc, { id: "other", preset: "candle" });
  const [r, sibling] = companion.list(doc);
  companion.sync();
  await cover(doc, r);
  assert.ok(await place(doc, r, { ...floor, elevation: 87, rotation: 7 }));
  companion.sync();
  assert.equal(await companion.stateOf(doc, record(doc, "beam")), "Covered");
  assert.equal(active.size, 1);
  companion.teardown();
  doc.flags = JSON.parse(JSON.stringify(doc.flags));
  Object.assign(doc, { rotation: 135, x: 330, level: "upstairs" });
  game.time.worldTime = 120;
  await cover(doc, r, false);
  companion.sync();
  const beam = active.get(r.docId);
  assert.deepEqual([beam.x, beam.y, beam.elevation, beam.rotation, beam.levels], [150, 260, 5, 280, ["ground"]]);
  assert.equal(active.get(sibling.docId).x, 330);
  assert.deepEqual(record(doc, "other"), sibling);
  assert.ok(await place(doc, r, null));
  companion.sync();
  assert.deepEqual(record(doc, r.id), r);
  assert.equal(active.get(r.docId).rotation, 135);
  game.time.worldTime = 250;
  assert.equal(await companion.stateOf(doc, r), "Expired");
  assert.equal(await place(doc, r, floor), false);
  assert.equal((await companion.sweep()).expired, 1);
  companion.sync();
  assert.deepEqual([...active.keys()], [sibling.docId]);
});

test("a borrowed light or darkness tracks only the new carrier and can return after deletion", async () => {
  for (const negative of [true, false]) {
    const { doc, active, other, scene } = sceneForPlacement();
    await companion.apply(doc, { id: "beam", light: { negative, angle: 60 } });
    const [r] = companion.list(doc);
    companion.sync();
    await place(doc, r, floor);
    companion.sync();
    assert.ok(await place(doc, r, { tokenId: other.id }));
    companion.sync();
    assert.equal(active.size, 1);
    assert.deepEqual(companion.list(other), []);
    assert.equal(active.get(r.docId).x, other.x);
    doc.x += 80;
    assert.equal(companion.moved(doc), 0);
    other.x += 40;
    other.rotation = 60;
    assert.equal(companion.moved(other), 1);
    assert.equal(active.get(r.docId).rotation, 60);
    assert.equal(active.get(r.docId).x, other.x);
    other.hidden = true;
    assert.equal(companion.sync().removed, 1);
    assert.equal(await companion.stateOf(doc, record(doc, r.id)), "Suppressed");
    other.hidden = false;
    assert.equal(companion.sync().built, 1);
    scene.tokens.splice(scene.tokens.indexOf(other), 1);
    assert.equal(companion.sync().removed, 1);
    assert.equal(companion.canMove(doc, record(doc, r.id), users.get("owner")), false);
    assert.ok(await place(doc, r, null));
    companion.sync();
    assert.equal(active.get(r.docId).x, doc.x);
  }
});

test("the writer rejects invalid points, missing targets, hidden inventory, unauthorized users and stale requests", async () => {
  const { doc, other, docs } = sceneForPlacement();
  const item = torch(doc, "only");
  await companion.apply(doc, { id: "hud", item: item.id });
  const [r] = companion.list(doc);
  const dest = { tokenId: other.id };
  const owner = users.get("owner");
  const original = structuredClone(doc.flags);
  for (const target of [{ x: -1, y: 1 }, { x: 799.7, y: 4 }, { x: 0, y: NaN }, { x: 1, y: Infinity },
    { tokenId: doc.id }, { tokenId: "missing" }, {}, undefined]) {
    assert.equal(await place(doc, r, target), false);
  }
  other.hidden = true;
  assert.equal(await place(doc, r, dest), false);
  other.hidden = false;
  game.user = owner;
  other.canUserModify = () => false;
  assert.equal(await place(doc, r, dest), false);
  item.visible = false;
  assert.equal(await place(doc, r, floor), false);
  item.visible = true;
  item.testUserPermission = () => false;
  assert.equal(await place(doc, r, floor), false);
  item.testUserPermission = () => true;
  assert.equal(companion.canMove(doc, { ...r, covered: true }), false);
  docs.set("private", { visible: false });
  assert.equal(companion.canMove(doc, { ...r, source: "private" }), false);
  assert.deepEqual(doc.flags, original);
  assert.ok(await place(doc, r, floor));
  game.user = gm;
  await companion.apply(doc, { id: "hud", item: torch(doc, "replacement").id });
  assert.equal(record(doc, "hud").placement, undefined);
  assert.equal(await place(doc, r, null), false);
  await fuel.douse(doc, r);
  assert.notEqual(record(doc, "hud").docId, r.docId);
});

test("lost supply and a missing backing item never relight or bill another stack", async () => {
  const { doc, active } = sceneForPlacement("consume");
  const spare = torch(doc, "spare"), item = torch(doc, "one");
  await companion.apply(doc, { id: "hud", item: item.id, fuel: { itemId: item.id, item: "Torch", hours: 1 } });
  const [r] = companion.list(doc);
  await place(doc, r, floor);
  companion.sync();
  item.system.quantity = 0;
  companion.sync();
  assert.equal(active.size, 0);
  assert.equal(await companion.stateOf(doc, record(doc, "hud")), "Extinguished");
  doc.actor.items.pop();
  assert.equal(await place(doc, r, null), false);
  await fuel.burn(3900);
  assert.equal(spare.system.quantity, 2);
  assert.equal(record(doc, "hud"), undefined);
});

test("selecting either torch stack charges just that stack, including the Torches alias", async () => {
  for (const index of [0, 1]) for (const name of ["Torch", "Torches"]) {
    const { doc } = sceneForPlacement("consume");
    const items = [torch(doc, "a"), torch(doc, "b")];
    const item = items[index];
    item.system.quantity = 1;
    item.name = name;
    game.settings.get = (_m, k) => k === "fuelConsumption" ? "consume" : {};
    assert.equal(fuel.carriedBy(doc.actor).find(entry => entry.item === item).supply, 1);
    await companion.apply(doc, { id: "hud", item: item.id, preset: "torch", fuel: { itemId: item.id, item: "Torch", hours: 1 } });
    const [r] = companion.list(doc);
    doc.rotation = 120;
    await place(doc, r, floor);
    game.time.worldTime += 1800;
    await companion.apply(doc, { id: "hud", item: item.id, preset: "torch", fuel: r.fuel });
    assert.equal(record(doc, "hud").litAt, r.litAt);
    assert.equal(record(doc, "hud").placement.rotation, 120);
    await fuel.burn(3700);
    assert.equal(items[1 - index].system.quantity, 2);
    assert.equal(item.system.quantity, 0);
    assert.equal(record(doc, "hud"), undefined);
  }
});

test("physical transfer ends map placement and preserves remaining oil, cover and expiry exactly once", async () => {
  const { doc, other, active } = sceneForPlacement("consume");
  const item = lantern(doc, "lamp", 1);
  await light(doc, item, { expires: 30000 });
  const [r] = companion.list(doc);
  await place(doc, r, floor);
  await cover(doc, r);
  at(2);
  hooks.deleteItem(item);
  const arrived = lantern(other, "new");
  hooks.createItem(arrived);
  hooks.createItem(arrived);
  await tick();
  const received = record(other, "hud");
  assert.equal(received.placement, undefined);
  assert.equal(received.expires, r.expires);
  assert.equal(received.litAt, r.litAt);
  assert.equal(received.covered, true);
  assert.equal(fuel.fuelOf(arrived).left, 4 * HOUR);
  assert.equal(companion.list(doc).length, 0);
  assert.equal(companion.list(other).length, 1);
  await cover(other, received, false);
  companion.sync();
  assert.equal(active.size, 1);
  assert.equal(active.get(received.docId).x, other.x);
});

test("a local preview never commits on cancel, invalid drop, overlapping targets or a stale effect", async t => {
  const { placeControl } = await import("../../src/scripts/ui/placement.mjs");
  const { doc, other } = sceneForPlacement();
  await companion.apply(doc, { id: "fixed", preset: "torch" });
  const [r] = companion.list(doc);
  const saved = { window: globalThis.window, ui: globalThis.ui, PIXI: globalThis.PIXI, Hooks };
  t.after(() => Object.assign(globalThis, saved));
  globalThis.window = new EventTarget();
  globalThis.Hooks = { on() {}, off() {} };
  globalThis.ui = { notifications: { warn() {}, info() {} } };
  game.i18n.localize = key => key;
  globalThis.PIXI = { Graphics: class {
    clear() {} destroy() {} lineStyle() {} drawCircle() {}
  } };
  canvas.interface = { addChild() {} };
  canvas.app = { view: window };
  canvas.canvasCoordinatesFromClient = point => point;
  const token = { document: other, id: other.id, bounds: { contains: () => true } };
  canvas.tokens = { placeables: [token, { ...token }] };
  const preview = operation => placeControl({ anchor: doc.uuid, record: r.id, key: r.docId, operation });
  const send = (type, extra = {}) => window.dispatchEvent(Object.assign(new Event(type),
    { clientX: 150, clientY: 260, button: 0, ...extra }));
  for (const [event, opts] of [["keydown", { key: "Escape" }], ["pointerdown", { button: 2 }],
    ["blur", {}], ["pointerdown", { clientX: -5 }]]) {
    await preview("Drop");
    send("pointermove");
    send(event, opts);
    send("pointerdown");
  }
  await preview("Attach");
  send("pointerdown");
  await tick();
  assert.equal(record(doc, r.id), r);
  canvas.tokens.placeables.pop();
  await preview("Attach");
  send("pointerdown");
  await tick();
  assert.deepEqual(record(doc, r.id).placement, { tokenId: other.id });
  await preview("Drop");
  await companion.apply(doc, { id: r.id, preset: "candle" });
  send("pointerdown");
  await tick();
  assert.equal(record(doc, r.id).placement, undefined);
});

test("a changed quantity or a same-name item from another user cannot steal a pending light", async () => {
  const { doc, other } = sceneForPlacement();
  const item = torch(doc, "first");
  const existing = torch(other, "existing");
  existing.system.quantity = 8;
  foundry.utils.hasProperty = () => true;
  await companion.apply(doc, { id: "hud", item: item.id, preset: "torch" });
  hooks.deleteItem(item, {}, "giver");
  existing.system.quantity -= 1;
  hooks.updateItem(existing, { system: { quantity: 7 } }, {}, "giver");
  hooks.createItem(torch(other, "same"), {}, "different-user");
  await tick();
  assert.equal(record(other, "hud"), undefined);
  existing.system.quantity = 10;
  hooks.updateItem(existing, { system: { quantity: 10 } }, {}, "giver");
  await tick();
  assert.equal(record(other, "hud").item, existing.id);
});

test("a single arrival batch with two identical items cannot relight the wrong one", async () => {
  const { doc, other } = sceneForPlacement();
  const item = torch(doc, "first");
  await companion.apply(doc, { id: "hud", item: item.id, preset: "torch" });
  hooks.deleteItem(item, {}, "batch");
  hooks.createItem(torch(other, "a"), {}, "batch");
  hooks.createItem(torch(other, "b"), {}, "batch");
  await tick();
  assert.equal(companion.list(doc).length + companion.list(other).length, 0);
});

test("emptying one stack retires its light even after a restock, while oil pools across flasks", async () => {
  const { doc, active } = sceneForPlacement("consume");
  foundry.utils.hasProperty = () => true;
  const item = torch(doc, "stub");
  await companion.apply(doc, { id: "hud", item: item.id, preset: "torch" });
  await place(doc, record(doc, "hud"), floor);
  item.system.quantity = 0;
  hooks.updateItem(item, { system: { quantity: 0 } });
  await tick();
  item.system.quantity = 1;
  companion.sync();
  assert.equal(active.size, 0);
  const lamp = lantern(doc, "lamp", 1);
  const extra = torch(doc, "oil2");
  extra.name = "Oil (flask)";
  await light(doc, lamp);
  await place(doc, record(doc, "hud"), floor);
  await fuel.burn(at(6));
  assert.equal(lamp.oil.system.quantity, 0);
  assert.equal(extra.system.quantity, 1);
  assert.equal(record(doc, "hud").placement.x, floor.x);
});

test("merging a partly used torch preserves the selected unit and its next bill", async () => {
  const { doc, other } = sceneForPlacement("consume");
  game.settings.get = (_m, k) => k === "fuelConsumption" ? "consume" : {};
  foundry.utils.hasProperty = () => true;
  const giver = torch(doc, "old"), receiver = torch(other, "new");
  const stack = (item, carried) => {
    item.getFlag = () => carried;
    item.setFlag = async (_module, _key, value) => { carried = value; };
  };
  stack(giver, 1800);
  stack(receiver, 0);
  await companion.apply(doc, { id: "hud", item: giver.id,
    fuel: { itemId: giver.id, hours: 1, item: "Torch" } });
  at(0.25);
  assert.equal(fuel.fuelOf(giver).left, 900);
  hooks.deleteItem(giver, {}, "merge");
  receiver.system.quantity += giver.system.quantity;
  hooks.updateItem(receiver, { system: { quantity: 4 } }, {}, "merge");
  await tick();
  assert.equal(fuel.fuelOf(receiver).left, 900);
  await fuel.burn(at(0.5) - 1);
  assert.equal(receiver.system.quantity, 4);
  await fuel.burn(at(0.5));
  assert.equal(receiver.system.quantity, 3);
  assert.equal(fuel.fuelOf(receiver).left, 3600);
});

test("a torch arriving at an occupied slot banks elapsed time and stays out", async () => {
  const { doc, other } = sceneForPlacement("consume");
  game.settings.get = (_m, k) => k === "fuelConsumption" ? "consume" : {};
  const item = torch(doc, "a");
  await companion.apply(other, { id: "hud", preset: "candle" });
  await companion.apply(doc, { id: "hud", item: item.id,
    fuel: { itemId: item.id, hours: 1, item: "Torch" } });
  at(0.25);
  hooks.deleteItem(item, {}, "busy");
  const receiver = torch(other, "b");
  let carried = 0;
  receiver.getFlag = () => carried;
  receiver.setFlag = async (_m, _k, value) => { carried = value; };
  hooks.createItem(receiver, {}, "busy");
  await tick();
  assert.equal(fuel.fuelOf(receiver).left, 2700);
  assert.equal(record(other, "hud").preset, "candle");
  assert.equal(companion.list(doc).length, 0);
});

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
