// The Inventory tab's flame and fuel tag, and the fuel a GM sets on the item (README: Fuel).
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { addActor, addUser, as, dom, openWorld, setting, settle } from "../../../../tools/test-kit/world.mjs";

await openWorld("pf1-lighting");
const companion = await import("../../src/scripts/model/companion.mjs");
const fuel = await import("../../src/scripts/model/light-items.mjs");
const { registerHooks } = await import("../../src/scripts/ui/inventory-light.mjs");
const { clock } = await import("../../src/scripts/ui/duration.mjs");

const ID = "pf1-lighting";
const HOUR = 3600;
const document = globalThis.document ?? dom.window.document;
companion.registerOperations();
fuel.setRecordReader(companion.list);

beforeEach(() => {
  registerHooks();
  game.time.worldTime = 0;
  setting(`${ID}.fuelConsumption`, "consume");
  setting(`${ID}.lightItems`, {});
  setting(`${ID}.presetTable`, {});
});

const item = (name, more = {}) => ({ name, type: "loot", isPhysical: true, ...more, system: { quantity: 1, ...more.system } });
const burn = (state) => ({ flags: { [ID]: { burn: state } } });

/** An actor with one token on the scene, and its sheet drawn. */
function open(items, { token = true, owners = [] } = {}) {
  const actor = addActor({ items, owners });
  const doc = {
    documentName: "Token", uuid: `Scene.s.Token.${actor.id}`, actor, flags: {},
    canUserModify: (user) => owners.includes(user),
    async update(changes) {
      foundry.utils.mergeObject(doc, foundry.utils.expandObject(changes), { applyOperators: true });
      Hooks.callAll("updateToken", doc, foundry.utils.expandObject(changes));
    },
  };
  globalThis.fromUuid = async (uuid) => (uuid === doc.uuid ? doc : null);
  actor.getActiveTokens = () => (token ? [doc] : []);
  const root = document.createElement("div");
  root.innerHTML = `<section class="tab inventory"><ol>${[...actor.items].map((i) =>
    `<li class="item" data-item-id="${i.id}"><div class="item-name"><span class="quantity">1</span><h4>${i.name}</h4></div></li>`).join("")}</ol></section>`;
  document.body.append(root);
  const draw = () => Hooks.callAll("renderActorSheetPF", { actor }, root);
  draw();
  const row = (n) => root.querySelectorAll("li.item")[n];
  return {
    actor, doc, root, draw,
    items: [...actor.items],
    flame: (n) => row(n).querySelector(".pf1-lighting-inv-flame"),
    tag: (n) => row(n).querySelector(".pf1-lighting-inv-tag")?.textContent ?? null,
  };
}
const click = async (el) => { el.click(); await settle(); };

test("times read in their two largest units", () => {
  assert.deepEqual([2114, 12000, 6 * HOUR, 90000, 14, 0].map((s) => clock(s)), ["35m 14s", "3h 20m", "6h", "1d 1h", "14s", "0s"]);
  assert.deepEqual([12014, 6 * HOUR, 93784].map((s) => clock(s, Infinity)), ["3h 20m 14s", "6h", "1d 2h 3m 4s"]);
});

test("every light source has a flame; only a used or lit one, or a lantern, has a tag", () => {
  const s = open([item("Torch"), item("Torch", burn({ carried: HOUR - 2114 })), item("Lantern, hooded"),
    item("Lantern, hooded", burn({ left: 2 * HOUR })), item("Rope"), item("Everburning torch"), item("Torch", { system: { quantity: 0 } })]);
  assert.deepEqual([0, 1, 2, 3, 4, 5, 6].map((n) => !!s.flame(n)), [true, true, true, true, false, true, false]);
  assert.deepEqual([0, 1, 2, 3, 4, 5].map(s.tag), [null, "35m 14s", "Empty", "2h", null, null]);
});

test("ignoring fuel leaves the flames and drops the tags", () => {
  setting(`${ID}.fuelConsumption`, "ignore");
  const s = open([item("Lantern, hooded", burn({ left: 2 * HOUR }))]);
  assert.ok(s.flame(0));
  assert.equal(s.tag(0), null);
});

test("an unidentified light shows to the GM alone", async () => {
  const player = addUser("Player");
  const items = [item("Torch", { ...burn({ carried: 60 }), system: { identified: false } })];
  assert.ok(open(items).flame(0));
  await as(player, async () => {
    const s = open(items, { owners: [player] });
    assert.equal(s.flame(0), null);
    assert.equal(s.tag(0), null);
  });
});

test("the flame lights and douses, and follows game time without a redraw", async () => {
  const s = open([item("Torch", { system: { quantity: 2 } })]);
  await click(s.flame(0));
  assert.ok(s.flame(0).classList.contains("lit"));
  assert.equal(s.tag(0), "1h");
  Hooks.callAll("updateWorldTime", (game.time.worldTime = 1486));
  assert.equal(s.tag(0), "35m 14s");
  await click(s.flame(0));
  assert.ok(!s.flame(0).classList.contains("lit"));
  assert.equal(s.tag(0), "35m 14s");
  s.draw();
  assert.equal(s.root.querySelectorAll(".pf1-lighting-inv-flame").length, 1, "drawn once");
});

test("someone who only views the sheet sees the flame but cannot use it", async () => {
  const viewer = addUser("Viewer");
  await as(viewer, async () => {
    const s = open([item("Torch")]);
    assert.equal(s.flame(0).tagName, "SPAN");
    await click(s.flame(0));
    assert.equal(companion.list(s.doc).length, 0);
  });
});

test("a GM can set the fuel left, lit or not", async () => {
  const s = open([item("Torch"), item("Lantern, hooded")]);
  const [torch, lantern] = s.items;
  await fuel.setFuelLeft(torch, 600);
  await fuel.setFuelLeft(lantern, 99 * HOUR);
  assert.deepEqual([s.tag(0), s.tag(1)], ["10m", "6h"]);
  await click(s.flame(1));
  game.time.worldTime = 2 * HOUR;
  await fuel.setFuelLeft(lantern, HOUR);
  assert.equal(s.tag(1), "1h");

  await click(s.flame(0));
  game.time.worldTime += 120;
  assert.equal(fuel.fuelOf(torch).left, 480);
  await fuel.setFuelLeft(torch, 1800);
  assert.equal(fuel.fuelOf(torch).left, 1800);
  const [record] = companion.list(s.doc);
  const due = (extra) => fuel.owedBy(record, torch, s.actor, game.time.worldTime + extra).owed;
  assert.deepEqual([due(1799), due(1800)], [0, 1]);
});
