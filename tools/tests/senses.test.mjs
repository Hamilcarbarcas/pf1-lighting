// Blindsight apart from darkvision, and basic sight's range when a sense ends (src/scripts/vision/senses.mjs).
// Run from the module root:  node tools/tests/senses.test.mjs
import assert from "node:assert/strict";

/** PF1 12.2's `_syncSenses` (documents/token.mjs), reduced. */
class TokenDocumentPF {
  constructor(senses) {
    this.actor = { system: { traits: { senses } } };
    this.sight = { enabled: true, range: 0 };
    this.detectionModes = { basicSight: { enabled: true, range: 0 } };
  }
  _syncSenses() {
    if (!this.sight.enabled) return;
    const { dv, bs } = this.actor.system.traits.senses;
    const base = this.detectionModes.basicSight;
    const range = Math.max(dv?.total ?? 0, bs?.total ?? 0);
    this.sight.visionMode = range > 0 ? "darkvision" : "basic";
    base.range = Math.max(base.range, range);
    this.sight.range = base.range;
    this.detectionModes.blindSight = { enabled: bs?.total > 0, range: bs?.total };
  }
}
const pf1Sync = TokenDocumentPF.prototype._syncSenses;
globalThis.CONFIG = { Token: { documentClass: TokenDocumentPF } };
globalThis.game = { settings: { get: () => true } };
globalThis.pf1 = { utils: { convertDistance: (d) => [d, "ft"] } };

// The bug itself. When this fails, PF1's behavior was copied wrong here.
const stale = new TokenDocumentPF({ dv: { total: 60 } });
stale._syncSenses();
stale.actor.system.traits.senses.dv.total = undefined;
stale._syncSenses();
assert.equal(stale.sight.range, 60);

const { applyPatch } = await import("../../src/scripts/vision/senses.mjs");
applyPatch();

const buffed = new TokenDocumentPF({ dv: { total: 60 } });
buffed._syncSenses();
assert.equal(buffed.sight.range, 60);
buffed.actor.system.traits.senses.dv.total = undefined;
buffed._syncSenses();
assert.equal(buffed.sight.range, 0);

const blindsight = new TokenDocumentPF({ bs: { total: 30 } });
blindsight._syncSenses();
blindsight._syncSenses();
assert.deepEqual([blindsight.sight.visionMode, blindsight.sight.range], ["basic", 0]);
assert.deepEqual(blindsight.detectionModes.blindSight, { enabled: true, range: 30 });
assert.equal(blindsight.actor.system.traits.senses.bs.total, 30);

const both = new TokenDocumentPF({ bs: { total: 30 }, dv: { total: 60 } });
both._syncSenses();
assert.deepEqual([both.sight.visionMode, both.sight.range, both.detectionModes.blindSight.range], ["darkvision", 60, 30]);

const sightless = new TokenDocumentPF({ bs: { total: 30 } });
sightless.sight.enabled = false;
sightless.detectionModes = {};
sightless._syncSenses();
assert.deepEqual(sightless.detectionModes, {});

// Ways PF1 may fix the leftover range itself: ours must not get in the way.
const fixes = {
  "starts from the saved range": (doc) => { doc.detectionModes.basicSight.range = 0; },
  "makes a new mode": (doc) => { doc.detectionModes.basicSight = { enabled: true, range: 0 }; },
  "makes all modes anew": (doc) => { doc.detectionModes = { basicSight: { enabled: true, range: 0 } }; },
};
for (const [name, prepare] of Object.entries(fixes)) {
  class Fixed extends TokenDocumentPF {}
  Fixed.prototype._syncSenses = function () { prepare(this); pf1Sync.call(this); };
  Object.defineProperty(Fixed.prototype, Symbol.for("pf1LightingSensesPatched"), { value: false, configurable: true });
  CONFIG.Token.documentClass = Fixed;
  applyPatch();
  const doc = new Fixed({ dv: { total: 60 }, bs: { total: 30 } });
  const senses = doc.actor.system.traits.senses;
  const ranges = [60, 90, undefined, 60].map((total) => { senses.dv.total = total; doc._syncSenses(); return doc.sight.range; });
  assert.deepEqual(ranges, [60, 90, 0, 60], name);
  assert.deepEqual(doc.detectionModes.blindSight, { enabled: true, range: 30 }, name);
}

console.log("senses: ok");
