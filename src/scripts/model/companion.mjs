/**
 * Light effects: the companion source. DESIGN.md §12.2 D, §12.3, §12.4.
 *
 * A *light* or *darkness* that follows what it was cast on, and a lantern that follows its bearer.
 * The durable state is a record on the anchor's flags; every client builds a real
 * `PointLightSource` or `PointDarknessSource` from each record, positioned at the anchor. The
 * anchor's own `light` is never written.
 *
 * Each effect gets an unsaved `AmbientLightDocument` and an unattached placeable, so the model's
 * document seams (`registry.configOf`, `ramp.emissionOf`, `ramp.baseRadiusOf`) and PF1's
 * low-light mixin work untouched. `{parent: scene}` satisfies `document.isEmbedded`
 * (`common/abstract/document.mjs:279-283`). Outside `layer.objects`, it is not in the layer or the
 * quadtree (`placeable-object.mjs:488-492`).
 *
 * Two traps:
 *
 * 1. Every document gets an `_id`: an id-less placeable is a preview (`placeable-object.mjs:209`)
 *    and `registry.usable()` drops it. The id is stored on the record, so every client builds the
 *    same `sourceId`.
 * 2. `hidden` is off, not invisible (`placeables/light.mjs:149-152`); it stays false.
 *
 * `_getLightSourceData` is borrowed, not `initializeLightSource`, which assumes a layer and requests
 * a full perception update every call. This module decides when to disturb perception.
 */

import { EFFECT_MARK, MODULE_ID } from "../constants.mjs";
import { intervalMs, owe } from "../vision/motion.mjs";
import { applyPreset, table as presetTable } from "./presets.mjs";
import * as registry from "./registry.mjs";
import { bankFuel, canStart, chargeFuel, exhausted, startFuel } from "./light-items.mjs";
import * as socket from "../socket.mjs";
import { isWriter } from "../ui/scene-config.mjs";
import { eyeOf, heightsOn, isEyeSetting } from "../heights.mjs";
import { groundElevation } from "../render/darkness-shaders.mjs";

/** Flag key on the anchor. An array; order is stable and readable. */
export const EFFECTS_FLAG = "effects";

/** Anchors this module will attach an effect to. Bare points are refused (DESIGN.md §12.11). */
const ANCHOR_TYPES = new Set(["Token", "Tile", "Region"]);

/** Does this anchor's companion emit from its bearer's eye height? §12.4.1. */
const liftsToEyes = (doc) => doc?.documentName === "Token" && heightsOn();

/* -------------------------------------------- */
/*  Anchors                                     */
/* -------------------------------------------- */

/**
 * The document whose flags hold the records, from whatever a caller had to hand. One thing to one
 * document; {@link anchorsOf} expands an `Actor`.
 *
 * @param {object|string} subject
 * @returns {foundry.abstract.Document|null}
 */
export function anchorOf(subject) {
  if (!subject) return null;
  if (typeof subject === "string") {
    return canvas?.tokens?.get(subject)?.document ?? null;
  }
  // A placeable hands over its document; a document is already one.
  const doc = subject.document ?? subject;
  return ANCHOR_TYPES.has(doc?.documentName) ? doc : null;
}

/**
 * Every anchor a subject stands for: an `Actor` is each of its tokens on the canvas (§12.14).
 *
 * @param {object|string|Array} subject
 * @returns {foundry.abstract.Document[]}
 */
export function anchorsOf(subject) {
  const list = Array.isArray(subject) ? subject : [subject];
  const out = [];
  for (const entry of list) {
    if (entry?.documentName === "Actor") {
      for (const token of entry.getActiveTokens?.(false, true) ?? []) out.push(token);
      continue;
    }
    const doc = anchorOf(entry);
    if (doc) out.push(doc);
  }
  // An actor with several tokens, plus the same token named directly, must not be attached twice.
  return [...new Set(out)];
}

/**
 * Where an anchor's light sits, in scene pixels, and which way it faces. A token reads its
 * placeable's center, the animated position (`placeables/token.mjs:3774-3847`). A region uses its
 * first shape's origin, else the center of its bounds.
 */
function anchorPoint(doc) {
  const object = doc.object;
  const elevation = emitElevation(doc);

  if (doc.documentName === "Region") return regionPoint(doc, elevation);

  const centre = object?.center;
  if (centre) return { x: centre.x, y: centre.y, elevation, rotation: doc.rotation ?? 0 };

  // No placeable: the scene is not drawn, so the document position is right.
  const w = (doc.width ?? 0) * (canvas?.grid?.size ?? 0);
  const h = (doc.height ?? 0) * (canvas?.grid?.size ?? 0);
  return { x: (doc.x ?? 0) + w / 2, y: (doc.y ?? 0) + h / 2, elevation, rotation: doc.rotation ?? 0 };
}

/** A region's anchor: its first shape with an origin, else the center of its bounds. */
function regionPoint(doc, elevation) {
  const shape = doc.shapes?.find((s) => Number.isFinite(s.x) && Number.isFinite(s.y));
  if (shape) return { x: shape.x, y: shape.y, elevation, rotation: shape.rotation ?? 0 };
  const b = doc.bounds;
  return { x: b ? b.x + b.width / 2 : 0, y: b ? b.y + b.height / 2 : 0, elevation, rotation: 0 };
}

/** An anchor's own elevation. A region uses its range's bottom, or the viewed level's floor. */
function baseElevation(doc) {
  if (doc.documentName !== "Region") return doc.elevation ?? 0;
  const bottom = doc.elevation?.bottom;
  return Number.isFinite(bottom) ? bottom : groundElevation();
}

/**
 * The elevation an anchor's companion emits from (§12.4.1): a token's eye height when heights are on,
 * else the anchor's elevation, as core does (`TokenDocument#getLightOrigin`).
 */
function emitElevation(doc) {
  const base = baseElevation(doc);
  if (!liftsToEyes(doc)) return base;
  const eyes = eyeOf(doc);
  return Number.isFinite(eyes) ? eyes : base;
}

/* -------------------------------------------- */
/*  Records                                     */
/* -------------------------------------------- */

/** The records on an anchor, always an array. */
export function list(anchor) {
  const doc = anchorOf(anchor);
  const stored = doc?.flags?.[MODULE_ID]?.[EFFECTS_FLAG];
  return Array.isArray(stored) ? stored : [];
}

/**
 * Expand a caller's descriptor into a stored record. The preset is resolved once, here (§10.2).
 * `negative` comes from the preset; an explicit `light.negative` wins.
 */
function toRecord(effect = {}) {
  const preset = effect.preset ? presetTable()[effect.preset] : null;

  const light = {
    ...(preset?.light ?? {}),
    ...(preset ? { negative: preset.negative === true } : {}),
    ...(effect.light ?? {}),
  };
  const config = { ...(preset?.config ?? {}), ...(effect.config ?? {}) };

  const id =
    effect.id ??
    (effect.source ? `src:${effect.source}` : `eff:${foundry.utils.randomID()}`);

  const record = {
    id,
    // Stable across rebuilds and identical on every client, so `sourceId` does not churn.
    docId: effect.docId ?? foundry.utils.randomID(),
    label: effect.label ?? preset?.label ?? "Light",
    preset: effect.preset ?? null,
    light,
    config,
    source: effect.source ?? null,
    litAt: effect.litAt ?? game.time?.worldTime ?? 0,
  };

  if (effect.expires !== undefined) record.expires = effect.expires;
  if (effect.fuel) record.fuel = effect.fuel;
  // The light item this burns as, so the light can follow it to another bearer (§12.8.1).
  if (effect.item) record.item = effect.item;
  if (effect.covered === true) record.covered = true;
  // Lit from the anchor's own configuration (§12.9.4), so the HUD can mark it and a config edit can follow.
  if (effect.configured) record.configured = true;
  return record;
}

/** Write the record list back to an anchor, deleting the key when empty. Active GM only. */
async function write(doc, records) {
  if (records.length) {
    await doc.update({ [`flags.${MODULE_ID}.${EFFECTS_FLAG}`]: records });
  } else {
    await doc.update({ [`flags.${MODULE_ID}.${EFFECTS_FLAG}`]: _del });
  }
  return records.length;
}

/* -------------------------------------------- */
/*  The two GM-side primitives (§12.5)          */
/* -------------------------------------------- */

/**
 * May this user attach or remove a light effect here? The anchor's ownership (a token's is its
 * actor's, `common/documents/token.mjs:977-979`). Authoritative on the GM's side; the requester's
 * check only answers early.
 *
 * @param {foundry.abstract.Document} doc
 * @param {User} user
 * @returns {boolean}
 */
export function mayModify(doc, user = game.user) {
  if (!doc || !user) return false;
  if (user.isGM) return true;
  return doc.canUserModify?.(user, "update") === true;
}

/** The refusal, worded so it names the thing that has to happen instead. */
function refuse(doc) {
  return new Error(
    `${doc?.name ?? "that token"} is not yours to light — a GM has to make this change`
  );
}

/**
 * Add or replace one record: the relay's `apply` operation, on the active GM. The list is read here,
 * not sent, so concurrent requests cannot overwrite each other. `senderId` comes from Foundry, not
 * the payload.
 */
async function applyOnAnchor({ anchorUuid, record }, senderId) {
  const doc = await fromUuid(anchorUuid);
  if (!doc) throw new Error(`no anchor at ${anchorUuid}`);
  const sender = game.users.get(senderId);
  if (!sender || !mayModify(doc, sender)) throw refuse(doc);
  const old = list(doc).find((r) => r.id === record.id);
  const oldItem = old?.item ?? old?.fuel?.itemId;
  const sameItem = oldItem && oldItem === (record.item ?? record.fuel?.itemId);
  // Picking the same covered or moved item again must not restart its burn clock.
  if ((old?.covered || old?.placement) && sameItem && record.id === "hud" && old.preset === record.preset && !expired(old)) {
    return old.id;
  }
  // An ordinary apply cannot set a location or pass it to a replacement in the HUD slot.
  if (!sender.isGM) delete record.covered;
  delete record.placement;
  if (old && !expired(old) && (old.covered || old.placement)) {
    const sameSource = old.source && old.source === record.source;
    const refresh = old.docId === record.docId || sameSource || (old.configured && record.configured);
    if (oldItem ? sameItem : refresh) {
      if (old.covered) record.covered = true;
      if (old.placement) record.placement = old.placement;
    }
  }
  // The same burn written again keeps its fuel clock; anything else ends the old one and starts anew.
  const fresh = !(sameItem && old.litAt === record.litAt);
  if (fresh && !canStart(doc.actor, record, old)) {
    throw new Error(game.i18n.format("PF1LIGHTING.Fuel.Empty", { light: record.label ?? record.fuel.item, fuel: record.fuel.item }));
  }
  if (old && fresh) await bankFuel(doc.actor, old);
  const started = await startFuel(doc.actor, record, { fresh });
  const next = list(doc).filter((r) => r.id !== record.id);
  next.push(started);
  await write(doc, next);
  return record.id;
}

/** Remove records matching an id, a source uuid, or everything. The relay's `clear` operation. */
async function clearOnAnchor(
  { anchorUuid, id = null, docId = null, source = null, ids = null, all = false },
  senderId
) {
  const doc = await fromUuid(anchorUuid);
  if (!doc) throw new Error(`no anchor at ${anchorUuid}`);
  if (!mayModify(doc, game.users.get(senderId) ?? null)) throw refuse(doc);
  const current = list(doc);
  if (!current.length) return 0;

  // Upkeep names exact instances so a new effect in a reused slot survives.
  const doomed = ids ? new Set(ids) : null;

  const next = all
    ? []
    : current.filter(
        (r) => !((id && r.id === id && (!docId || docId === r.docId)) || (source && r.source === source) || doomed?.has(r.docId))
      );
  if (next.length === current.length) return 0;
  await write(doc, next);
  for (const record of current) {
    if (!next.includes(record)) await bankFuel(doc.actor, record);
  }
  return current.length - next.length;
}

const expired = (record) =>
  Number.isFinite(record.expires) && record.expires <= (game.time?.worldTime ?? 0);

/** Check the selected item independently of other stacks that supply the same fuel. */
export function hasSupply(doc, record) {
  const id = record.item ?? record.fuel?.itemId;
  if (id) {
    const item = doc.actor?.items?.get(id);
    if (!item || (item.system?.quantity ?? 1) <= 0) return false;
  }
  return !exhausted(record, doc.actor);
}

async function available(doc, record) {
  return !(await orphaned(record)) && !expired(record) && hasSupply(doc, record);
}

/** A zeroed or deleted item cannot spring back to life if the actor restocks. */
export async function lostItem(actor, id) {
  for (const doc of anchorsOf(actor)) {
    const missing = r => (r.item ?? r.fuel?.itemId) === id;
    if (!list(doc).some(missing)) continue;
    await socket.localWrite(doc, async () => {
      const current = list(doc);
      const next = current.filter(r => !missing(r));
      if (next.length !== current.length) await write(doc, next);
    });
  }
}

/** Wait for earlier cover and fuel changes before handing a light to its next bearer. */
export function takeItem(doc, expected) {
  return socket.localWrite(doc, async () => {
    const current = list(doc);
    const record = current.find((r) => r.id === expected.id && r.docId === expected.docId);
    if (!record) return null;
    await write(doc, current.filter((r) => r !== record));
    return expired(record) ? null : record;
  });
}

export function receiveItem(doc, record) {
  return socket.localWrite(doc, async () => {
    const current = list(doc);
    if (current.some((r) => r.id === record.id) || !await available(doc, record)) return false;
    await write(doc, [...current, record]);
    return true;
  });
}

// Resolve the exact incarnation in the writer's per-anchor queue. Never replace
// siblings or restore a removed/re-lit effect from the window's old snapshot.
async function editRecord({ anchorUuid, id, docId }, change) {
  const doc = anchorOf(await fromUuid(anchorUuid));
  if (!doc || !id || !docId) return false;
  const current = list(doc);
  const record = current.find((r) => r.id === id && r.docId === docId);
  if (!record) return false;
  const result = await change(doc, record);
  if (result === undefined) return false;
  if (record === result) return true;
  await write(doc, result ? current.map((r) => r === record ? result : r) : current.filter((r) => r !== record));
  return true;
}

/** The owner stores the record, while a temporary carrier supplies its position. */
export function carrier(doc, record) {
  const id = record.placement?.tokenId;
  return id ? doc.parent?.tokens?.get(id) : doc;
}

function authorized(doc, user) {
  return mayModify(doc, user) && (user.isGM || (doc.documentName === "Token" && !doc.hidden &&
    doc.actor?.testUserPermission?.(user, "OWNER") === true));
}

export function canMove(doc, record, user = game.user) {
  if (!record || expired(record) || !authorized(doc, user) || !hasSupply(doc, record)) return false;
  if (user.isGM) return true; // Can also recover a light whose temporary carrier was deleted.
  if (record.covered || !authorized(carrier(doc, record), user)) return false;
  const item = doc.actor?.items?.get(record.item ?? record.fuel?.itemId);
  if (item?.visible === false || item?.testUserPermission?.(user, "OBSERVER") === false) return false;
  if (record.source) {
    try {
      const owner = fromUuidSync(record.source);
      if (!owner || owner.visible === false || owner.testUserPermission?.(user, "OBSERVER") !== true) return false;
    } catch { return false; }
  }
  return true;
}

export function canAttach(doc, target, user = game.user) {
  return !!target && target !== doc && !target.hidden && target.documentName === "Token" &&
    target.parent === doc.parent && authorized(target, user);
}

/** Keep level, elevation and facing on the writer. Only map coordinates come from the click. */
export function placementAt(doc, record, point) {
  if (!Number.isFinite(point?.x) || !Number.isFinite(point?.y)) return null;
  const x = Math.round(point.x), y = Math.round(point.y);
  const bounds = doc.parent?.dimensions?.sceneRect;
  if (!bounds?.contains(point.x, point.y) || !bounds.contains(x, y)) return null;
  const start = emissionPoint(doc, record);
  const levels = record.placement?.levels ?? anchorLevels(carrier(doc, record) ?? doc);
  return { x, y, elevation: start.elevation, rotation: start.rotation, levels };
}

function moveOnAnchor(data, senderId) {
  const user = game.users.get(senderId) ?? null;
  return editRecord(data, async (doc, record) => {
    if (!await available(doc, record) || !canMove(doc, record, user)) return;
    const next = { ...record };
    const target = data.destination;
    if (target === null) delete next.placement;
    else if (target && Object.hasOwn(target, "tokenId")) {
      const token = typeof target.tokenId === "string" && doc.parent.tokens.get(target.tokenId);
      if (!canAttach(doc, token, user)) return;
      next.placement = { tokenId: token.id };
    } else {
      const location = placementAt(doc, record, target);
      if (!location) return;
      next.placement = location;
    }
    return next;
  });
}

export function move(anchorUuid, id, docId, destination) {
  return socket.request("move", { anchorUuid, id, docId, destination });
}

export function emissionPoint(doc, record) {
  return record.placement?.levels ? record.placement : anchorPoint(carrier(doc, record) ?? doc);
}

function coverOnAnchor(data, senderId) {
  if (!game.users.get(senderId)?.isGM || typeof data.covered !== "boolean") return false;
  return editRecord(data, async (doc, record) => {
    if (!await available(doc, record)) return;
    if (!!record.covered === data.covered) return record;
    const next = { ...record };
    if (data.covered) next.covered = true;
    else delete next.covered;
    return next;
  });
}

export function setCovered(anchorUuid, id, docId, covered) {
  return socket.request("cover", { anchorUuid, id, docId, covered });
}

async function billOnAnchor(data, senderId) {
  if (!game.users.get(senderId)?.isGM || !Number.isFinite(data.worldTime)) return false;
  let bill;
  await editRecord(data, async (doc, record) => {
    bill = await chargeFuel(doc.actor, record, data.worldTime);
    if (!bill) return;
    if (bill.dry) return null;
    return { ...record, fuel: { ...record.fuel, consumed: bill.consumed } };
  });
  return bill ?? false;
}

export function registerOperations() {
  socket.register("cover", coverOnAnchor);
  socket.register("move", moveOnAnchor);
  socket.register("bill", billOnAnchor);
  socket.register("apply", applyOnAnchor);
  socket.register("clear", clearOnAnchor);
}

/* -------------------------------------------- */
/*  Public                                      */
/* -------------------------------------------- */

/**
 * Attach an effect to one or more anchors. The logical id is shared, but each anchor needs
 * a separate source document in Foundry's collection. No `sync()`: the write's `updateToken` rebuilds the sources.
 *
 * @param {object|string|Array} subject - Token, TokenDocument, id, Actor, Tile, Region
 * @param {object} effect - See {@link toRecord}
 * @returns {Promise<string|null>} The record's id
 */
export async function apply(subject, effect = {}) {
  const anchors = anchorsOf(subject);
  if (!anchors.length) {
    ui.notifications?.warn(`${MODULE_ID}: nothing to attach a light to`);
    return null;
  }

  const record = toRecord(effect);
  let applied = 0;
  for (const doc of anchors) {
    // Advisory; the GM's check decides.
    if (!mayModify(doc)) {
      ui.notifications?.warn(refuse(doc).message);
      continue;
    }
    try {
      const instance = { ...record, docId: applied ? foundry.utils.randomID() : record.docId };
      await socket.request("apply", { anchorUuid: doc.uuid, record: instance });
      applied++;
    } catch (error) {
      ui.notifications?.warn(error.message);
      console.error(`${MODULE_ID} | could not apply a light effect to ${doc.uuid}`, error);
    }
  }
  return applied ? record.id : null;
}

/**
 * Remove an effect.
 *
 * @param {object|string|Array} subject
 * @param {string|{id?: string, source?: string}} ref - An id, or the uuid that owns it
 * @returns {Promise<number>} How many records were removed
 */
export async function clear(subject, ref) {
  const id = typeof ref === "string" ? ref : (ref?.id ?? null);
  const source = typeof ref === "string" ? null : (ref?.source ?? null);

  return removeWhere(subject, { id, source });
}

/** Remove every effect from an anchor. */
export async function clearAll(subject) {
  return removeWhere(subject, { all: true });
}

/** The shared body of {@link clear} and {@link clearAll}, ownership and reporting included. */
async function removeWhere(subject, criteria) {
  let removed = 0;
  for (const doc of anchorsOf(subject)) {
    if (!mayModify(doc)) {
      ui.notifications?.warn(refuse(doc).message);
      continue;
    }
    try {
      removed += (await socket.request("clear", { anchorUuid: doc.uuid, ...criteria })) ?? 0;
    } catch (error) {
      ui.notifications?.warn(error.message);
      console.error(`${MODULE_ID} | could not clear a light effect on ${doc.uuid}`, error);
    }
  }
  return removed;
}

/* -------------------------------------------- */
/*  Live sources                                */
/* -------------------------------------------- */

/**
 * The parts of a record its companion's document is built from. {@link Companion#refresh} brings only
 * the position up to date, so a change to either of these needs a new companion.
 */
const builtFrom = (record) => JSON.stringify([record.light, record.config, record.placement]);

/** One built effect: an unsaved document, an unattached placeable, and a live source, as a unit. */
class Companion {
  /**
   * @param {foundry.abstract.Document} anchorDoc
   * @param {object} record
   * @param {object|null} [source] - The live source of the companion this one replaces, to carry on
   *   with. It must have the same id and class.
   */
  constructor(anchorDoc, record, source = null) {
    this.anchorUuid = record.placement?.levels ? null : carrier(anchorDoc, record).uuid;
    this.record = record;
    this.builtFrom = builtFrom(record);
    this.negative = record.light?.negative === true;

    const point = emissionPoint(anchorDoc, record);
    this.doc = new CONFIG.AmbientLight.documentClass(
      {
        // Trap 1. Without an id the placeable is a preview and `registry.usable()` drops it.
        _id: record.docId,
        x: Math.round(point.x),
        y: Math.round(point.y),
        elevation: point.elevation,
        rotation: point.rotation,
        // The anchor's level, not `inferLevelFromElevation`'s pick. Empty means every level.
        levels: record.placement?.levels ?? anchorLevels(carrier(anchorDoc, record)),
        walls: true,
        // Never a vision source: it would go into `light.mask` unclipped (`visibility.mjs:542-546`).
        vision: false,
        // Trap 2. `hidden` means off, not invisible.
        hidden: false,
        config: record.light ?? {},
        flags: {
          [MODULE_ID]: {
            // What `registry.configOf` and `ramp.emissionOf` read.
            config: record.config ?? {},
            // Provenance, for readouts and the management window.
            effect: record.id,
          },
        },
      },
      { parent: anchorDoc.parent ?? canvas.scene }
    );

    this.object = new CONFIG.AmbientLight.objectClass(this.doc);
    // Foundry 14 tests the active Lighting sidebar's filters when building
    // a source. A companion has no scene entry, so that test would disable
    // it only on a client editing lights. Keep all other activation checks.
    Object.defineProperty(this.object, "isFilteredOut", { value: false });

    const cls = this.negative
      ? CONFIG.Canvas.darknessSourceClass
      : CONFIG.Canvas.lightSourceClass;
    if (source) source.object = this.object;
    this.source = source ?? new cls({ sourceId: this.object.sourceId, object: this.object });
    this.source[EFFECT_MARK] = true;
    // §12.6.2: re-initializing through `source.object` (PF1's low-light refresh) reaches this source.
    this.object.lightSource = this.source;
    this.object.initializeLightSource = ({ deleted = false } = {}) => {
      if (deleted) return;
      this.source.initialize(this.object._getLightSourceData());
      this.source.add();
      perceptionUpdate(this.negative);
    };
    // `force`: the constructor already set the position.
    this.refresh(anchorDoc, { force: true });
  }

  /**
   * Bring the source into line with its anchor. Returns false when nothing moved: `refreshToken`
   * fires for many non-movement events, and `initialize()` is a full sweep (§9.6). Every key is
   * assigned every time, since `initialize` merges into previous values.
   *
   * @param {foundry.abstract.Document} anchorDoc
   * @param {object} [options]
   * @param {boolean} [options.force] - Re-initialise even if the position is unchanged, for a
   *   rebuild where the source is new or the record's values have moved
   * @returns {boolean} Whether the source was re-initialised
   */
  refresh(anchorDoc, { force = false } = {}) {
    const point = emissionPoint(anchorDoc, this.record);
    const next = {
      x: Math.round(point.x),
      y: Math.round(point.y),
      elevation: point.elevation,
      rotation: point.rotation,
    };

    if (!force &&
        this.doc.x === next.x && this.doc.y === next.y &&
        this.doc.elevation === next.elevation && this.doc.rotation === next.rotation) {
      return false;
    }

    this.doc.updateSource(next);
    this.source.initialize(this.object._getLightSourceData());
    this.source.add();
    // A darkness's edges moved: its level's regions re-clip, as core does.
    if (this.negative && this.source.level) dirtyLevels.add(this.source.level);
    return true;
  }

  destroy() {
    try {
      this.source.remove();
      this.source.destroy?.();
    } catch {
      /* PIXI teardown, nothing to salvage */
    }
  }
}

/** Key → Companion, for the current scene only. */
const live = new Map();

/** Levels whose region shapes need re-clipping against moved darkness edges. */
const dirtyLevels = new Set();

/** The levels an anchor sits on: a token's one, a tile's or region's set (empty = every level). */
function anchorLevels(doc) {
  if (doc.documentName === "Token") return doc.level ? [doc.level] : [];
  return [...(doc.levels ?? [])];
}

/** Is the anchor on a level the canvas shows? Otherwise it emits nothing, as core's lights. */
function onVisibleLevel(doc, ids = anchorLevels(doc)) {
  const levels = doc.parent?.levels;
  if (!levels?.size) return true;
  if (!ids.length) return true;
  return ids.some((id) => levels.get(id)?.isVisible);
}

/** A badge follows the actual bearer, including lights owned by a different document. */
export function lightsOn(doc) {
  return byCarrier.get(doc.uuid) ?? [];
}

const byCarrier = new Map();

function reindex() {
  byCarrier.clear();
  for (const companion of live.values()) {
    const id = companion.anchorUuid;
    if (!id) continue;
    if (!byCarrier.has(id)) byCarrier.set(id, []);
    byCarrier.get(id).push(companion.record);
  }
}

const keyOf = (anchorDoc, record) => `${anchorDoc.uuid}::${record.id}`;

/**
 * Every anchor on a scene that carries at least one record. Defaults to the drawn scene.
 *
 * @param {Scene} [scene=canvas.scene]
 * @returns {foundry.abstract.Document[]}
 */
export function anchorsOnScene(scene = canvas?.scene) {
  if (!scene) return [];
  const out = [];
  for (const collection of [scene.tokens, scene.tiles, scene.regions]) {
    for (const doc of collection ?? []) {
      if (list(doc).length) out.push(doc);
    }
  }
  return out;
}

/**
 * A hidden token or tile emits nothing, matching core's own token light and a hidden ambient light
 * (§12.9.3). `hidden` only: the invisible condition is a detection matter and keeps emitting.
 */
function dormant(doc, record) {
  const target = carrier(doc, record);
  return !target || (doc.documentName !== "Region" && doc.hidden) ||
    (target.documentName !== "Region" && target.hidden) || !onVisibleLevel(target, record.placement?.levels);
}

// A player without access to the inventory must still see a public light.
function emitting(doc, record) {
  if (record.covered || expired(record) || dormant(doc, record)) return false;
  return (!game.user.isGM && !doc.actor?.testUserPermission?.(game.user, "OWNER")) || hasSupply(doc, record);
}

/** Whole-source status. Local opposition may differ elsewhere in the footprint. */
export function stateOf(doc, record, orphan = false) {
  if (expired(record)) return "Expired";
  if (orphan || !hasSupply(doc, record)) return "Extinguished";
  if (record.covered) return "Covered";
  if (dormant(doc, record)) return "Suppressed";
  const source = live.get(keyOf(doc, record))?.source;
  if (!source) return "Inactive";
  if (!source.active || source.suppressed ||
      (!record.light?.negative && registry.emitters().some(e => e.source === source && e.suppressedAtOrigin))) {
    return "Suppressed";
  }
  return "Active";
}

/**
 * Reconcile the live sources against the records on the current scene. Wholesale: a flag read per
 * placeable, built effects skipped.
 *
 * @returns {{built: number, refreshed: number, removed: number}}
 */
export function sync() {
  const report = { built: 0, refreshed: 0, removed: 0 };
  if (!canvas?.ready) return report;

  const seen = new Set();
  let membershipChanged = false;
  let touchedDarkness = false;

  for (const doc of anchorsOnScene()) {
    // Unseen records fall through to the removal pass below.
    for (const record of list(doc)) {
      if (!emitting(doc, record)) continue;
      const key = keyOf(doc, record);
      seen.add(key);
      const existing = live.get(key);
      const sameIds = !!existing && existing.record.docId === record.docId;

      // Reapplying an effect can change the light itself under the same ids. That rebuilds: merging
      // into the old document would keep fields the new record dropped.
      if (sameIds && existing.builtFrom === builtFrom(record)) {
        existing.record = record;
        existing.refresh(doc, { force: true });
        report.refreshed++;
        continue;
      }

      // The source carries on, as an ambient light's does when its settings change: core's light cache
      // goes by `updateId`, which a new source would start again under the same id. Only `negative`
      // needs another class.
      let source = null;
      if (existing) {
        if (sameIds && existing.negative === (record.light?.negative === true)) source = existing.source;
        else existing.destroy();
        live.delete(key);
        membershipChanged = true;
        touchedDarkness ||= existing.negative;
      }

      try {
        const companion = new Companion(doc, record, source);
        live.set(key, companion);
        report.built++;
        membershipChanged = true;
        touchedDarkness ||= companion.negative;
      } catch (error) {
        // Nothing owns a source that was to carry on.
        if (source) existing.destroy();
        console.error(`${MODULE_ID} | could not build a light effect on ${doc.uuid}`, error);
      }
    }
  }

  for (const [key, companion] of live) {
    if (seen.has(key)) continue;
    companion.destroy();
    live.delete(key);
    report.removed++;
    membershipChanged = true;
    touchedDarkness ||= companion.negative;
  }

  if (membershipChanged) {
    reindex();
    registry.invalidate();
    perceptionUpdate(touchedDarkness);
  }
  return report;
}

/**
 * Ask the canvas to catch up. `initializeLighting` only when a darkness takes part: it re-sweeps
 * every light on the scene. A darkness writes edges as it initializes
 * (`PointEffectSource#_createEdges`), so the other lights must re-sweep, as core does. Movement is
 * throttled to the token's step interval (§9.14).
 *
 * @param {boolean} edges - Does a darkness source take part? Only darkness creates edges.
 */
function perceptionUpdate(edges) {
  canvas?.perception?.update({
    initializeLighting: edges,
    // The umbra is swept against those edges.
    initializeVision: edges,
    refreshLighting: true,
    refreshVision: true,
  });
  for (const level of dirtyLevels) level.updateRegionShapeConstraints?.(["light", "darkness", "sight"]);
  dirtyLevels.clear();
}

/* -------------------------------------------- */

/**
 * Does core re-initialize sources during a token's movement animation? `core.visionAnimation`
 * (`placeables/token.mjs:2236`); with it off, effects settle on arrival like every other light
 * (§9.8). Cached locally: `game.settings.get` is O(n) (§9.8.1).
 */
let visionAnimation = null;

function followsAnimation() {
  if (visionAnimation === null) {
    try {
      visionAnimation = game.settings.get("core", "visionAnimation") === true;
    } catch {
      return true;
    }
  }
  return visionAnimation;
}

/**
 * Move the companions belonging to one anchor, without touching membership. No reconciliation and no
 * registry invalidation: position is read live.
 */
export function moved(anchorDoc, { quiet = false } = {}) {
  if (!anchorDoc || !canvas?.ready) return 0;
  let count = 0;
  let edges = false;
  for (const companion of live.values()) {
    if (companion.anchorUuid !== anchorDoc.uuid) continue;
    // Most `refreshToken` events are not movement.
    if (!companion.refresh(anchorDoc)) continue;
    // A moving darkness moves edges (§12.6): far costlier than a torch.
    edges ||= companion.negative;
    count++;
  }
  // Only when something moved. Quiet when a held step publishes it, except a darkness's edges.
  if (count && (!quiet || edges)) perceptionUpdate(edges);
  return count;
}

/** Drop everything. Scene teardown, and the first half of a rebuild. */
export function teardown() {
  for (const companion of live.values()) companion.destroy();
  live.clear();
  byCarrier.clear();
}

/* -------------------------------------------- */
/*  Upkeep: the reaper and the expiry sweep     */
/* -------------------------------------------- */

/** Every anchor in the world that carries a record: all scenes, flag reads only, no canvas. */
function anchorsInWorld() {
  const out = [];
  for (const scene of game.scenes ?? []) out.push(...anchorsOnScene(scene));
  return out;
}

/**
 * Is this record's owner gone, or no longer in force? A record with no `source` is never reaped. A
 * deactivated buff counts as gone (a crash between toggle and clear). Shared with the management
 * window.
 */
export async function orphaned(record) {
  if (!record?.source) return false;
  let owner = null;
  try {
    owner = await fromUuid(record.source);
  } catch {
    return true;
  }
  if (!owner) return true;
  if (owner.documentName === "Item" && owner.type === "buff" && owner.system?.active === false) {
    return true;
  }
  return false;
}

/**
 * Drop records whose owner has gone. One writer (`isWriter`), since the hooks fire on every client.
 *
 * @returns {Promise<{checked: number, removed: number, anchors: number}>}
 */
export async function reap() {
  const report = { checked: 0, removed: 0, anchors: 0 };
  if (!isWriter()) return report;

  for (const doc of anchorsInWorld()) {
    const dead = [];
    for (const record of list(doc)) {
      report.checked++;
      if (await orphaned(record)) dead.push(record.docId);
    }
    if (!dead.length) continue;
    report.anchors++;
    report.removed += (await socket.request("clear", { anchorUuid: doc.uuid, ids: dead })) ?? 0;
  }

  if (report.removed) console.error(`${MODULE_ID} | reaped orphaned light effects`, report);
  return report;
}

/**
 * End effects whose time is up. Active GM only. `worldTime` from the hook: the global can still hold
 * the previous value at a turn boundary. No `expires` means the owner decides.
 *
 * @param {number} [worldTime=game.time.worldTime]
 * @returns {Promise<{expired: number}>}
 */
export async function sweep(worldTime = game.time?.worldTime ?? 0) {
  const report = { expired: 0 };
  if (!isWriter()) return report;

  for (const doc of anchorsInWorld()) {
    const done = list(doc)
      .filter((r) => Number.isFinite(r.expires) && r.expires <= worldTime)
      .map((r) => r.docId);
    if (!done.length) continue;
    report.expired += (await socket.request("clear", { anchorUuid: doc.uuid, ids: done })) ?? 0;
  }
  return report;
}

/* -------------------------------------------- */
/*  Placing a real light                        */
/* -------------------------------------------- */

/**
 * Create an ordinary `AmbientLight` at a point, configured from a preset: owned by the scene, not
 * an effect (§12.11).
 *
 * @param {{x: number, y: number}} point - Scene pixels
 * @param {object} [options]
 * @param {string} [options.preset]
 * @param {object} [options.config] - Extra `AmbientLightDocument` fields, e.g. `{rotation, walls}`
 * @param {Scene} [options.scene=canvas.scene]
 * @returns {Promise<AmbientLightDocument|null>}
 */
export async function place(point, { preset, config = {}, scene = canvas?.scene } = {}) {
  if (!scene) return null;
  // GM only.
  if (!game.user.isGM) {
    ui.notifications?.warn(`${MODULE_ID}: only a GM can place a light`);
    return null;
  }
  if (!Number.isFinite(point?.x) || !Number.isFinite(point?.y)) {
    ui.notifications?.warn(`${MODULE_ID}: a light needs a point to be placed at`);
    return null;
  }

  // `applyPreset` returns the creation payload as dotted paths.
  const data = foundry.utils.expandObject({
    ...(preset ? applyPreset(preset, { prefix: "config" }) : {}),
    x: Math.round(point.x),
    y: Math.round(point.y),
  });
  foundry.utils.mergeObject(data, config);

  const [created] = await scene.createEmbeddedDocuments("AmbientLight", [data]);
  return created ?? null;
}

/* -------------------------------------------- */
/*  Hooks                                       */
/* -------------------------------------------- */

/** Anchors whose companions need moving, flushed once per frame. */
const dirty = new Set();
let frame = null;
let lastFlush = -Infinity;

function markMoved(doc) {
  // Almost no token carries an effect.
  if (!doc || !byCarrier.has(doc.uuid)) return;
  // §9.14: while steps are held, a carried light goes out with them.
  if (owe(doc, () => moved(doc, { quiet: true }))) return;
  dirty.add(doc);
  if (frame !== null) return;
  const flush = () => {
    // §9.14: companions step on the same interval as a moving token's own sources.
    if ((performance.now() - lastFlush) < intervalMs()) {
      frame = requestAnimationFrame(flush);
      return;
    }
    frame = null;
    lastFlush = performance.now();
    const docs = [...dirty];
    dirty.clear();
    for (const d of docs) {
      if (!owe(d, () => moved(d, { quiet: true }))) moved(d);
    }
  };
  frame = requestAnimationFrame(flush);
}

/** Did an update touch the records? */
const touchesEffects = (changed) =>
  foundry.utils.hasProperty(changed, `flags.${MODULE_ID}.${EFFECTS_FLAG}`);

/** Did an update change whether the anchor emits at all: hidden, or moved to another level? */
const touchesPresence = (type, changed) =>
  (type !== "Region" && "hidden" in changed) || "level" in changed || "levels" in changed;

export function registerHooks() {
  Hooks.on("canvasReady", () => {
    teardown();
    sync();
  });
  Hooks.on("canvasTearDown", teardown);

  for (const type of ["Token", "Tile", "Region"]) {
    Hooks.on(`update${type}`, (doc, changed) => {
      if (touchesEffects(changed) || touchesPresence(type, changed)) sync();
      // Position, size, texture scale and token height (eye height, §12.4.1; a
      // pf1-cover-and-sight flag). A region moves through its shapes.
      else if ("x" in changed || "y" in changed || "rotation" in changed ||
               "shapes" in changed || "elevation" in changed ||
               "width" in changed || "height" in changed || "texture" in changed ||
               foundry.utils.hasProperty(changed, "flags.pf1-cover-and-sight.tokenHeight")) {
        markMoved(doc);
      }
    });
    Hooks.on(`delete${type}`, () => sync());
    Hooks.on(`create${type}`, (doc) => {
      if (list(doc).length) sync();
    });
  }

  // The animated position (§12.4), coalesced to one flush per frame (§9.8).
  Hooks.on("refreshToken", (token) => {
    if (!byCarrier.size) return;
    // A drag preview keeps its id (`placeables/placeable-object.mjs:658`); the effect settles on drop.
    if (token.isPreview) return;
    if (!followsAnimation()) return;
    markMoved(token.document);
  });

  // Cached: read on a per-frame path.
  Hooks.on("updateSetting", (setting) => {
    if (setting?.key === "core.visionAnimation") visionAnimation = null;
    // The default token height settings move every token's eye height at once (§12.4.1).
    else if (isEyeSetting(setting?.key)) {
      for (const uuid of byCarrier.keys()) markMoved(fromUuidSync(uuid));
    }
  });

  // Upkeep (§12.5.2), `isWriter`-gated inside.
  Hooks.once("ready", () => reap());
  Hooks.on("canvasReady", () => reap());

  // The hook's own `worldTime`; see `sweep`.
  Hooks.on("updateWorldTime", (worldTime) => sweep(worldTime));
}

/* -------------------------------------------- */

/**
 * Debug readout.
 *
 *   game.pf1Lighting.effects.status()
 */
export function status() {
  const rows = [];
  for (const [key, companion] of live) {
    rows.push({
      key,
      label: companion.record.label,
      preset: companion.record.preset,
      kind: companion.negative ? "darkness" : "light",
      sourceId: companion.source.sourceId,
      active: companion.source.active,
      // Must be false on every row (trap 1).
      isPreview: companion.object.isPreview,
      x: companion.doc.x,
      y: companion.doc.y,
      elevation: companion.doc.elevation,
      source: companion.record.source,
    });
  }
  const report = {
    live: rows.length,
    anchors: canvas?.ready ? anchorsOnScene().length : 0,
    effects: rows,
  };
  console.error(`${MODULE_ID} | light effects`, report);
  return report;
}
