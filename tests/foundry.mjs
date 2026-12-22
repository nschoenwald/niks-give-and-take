/**
 * A very small stand-in for Foundry and dnd5e: actors, items, compendiums, users and the batch operation, just enough to
 * run whole transfers in Node. It imitates only what these tests need and doesn't replace a test in a real world.
 *
 * The parts that matter follow the real sources (Foundry 14.371, dnd5e 6.1.2): `modifyBatch` leaves out changes that a
 * hook vetoes and updates without a difference, and `createWithContents` gives every item a new id.
 */

import { readFileSync } from "node:fs";

const plain = value => (value !== null) && (typeof value === "object") && (Object.getPrototypeOf(value) === Object.prototype);
const DELETE = new (class ForcedDeletion {})();

function deepClone(value) {
  if ( Array.isArray(value) ) return value.map(deepClone);
  return plain(value) ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, deepClone(v)])) : value;
}

function getProperty(object, path) {
  return path.split(".").reduce((o, k) => o?.[k], object);
}

function setProperty(object, path, value) {
  const keys = path.split(".");
  const last = keys.pop();
  for ( const key of keys ) object = object[key] ??= {};
  const changed = value === DELETE ? (last in object) : (JSON.stringify(object[last]) !== JSON.stringify(value));
  if ( value === DELETE ) delete object[last];
  else object[last] = value;
  return changed;
}

let counter = 0;
const randomID = () => `id${String(++counter).padStart(14, "0")}`;

class Collection extends Map {
  [Symbol.iterator]() { return this.values(); }
  filter(fn) { return Array.from(this.values()).filter(fn); }
  find(fn) { return Array.from(this.values()).find(fn); }
  map(fn) { return Array.from(this.values()).map(fn); }
  some(fn) { return Array.from(this.values()).some(fn); }
}

/* -------------------------------------------- */
/*  Documents                                   */
/* -------------------------------------------- */

class Doc {
  constructor(data, { parent=null, pack=null }={}) {
    this._source = deepClone(data);
    this._source._id ??= randomID();
    this.parent = parent;
    this.pack = pack;
  }

  get id() { return this._source._id; }
  get name() { return this._source.name; }
  get img() { return this._source.img ?? null; }
  get type() { return this._source.type; }
  get flags() { return this._source.flags ?? {}; }
  get _stats() { return this._source._stats ?? {}; }
  get uuid() {
    if ( this.parent ) return `${this.parent.uuid}.${this.constructor.documentName}.${this.id}`;
    return `${this.pack ? `Compendium.${this.pack}.` : ""}${this.constructor.documentName}.${this.id}`;
  }

  getFlag(scope, key) { return this.flags[scope]?.[key]; }
  toObject() { return deepClone(this._source); }
  static get implementation() { return this; }

  testUserPermission(user, level) {
    if ( user.isGM ) return true;
    const levels = { NONE: 0, LIMITED: 1, OBSERVER: 2, OWNER: 3 };
    const ownership = this.parent ? this.parent._source.ownership : this._source.ownership;
    return (ownership?.[user.id] ?? ownership?.default ?? 0) >= levels[level];
  }
}

class Item extends Doc {
  static documentName = "Item";
  get actor() { return this.parent; }
  get siblings() { return this.parent?.items ?? (this.pack ? game.packs.get(this.pack).contents : game.items); }
  get system() {
    const item = this;
    const system = Object.create(this._source.system);
    Object.defineProperty(system, "contents", {
      get: () => item.siblings.filter(i => i._source.system.container === item.id)
    });
    Object.defineProperty(system, "allContainedItems", {
      get: () => system.contents.flatMap(i => [i, ...(i.type === "container" ? i.system.allContainedItems : [])])
    });
    return system;
  }
}

class Actor extends Doc {
  static documentName = "Actor";
  constructor(data, options={}) {
    super(data, options);
    this._source.system ??= {};
    if ( this.type !== "group" ) this._source.system.members = undefined;
    this._source.system.currency = { pp: 0, gp: 0, ep: 0, sp: 0, cp: 0, ...this._source.system.currency };
    this.items = new Collection();
    this.isToken = !!options.token;
    this.token = options.token ?? null;
    for ( const item of data.items ?? [] ) this.addItem(item);
    delete this._source.items;
  }

  get system() { return this._source.system; }
  get hasPlayerOwner() { return game.users.some(u => !u.isGM && this.testUserPermission(u, "OWNER")); }
  addItem(data) {
    const item = new Item(data, { parent: this });
    this.items.set(item.id, item);
    return item;
  }
}

class ChatMessage extends Doc {
  static documentName = "ChatMessage";
  get timestamp() { return this._source.timestamp ?? Date.now(); }
  static async create(data) {
    const message = new ChatMessage(data);
    game.messages.set(message.id, message);
    return message;
  }

  static async updateDocuments(updates) {
    return (await modifyBatch([{ action: "update", documentName: "ChatMessage", updates }]))[0];
  }
}

class Folder extends Doc {
  static documentName = "Folder";
  static async create(data, { pack }) {
    const folder = new Folder(data, { pack });
    game.packs.get(pack).folders.set(folder.id, folder);
    return folder;
  }
}

class CompendiumCollection {
  constructor({ name, label, ownership={} }) {
    Object.assign(this, { collection: `world.${name}`, title: label, locked: false, ownership });
    this.contents = new Collection();
    this.folders = new Collection();
  }

  get index() { return this.contents; }
  testUserPermission(user, level) { return user.isGM || (this.ownership[user.id] === level); }
  async getDocuments({ _id__in: ids }) { return ids.map(id => this.contents.get(id)); }
  static async createCompendium(data) {
    if ( !game.user.isGM ) throw new Error("Only a GM can create compendiums");
    const pack = new CompendiumCollection(data);
    game.packs.set(pack.collection, pack);
    return pack;
  }
}

/* -------------------------------------------- */
/*  Database                                    */
/* -------------------------------------------- */

function collectionOf({ documentName, parent, pack }) {
  if ( documentName === "ChatMessage" ) return game.messages;
  if ( documentName === "Actor" ) return game.actors;
  return parent ? parent.items : game.packs.get(pack).contents;
}

/** Like core: hooks veto single documents, which are then left out of the batch. */
function prepare(operation) {
  const { action, documentName } = operation;
  const collection = collectionOf(operation);
  const allowed = doc => Hooks.call(`pre${action[0].toUpperCase()}${action.slice(1)}${documentName}`, doc, operation);
  if ( action === "create" ) operation.data = operation.data.filter(d => allowed(d));
  if ( action === "delete" ) operation.ids = operation.ids.filter(id => collection.has(id) && allowed(collection.get(id)));
  if ( action === "update" ) operation.updates = operation.updates.filter(update => {
    const doc = collection.get(update._id);
    const trial = doc?.toObject();
    return doc && Object.entries(update).map(([k, v]) => (k !== "_id") && setProperty(trial, k, v)).some(c => c)
      && allowed(doc);
  });
}

function save(operation) {
  const { action, parent, pack } = operation;
  const collection = collectionOf(operation);
  if ( action === "create" ) return operation.data.map(data => {
    if ( collection.has(data._id) ) throw new Error(`Duplicate id ${data._id}`);
    const item = new Item(data, { parent, pack });
    collection.set(item.id, item);
    return item;
  });
  if ( action === "update" ) return operation.updates.map(({ _id, ...update }) => {
    const doc = collection.get(_id);
    for ( const [key, value] of Object.entries(update) ) setProperty(doc._source, key, value);
    return doc;
  });
  return operation.ids.map(id => {
    const doc = collection.get(id);
    collection.delete(id);
    return doc;
  });
}

async function modifyBatch(operations) {
  operations.forEach(prepare);
  if ( operations.every(o => o.dryRun) ) return [];
  if ( game.serverError ) throw new Error("The server refused");
  return operations.filter(o => (o.data ?? o.updates ?? o.ids).length).map(save);
}

/* -------------------------------------------- */
/*  Globals                                     */
/* -------------------------------------------- */

// The module's long timers (cleanup after minutes) must not keep Node running after the tests
const startTimer = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms, ...args) => {
  const timer = startTimer(fn, ms, ...args);
  if ( ms > 1000 ) timer.unref();
  return timer;
};

const listeners = new Map();
globalThis.Hooks = {
  on(name, fn) { listeners.set(name, [...(listeners.get(name) ?? []), fn]); return fn; },
  once(name, fn) { return Hooks.on(name, fn); },
  off(name, fn) { listeners.set(name, (listeners.get(name) ?? []).filter(f => f !== fn)); },
  call(name, ...args) { return (listeners.get(name) ?? []).every(fn => fn(...args) !== false); },
  callAll(name, ...args) { for ( const fn of listeners.get(name) ?? [] ) fn(...args); }
};

const en = JSON.parse(readFileSync(new URL("../lang/en.json", import.meta.url), "utf8"));
const localize = key => getProperty(en, key) ?? key;

Object.assign(globalThis, {
  Actor, Item, ChatMessage, Folder,
  _del: DELETE,
  canvas: { scene: null },
  ui: { notifications: { warnings: [], info() { return 1; }, warn(text) { this.warnings.push(text); }, remove() {} } },
  CONFIG: {
    queries: {},
    Item: { dataModels: { spell: { schema: { fields: {} } } } },
    DND5E: {
      defaultCurrency: "gp",
      currencies: {
        pp: { conversion: 0.1, abbreviation: "pp", label: "pp" }, gp: { conversion: 1, abbreviation: "gp", label: "gp" },
        ep: { conversion: 2, abbreviation: "ep", label: "ep" }, sp: { conversion: 10, abbreviation: "sp", label: "sp" },
        cp: { conversion: 100, abbreviation: "cp", label: "cp" }
      }
    }
  },
  foundry: {
    utils: {
      deepClone, getProperty, setProperty, randomID,
      deleteProperty: (o, path) => {
        const keys = path.split(".");
        const last = keys.pop();
        const parent = keys.length ? getProperty(o, keys.join(".")) : o;
        if ( parent ) delete parent[last];
      },
      escapeHTML: text => String(text).replaceAll("<", "&lt;"),
      cleanHTML: html => html,
      parseUuid: uuid => {
        const [, pack, id] = uuid.match(/^Compendium\.(.+)\.Item\.(.+)$/) ?? [];
        return pack ? { collection: game.packs.get(pack), id } : { collection: game.items, id: uuid.split(".").at(-1) };
      }
    },
    applications: {
      api: { DialogV2: { confirm: async () => true, wait: async config => game.answerDialog?.(config) ?? null } },
      handlebars: { renderTemplate: async (path, data) => JSON.stringify(data) },
      ux: { TextEditor: { implementation: { enrichHTML: async html => html } } }
    },
    documents: { modifyBatch, collections: { CompendiumCollection } }
  },
  dnd5e: {
    documents: {
      Item5e: {
        async createWithContents([item], { transformAll, transformFirst }) {
          const created = [];
          const add = async (doc, container, depth) => {
            let data = await transformAll(doc);
            if ( !depth ) data = await transformFirst(data);
            data.system.container = container;
            data._id = randomID();
            created.push(data);
            if ( (doc.type === "container") && (depth < 5) ) {
              for ( const inner of doc.system.contents ) await add(inner, data._id, depth + 1);
            }
          };
          await add(item, null, 0);
          return created;
        }
      }
    }
  }
});
for ( const type of ["weapon", "equipment", "consumable", "loot", "tool", "container"] ) {
  CONFIG.Item.dataModels[type] = { schema: { fields: { quantity: {} } } };
}

globalThis.fromUuid = async uuid => {
  const parts = uuid.split(".");
  if ( parts[0] === "Compendium" ) return game.packs.get(`${parts[1]}.${parts[2]}`)?.contents.get(parts[4]) ?? null;
  if ( parts[0] === "Scene" ) return game.tokenActors.find(a => a.uuid === uuid) ?? null;
  const doc = (parts[0] === "Actor" ? game.actors : game.items).get(parts[1]) ?? null;
  return parts[2] === "Item" ? (doc?.items.get(parts[3]) ?? null) : doc;
};

/* -------------------------------------------- */
/*  World                                       */
/* -------------------------------------------- */

export const settings = {};

/**
 * Start a new world with a GM and two players, seen from the GM's client.
 * @returns {{gm: object, anna: object, ben: object}}
 */
export function resetWorld() {
  Object.assign(settings, {
    approvalMode: "instant", giveTargets: "players", allowTake: true, allowCurrency: true, buying: "all",
    allowSelling: true, maxDistance: 0, combatRule: "allow", chatMessages: "public"
  });
  listeners.clear();
  ui.notifications.warnings.length = 0;
  canvas.scene = null;
  const users = new Collection();
  globalThis.game = {
    actors: new Collection(), items: new Collection(), messages: new Collection(), packs: new Collection(),
    scenes: new Collection(), combats: new Collection(), users, tokenActors: [], serverError: false,
    i18n: { lang: "en", localize, format: (key, data) => localize(key).replace(/{(\w+)}/g, (m, k) => data[k]) },
    settings: { get: (scope, key) => settings[key] },
    socket: { emit() {}, on() {} }
  };
  game.items.fromCompendium = item => {
    const data = item.toObject();
    data._stats = { ...data._stats, compendiumSource: item.uuid };
    return data;
  };
  const addUser = (id, isGM) => {
    const user = {
      id, name: id, isGM, active: true, character: null, viewedScene: null,
      hasPermission: () => true,
      get isSelf() { return game.user === user; },
      get isActiveGM() { return users.activeGM === user; },
      // Runs the handler as if this user's client had received it
      async query(name, data) {
        const asking = game.user;
        const payload = JSON.parse(JSON.stringify(data));
        game.user = user;
        try {
          return JSON.parse(JSON.stringify((await CONFIG.queries[name](payload, { user: asking })) ?? null));
        } finally {
          game.user = asking;
        }
      }
    };
    users.set(id, user);
    return user;
  };
  Object.defineProperty(users, "activeGM", { get: () => users.find(u => u.isGM && u.active) ?? null });
  const world = { gm: addUser("gm", true), anna: addUser("anna", false), ben: addUser("ben", false) };
  game.user = world.gm;
  return world;
}

/**
 * @param {object} data
 * @returns {Actor}
 */
export function addActor(data) {
  const actor = new Actor({ type: "character", ...data });
  game.actors.set(actor.id, actor);
  return actor;
}

/**
 * Item data with the fields the module reads.
 * @param {string} name
 * @param {object} [options]
 * @returns {object}
 */
export function item(name, { id, type="loot", quantity=1, price=0, denomination="gp", container=null, ...rest }={}) {
  return {
    ...(id ? { _id: id } : {}), name, type, ...rest,
    system: {
      quantity, container, price: { value: price, denomination }, identified: true, description: { value: "" },
      ...(type === "container" ? { currency: { pp: 0, gp: 0, ep: 0, sp: 0, cp: 0, ...rest.currency } } : {})
    }
  };
}

/**
 * @param {Actor} actor
 * @returns {Record<string, number>}  The actor's coins, without empty denominations.
 */
export function purse(actor) {
  return Object.fromEntries(Object.entries(actor.system.currency).filter(([, n]) => n));
}

/**
 * @param {Actor} actor
 * @returns {string[]}  e.g. ["Rope x2"], sorted.
 */
export function inventory(actor) {
  return actor.items.map(i => `${i.name} x${i.system.quantity}`).sort();
}
