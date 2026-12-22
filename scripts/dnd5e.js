/**
 * D&D 5e adapter: every system-specific data path and API lives here.
 * Checked against dnd5e 6.1.2.
 */

import { MODULE_ID } from "./constants.js";
import * as money from "./money.js";

/** Item types merged into an existing stack on the recipient (dnd5e itself stacks consumables on drop). */
const STACKABLE_TYPES = new Set(["consumable", "loot"]);

/** Loot subtypes that sell at full price by default (gemstones, art objects, trade goods, treasure). */
const VALUABLE_LOOT = new Set(["gem", "art", "trade", "treasure"]);

/** Item system fields reset when an item changes hands (same list as dnd5e's `_onDropResetData`). */
const RESET_FIELDS = ["attuned", "equipped", "prepared", "crew.value"];

/** Item flag (below the module id) with the quantity the listed price is for, set when a copy is made. */
const BUNDLE_FLAG = "bundle";

/* -------------------------------------------- */
/*  Actors                                      */
/* -------------------------------------------- */

/**
 * @param {Actor} actor
 * @returns {boolean}  Whether the actor is a group actor (party, or any other group).
 */
export function isGroup(actor) {
  return actor?.type === "group";
}

/**
 * @param {Actor} actor
 * @returns {boolean}  Whether the actor can give and receive items (characters, NPCs, groups and vehicles).
 */
export function canHoldItems(actor) {
  return ["character", "npc", "group", "vehicle"].includes(actor?.type);
}

/**
 * @param {Actor} actor
 * @returns {boolean}  Whether the actor is a vehicle (its cargo changes hands like a character's inventory).
 */
export function isVehicle(actor) {
  return actor?.type === "vehicle";
}

/**
 * @returns {Actor|null}  The primary party set in dnd5e's settings.
 */
export function getPrimaryParty() {
  return game.actors.party ?? null;
}

/**
 * @param {Actor} group
 * @returns {Actor[]}  The member actors of a group actor.
 */
export function getGroupMembers(group) {
  if ( !isGroup(group) ) return [];
  return Array.from(group.system.members ?? []).map(m => m.actor).filter(a => a);
}

/**
 * @param {Actor} actor
 * @returns {boolean}  Whether the actor is a player character.
 */
export function isCharacter(actor) {
  return actor?.type === "character";
}

/* -------------------------------------------- */
/*  Items                                       */
/* -------------------------------------------- */

/**
 * Physical items (weapons, equipment, consumables, tools, loot, containers) have a quantity; spells, features and
 * classes don't.
 * @param {Item} item
 * @returns {boolean}  Whether the item can change hands.
 */
export function isGiveable(item) {
  if ( !item?.actor || !item.system ) return false;
  return ("quantity" in item.system) && (getQuantity(item) > 0);
}

/**
 * Whether items of a type are physical, from the type's data model (works for compendium index entries too).
 * @param {string} type
 * @returns {boolean}
 */
export function isPhysicalType(type) {
  return !!CONFIG.Item.dataModels[type]?.schema?.fields?.quantity;
}

/**
 * @param {Item} item  An item in the sidebar or a compendium.
 * @returns {boolean}  Whether the GM can hand out a copy of it.
 */
export function isGrantable(item) {
  return !!item && !item.parent && isPhysicalType(item.type);
}

/**
 * @param {Item} item
 * @returns {number}
 */
export function getQuantity(item) {
  return Number(item.system?.quantity ?? 1) || 0;
}

/**
 * @param {Item} item
 * @returns {boolean}  Whether the item is a container (moves with its contents).
 */
export function isContainer(item) {
  return item?.type === "container";
}

/**
 * @param {Item} item
 * @returns {string|null}  The id of the container the item is in.
 */
export function containerId(item) {
  return item.system.container ?? null;
}

/**
 * Everything inside a container on an actor, nested containers included.
 * @param {Item} item  An item on an actor.
 * @returns {Item[]}
 */
export function ownedContents(item) {
  if ( !isContainer(item) ) return [];
  return Array.from(item.system.contents).flatMap(inner => [inner, ...ownedContents(inner)]);
}

/**
 * Everything inside a container, nested containers included. Compendium contents have to be loaded.
 * @param {Item} item
 * @returns {Promise<Item[]>}
 */
async function allContents(item) {
  if ( !isContainer(item) ) return [];
  return item.parent ? ownedContents(item) : Array.from(await item.system.allContainedItems);
}

/**
 * @param {Item} item
 * @returns {Promise<number>}  Number of items inside a container, including nested ones.
 */
export async function countContents(item) {
  return (await allContents(item)).length;
}

/**
 * @param {Item|object} item  An item or its data.
 * @returns {Record<string, number>}  The coins directly inside a container.
 */
export function coinsInside(item) {
  return item?.type === "container" ? money.sumCoins(item.system?.currency) : {};
}

/**
 * @param {Item} item  An item on an actor.
 * @returns {Record<string, number>}  The coins inside a container and the containers in it.
 */
export function allCoinsInside(item) {
  return money.sumCoins(...[item, ...ownedContents(item)].map(coinsInside));
}

/**
 * @param {Item} item  An item on an actor.
 * @returns {boolean}  Whether this is a container with items or coins in it. It only changes hands as a whole.
 */
export function isFilled(item) {
  return isContainer(item) && ((ownedContents(item).length > 0) || (Object.keys(coinsInside(item)).length > 0));
}

/**
 * Build the creation data for an item (and its contents, for containers) on another actor.
 * @param {Item} item       The item on the source actor, or in the sidebar or a compendium.
 * @param {number} quantity The quantity that changes hands.
 * @param {object} [options]
 * @param {boolean} [options.withCoins]  Leave the coins in containers. Without, the copies are empty of money.
 * @returns {Promise<object[]>}  Data for `Item.createDocuments` with `keepId: true`.
 */
export async function buildItemData(item, quantity, { withCoins=true }={}) {
  // Sidebar and compendium items go through core's import cleanup, which records the compendium source (stacking)
  // and the quantity its price is for (a bundle: Arrows at 1 gp for 20), so prices stay right later on
  const transformAll = item.parent ? doc => doc.toObject() : doc => {
    const data = game.items.fromCompendium(doc, { clearFolder: true, keepId: true });
    if ( ("quantity" in (data.system ?? {})) && !foundry.utils.getProperty(data, `flags.${MODULE_ID}.${BUNDLE_FLAG}`) ) {
      foundry.utils.setProperty(data, `flags.${MODULE_ID}.${BUNDLE_FLAG}`, Math.max(1, getQuantity(doc)));
    }
    return data;
  };
  const data = await dnd5e.documents.Item5e.createWithContents([item], {
    transformAll,
    transformFirst: data => {
      for ( const field of RESET_FIELDS ) foundry.utils.deleteProperty(data.system ?? {}, field);
      if ( data.system && ("quantity" in data.system) ) data.system.quantity = quantity;
      return data;
    }
  });
  if ( !data?.length ) throw new Error(`Could not prepare ${item.uuid}`);
  // dnd5e stops at its maximum nesting depth. The rest would be deleted with the original, so refuse instead
  if ( item.parent && (data.length !== ownedContents(item).length + 1) ) {
    throw new Error(`${item.uuid} has containers nested too deeply`);
  }
  if ( !withCoins ) {
    for ( const d of data ) if ( d.type === "container" ) d.system.currency = emptyPurse();
  }
  return data;
}

/**
 * Find an item on the recipient that the given item should stack onto instead of becoming a second entry.
 * @param {Actor} actor     The recipient.
 * @param {object} data     Creation data of the item (from `buildItemData`, first entry).
 * @returns {Item|null}
 */
export function findStack(actor, data) {
  if ( !STACKABLE_TYPES.has(data.type) ) return null;
  const sourceId = data._stats?.compendiumSource ?? data.flags?.core?.sourceId ?? null;
  const identified = data.system?.identified ?? true;
  const spent = data.system?.uses?.spent ?? 0;
  return actor.items.find(i => (i.type === data.type)
    && (i._source.name === data.name)
    && ((i.system.container ?? null) === null)
    && ((i._stats?.compendiumSource ?? i.flags?.core?.sourceId ?? null) === sourceId)
    && ((i.system.identified ?? true) === identified)
    && ((i.system.uses?.spent ?? 0) === spent)) ?? null;
}

/**
 * @param {Item} item
 * @param {number} quantity
 * @returns {object}  Update data (with the item's id) setting its quantity.
 */
export function quantityUpdate(item, quantity) {
  return { _id: item.id, "system.quantity": quantity };
}

/**
 * @param {Item} item
 * @returns {object}  Update data (with the item's id) taking it out of its container.
 */
export function unpackUpdate(item) {
  return { _id: item.id, "system.container": null };
}

/**
 * Prepare stored item data to be created on an actor again: new ids if one of them is taken by now, and out of a
 * container that no longer exists.
 * @param {Actor} actor
 * @param {object[]} docs  The item first, then its contents.
 * @returns {object[]}
 */
export function restoreData(actor, docs) {
  const data = foundry.utils.deepClone(docs);
  const inside = data[0]?.system?.container;
  if ( inside && !actor.items.has(inside) ) data[0].system.container = null;
  if ( data.some(d => !d._id || actor.items.has(d._id)) ) {
    const ids = new Map(data.map(d => [d._id, foundry.utils.randomID()]));
    for ( const d of data ) {
      d._id = ids.get(d._id);
      if ( ids.has(d.system?.container) ) d.system.container = ids.get(d.system.container);
    }
  }
  return data;
}

/* -------------------------------------------- */
/*  Currency                                    */
/* -------------------------------------------- */

/**
 * @param {Actor} actor
 * @returns {boolean}  Whether the actor has a currency field.
 */
export function hasCurrency(actor) {
  return !!actor?.system?.currency;
}

/**
 * @returns {Record<string, number>}  What each coin is worth in the smallest one.
 */
function worths() {
  return money.coinWorths(CONFIG.DND5E.currencies);
}

/**
 * @returns {Record<string, number>}  No coins, one entry per denomination.
 */
function emptyPurse() {
  return Object.fromEntries(Object.keys(CONFIG.DND5E.currencies).map(key => [key, 0]));
}

/**
 * @returns {{key: string, label: string, abbr: string, icon: string|null}[]}  Denominations, highest first.
 */
export function getDenominations() {
  return Object.entries(CONFIG.DND5E.currencies)
    .sort(([, a], [, b]) => (a.conversion ?? 1) - (b.conversion ?? 1))
    .map(([key, c]) => ({
      key,
      label: game.i18n.localize(c.label),
      abbr: game.i18n.localize(c.abbreviation ?? key),
      icon: c.icon ?? null
    }));
}

/**
 * @param {Actor} actor
 * @returns {Record<string, number>}  The actor's currency, one entry per denomination.
 */
export function getCurrency(actor) {
  const currency = actor?.system?.currency ?? {};
  return Object.fromEntries(getDenominations().map(({ key }) => [key, Number(currency[key]) || 0]));
}

/**
 * @param {Record<string, number>} currency  The new values.
 * @returns {object}  Update data setting the actor's currency.
 */
export function currencyUpdate(currency) {
  return Object.fromEntries(Object.entries(currency).map(([k, v]) => [`system.currency.${k}`, v]));
}

/* -------------------------------------------- */
/*  Prices                                      */
/* -------------------------------------------- */

/**
 * A price: an amount (may be fractional) in one denomination.
 * @typedef {{value: number, denomination: string}} Price
 */

/**
 * @param {string} denomination
 * @returns {number}  How many of this denomination make one of the base currency (gp = 1, sp = 10).
 */
function conversionOf(denomination) {
  return CONFIG.DND5E.currencies[denomination]?.conversion ?? 1;
}

/**
 * @param {Item} item
 * @returns {Price}  The item's `system.price` as entered. dnd5e never multiplies it by the quantity: it is the price
 *   of the item as listed, e.g. 1 gp for Arrows with a quantity of 20.
 */
export function getListedPrice(item) {
  const price = item?.system?.price ?? {};
  const denomination = isDenomination(price.denomination) ? price.denomination : CONFIG.DND5E.defaultCurrency;
  return { value: Math.max(0, Number(price.value) || 0), denomination };
}

/**
 * @param {Item} item  An item on an actor.
 * @returns {boolean}  Whether the item, or anything inside it, has a price above 0.
 */
export function hasPrice(item) {
  return [item, ...ownedContents(item)].some(i => Number(i?.system?.price?.value) > 0);
}

/**
 * @param {Item|object} item  An item or a compendium index entry.
 * @returns {boolean}  Whether the item is unidentified.
 */
export function isUnidentified(item) {
  return item?.system?.identified === false;
}

/**
 * @param {Item} item
 * @returns {string}  The item's description as HTML (the unidentified description for unidentified items).
 */
export function getDescription(item) {
  const html = isUnidentified(item) ? item.system?.unidentified?.description : item.system?.description?.value;
  return String(html ?? "");
}

/**
 * @param {Item} item
 * @returns {boolean}  Whether the item is a valuable (gemstone, art object, trade good, treasure), which sells at full
 *   price by default instead of half.
 */
export function isValuable(item) {
  return (item?.type === "loot") && VALUABLE_LOOT.has(item.system?.type?.value);
}

/**
 * @param {Item} item
 * @returns {string|null}  UUID of the sidebar or compendium item this one was created from.
 */
function sourceOf(item) {
  return item._stats?.compendiumSource ?? item.flags?.core?.sourceId ?? null;
}

/**
 * Load the originals of several items with one request per compendium, so `bundleSize` finds them in the cache.
 * @param {Item[]} items
 */
async function preloadSources(items) {
  const packs = new Map();
  for ( const item of items ) {
    const uuid = item.getFlag?.(MODULE_ID, BUNDLE_FLAG) ? null : sourceOf(item);
    const parsed = uuid ? foundry.utils.parseUuid(uuid) : null;
    if ( !(parsed?.collection instanceof foundry.documents.collections.CompendiumCollection) ) continue;
    if ( !packs.has(parsed.collection) ) packs.set(parsed.collection, new Set());
    packs.get(parsed.collection).add(parsed.primaryId ?? parsed.id);
  }
  // A compendium that can't be read is handled per item in `bundleSize`
  await Promise.allSettled(Array.from(packs, ([pack, ids]) => pack.getDocuments({ _id__in: Array.from(ids) })));
}

/**
 * How many items the listed price is for.
 * - Sidebar and compendium items: their own quantity (Arrows: 20).
 * - Items on an actor: the bundle recorded when this module made the copy, else the quantity of the sidebar or
 *   compendium item they were created from, since their own quantity changes as they're used or sold. Without either,
 *   the price is taken to be for a single item (`known: false`).
 * @param {Item} item
 * @returns {Promise<{size: number, known: boolean}>}
 */
async function bundleSize(item) {
  if ( !item.parent ) return { size: Math.max(1, getQuantity(item)), known: true };
  const recorded = Math.round(Number(item.getFlag?.(MODULE_ID, BUNDLE_FLAG)));
  if ( recorded >= 1 ) return { size: recorded, known: true };
  const sourceId = sourceOf(item);
  if ( !sourceId ) return { size: 1, known: false };
  try {
    const original = await fromUuid(sourceId);
    if ( (original instanceof Item) && !original.parent ) return { size: Math.max(1, getQuantity(original)), known: true };
  } catch(err) {
    // The original's compendium may be gone; fall back to a single item
  }
  return { size: 1, known: false };
}

/**
 * What the item's listed price is for, to show in the buy and sell dialogs.
 * @param {Item} item
 * @returns {Promise<{listed: Price, bundle: number, known: boolean}>}
 */
export async function getPriceBasis(item) {
  const { size, known } = await bundleSize(item);
  return { listed: getListedPrice(item), bundle: size, known };
}

/**
 * @param {Item} item
 * @returns {Promise<Price>}  The price of a single item: the listed price divided by the bundle it is for.
 */
async function getUnitPrice(item) {
  const { value, denomination } = getListedPrice(item);
  return { value: value / (await bundleSize(item)).size, denomination };
}

/**
 * What a quantity of an item is worth, not yet rounded to whole coins. Containers add the price of everything inside
 * them, but not the coins: those aren't for sale (see `allCoinsInside`).
 * @param {Item} item
 * @param {number} quantity
 * @returns {Promise<Price>}  In the item's own denomination.
 */
export async function getPrice(item, quantity) {
  const contents = await allContents(item);
  await preloadSources([item, ...contents]);
  const [{ value, denomination }, ...prices] = await Promise.all([item, ...contents].map(getUnitPrice));
  const total = prices.reduce((sum, price, i) => sum
    + (price.value * getQuantity(contents[i]) * conversionOf(denomination) / conversionOf(price.denomination)),
  value * quantity);
  return { value: total, denomination };
}

/**
 * Round a price to whole coins (copper in dnd5e).
 * @param {Price} price
 * @param {"up"|"down"} rounding  Up for purchases, so nothing with a price is free; down for sales, so selling a stack
 *                                one by one doesn't bring more than selling it at once.
 * @returns {Price}  In the same denomination.
 */
export function roundPrice({ value, denomination }, rounding) {
  const worth = worths()[denomination] ?? 1;
  return { value: money.toUnits(value, worth, rounding) / worth, denomination };
}

/**
 * @param {Price} price  A rounded price.
 * @returns {number}  The price in the smallest coin.
 */
function priceUnits({ value, denomination }) {
  return money.toUnits(value, worths()[denomination] ?? 1, "up");
}

/**
 * What the buyer's currency is after paying, making change from bigger coins where needed.
 * @param {Actor} actor
 * @param {Price} price  A rounded price.
 * @returns {Record<string, number>|null}  The buyer's new currency, or null if they can't afford it.
 */
export function getPayment(actor, price) {
  if ( !hasCurrency(actor) ) return null;
  return money.pay(getCurrency(actor), priceUnits(price), price.denomination, worths());
}

/**
 * An actor's currency after taking away coins they received (positive values) and giving back coins they paid
 * (negative values). Coins they no longer have in that denomination are paid with others, making change.
 * @param {Actor} actor
 * @param {Record<string, number>} delta
 * @returns {Record<string, number>|null}  The new currency, or null if the actor doesn't have enough money left.
 */
export function reverseCurrency(actor, delta) {
  return money.reverse(getCurrency(actor), delta, worths());
}

/**
 * The coins a price is paid with, in the price's denomination or a smaller one that comes out even (0.5 gp → 5 sp).
 * @param {Price} price  A rounded price.
 * @returns {Record<string, number>}
 */
export function toCoins(price) {
  return money.toCoins(priceUnits(price), price.denomination, worths());
}

/**
 * @param {Price} price
 * @returns {string}  e.g. "12.5 gp".
 */
export function formatPrice({ value, denomination }) {
  const number = new Intl.NumberFormat(game.i18n.lang, { maximumFractionDigits: 3 }).format(value);
  return `${number} ${denominationAbbr(denomination)}`;
}

/**
 * @param {string} denomination
 * @returns {boolean}  Whether this is a currency denomination of the system.
 */
export function isDenomination(denomination) {
  return Object.hasOwn(CONFIG.DND5E.currencies, denomination ?? "");
}

/**
 * @param {string} denomination
 * @returns {string}  The denomination's abbreviation, e.g. "gp".
 */
export function denominationAbbr(denomination) {
  return game.i18n.localize(CONFIG.DND5E.currencies[denomination]?.abbreviation ?? denomination);
}

/**
 * @param {Record<string, number>} amounts
 * @returns {string}  e.g. "12 gp, 5 sp".
 */
export function formatCurrency(amounts) {
  return getDenominations()
    .filter(({ key }) => amounts[key] > 0)
    .map(({ key, abbr }) => `${amounts[key]} ${abbr}`)
    .join(", ");
}
