/**
 * Working out what a transfer changes. A plan collects items and coins that move, then turns them into the changes to
 * save (see commit.js) and the data an undo needs. Nothing is saved here.
 *
 * What a finished transfer changed, kept in its chat message so the GM can undo it:
 * @typedef {object} UndoData
 * @property {object} [items]
 * @property {number} items.quantity          How many changed hands.
 * @property {string|null} items.target       Actor that received the item (null for sales).
 * @property {{stackId?: string, created?: CreatedItem[]}|null} items.added
 *   Added to an existing stack, or created (the item first and, for containers, its contents).
 * @property {string|null} items.source       Actor the item left (null for sidebar / compendium items).
 * @property {{itemId: string, restore: object[]|null, fallback: object[]|null}|null} items.removed
 *   `restore`: the source's item (and contents) as they were, when all of it left. `fallback`: the moved part, to
 *   recreate it if only part of a stack left and the rest is gone by then. Only one of them is set.
 * @property {{id: string, ids: string[]}|null} items.pack  Copies made in the "Sold Items" compendium (sales).
 * @property {{actor: string, delta: Record<string, number>}[]} [currency]  Coins added (+) or taken (−) per actor.
 * @property {string|null} [user]             A player who sent these facts from their own client.
 *
 * Messages from before 14.8.0 have `added.quantity` and `added.createdIds` instead of `added.created`, and always a
 * `fallback`; see `createdItems` in undo.js.
 * @typedef {{id: string, quantity: number, coins?: Record<string, number>}} CreatedItem
 */

import * as sys from "./dnd5e.js";
import { sumCoins } from "./money.js";

export class TransferPlan {
  /** @type {import("./commit.js").Change[]} */
  #changes = [];

  /** Coins added (+) or taken (−), by actor. */
  #coins = new Map();

  /** Index of the change that holds the item for the chat message. */
  #itemChange = null;

  /** @type {UndoData["items"]|null} */
  #items = null;

  /** Creation data of the item that moves. */
  #moved = null;

  /**
   * @param {number} [quantity]  How many of the item change hands.
   */
  constructor(quantity=0) {
    this.quantity = quantity;
  }

  /**
   * @returns {UndoData["items"]}
   */
  get #undoItems() {
    return this.#items ??= {
      quantity: this.quantity, target: null, added: null, source: null, removed: null, pack: null
    };
  }

  /**
   * Prepare the item that moves. Has to come before the other item steps.
   * @param {Item} item  On an actor, or in the sidebar or a compendium.
   * @param {object} [options]
   * @param {boolean} [options.withCoins]  Whether coins inside a container go along.
   */
  async move(item, options) {
    this.#moved = await sys.buildItemData(item, this.quantity, options);
  }

  /**
   * Create the item (with its contents) on an actor, or add it to a matching stack there.
   * @param {Actor} target
   */
  addTo(target) {
    const [first, ...contents] = this.#moved;
    const stack = contents.length ? null : sys.findStack(target, first);
    this.#itemChange = this.#changes.length;
    this.#undoItems.target = target.uuid;
    if ( stack ) {
      this.#changes.push({
        action: "update", documentName: "Item", parent: target,
        updates: [sys.quantityUpdate(stack, sys.getQuantity(stack) + this.quantity)]
      });
      this.#undoItems.added = { stackId: stack.id };
      return;
    }
    this.#changes.push({ action: "create", documentName: "Item", parent: target, keepId: true, data: this.#moved });
    this.#undoItems.added = {
      created: this.#moved.map(data => {
        const coins = sys.coinsInside(data);
        return {
          id: data._id, quantity: sys.getQuantity(data), ...(Object.keys(coins).length ? { coins } : {})
        };
      })
    };
  }

  /**
   * Keep a copy of the item (with its contents) in a compendium.
   * @param {CompendiumCollection} pack
   * @param {Folder} folder
   */
  archiveIn(pack, folder) {
    this.#itemChange = this.#changes.length;
    this.#changes.push({
      action: "create", documentName: "Item", pack: pack.collection, keepId: true,
      data: this.#moved.map(d => ({ ...d, folder: folder.id }))
    });
    this.#undoItems.pack = { id: pack.collection, ids: this.#moved.map(d => d._id) };
  }

  /**
   * Reduce the item's stack on its actor, or delete it (with its contents) when all of it leaves.
   * @param {Actor} source
   * @param {Item} item
   */
  removeFrom(source, item) {
    const available = sys.getQuantity(item);
    this.#undoItems.source = source.uuid;
    if ( this.quantity < available ) {
      this.#changes.push({
        action: "update", documentName: "Item", parent: source,
        updates: [sys.quantityUpdate(item, available - this.quantity)]
      });
      this.#undoItems.removed = { itemId: item.id, restore: null, fallback: this.#moved };
      return;
    }
    const leaving = [item, ...sys.ownedContents(item)];
    this.#changes.push({ action: "delete", documentName: "Item", parent: source, ids: leaving.map(i => i.id) });
    this.#undoItems.removed = { itemId: item.id, restore: leaving.map(i => i.toObject()), fallback: null };
  }

  /**
   * Add coins to an actor, or take them away (negative values).
   * @param {Actor} actor
   * @param {Record<string, number>} delta
   */
  addCoins(actor, delta) {
    this.#coins.set(actor, sumCoins(this.#coins.get(actor), delta));
  }

  /**
   * @returns {{changes: import("./commit.js").Change[], undo: UndoData, itemOf: function(Document[][]): Item|null}}
   *   `itemOf` finds the item for the chat message in the results of `commit`.
   */
  finish() {
    const changes = [...this.#changes];
    const currency = [];
    for ( const [actor, delta] of this.#coins ) {
      if ( !Object.keys(delta).length ) continue;
      const change = currencyChange(actor, sumCoins(sys.getCurrency(actor), delta));
      if ( !change ) continue;
      changes.push(change);
      currency.push({ actor: actor.uuid, delta });
    }
    return {
      changes,
      undo: { ...(this.#items ? { items: this.#items } : {}), ...(currency.length ? { currency } : {}) },
      itemOf: results => (this.#itemChange === null ? null : results[this.#itemChange][0])
    };
  }
}

/**
 * Set an actor's coins.
 * @param {Actor} actor
 * @param {Record<string, number>} purse  The new number of each coin; missing ones are 0.
 * @returns {import("./commit.js").Change|null}  null when nothing changes.
 */
export function currencyChange(actor, purse) {
  const changed = Object.entries(sys.getCurrency(actor)).map(([k, have]) => [k, have, purse[k] ?? 0])
    .filter(([, have, next]) => have !== next);
  if ( !changed.length ) return null;
  return {
    action: "update", documentName: "Actor", parent: actor.parent, pack: actor.pack,
    updates: [{ _id: actor.id, ...sys.currencyUpdate(Object.fromEntries(changed.map(([k, , next]) => [k, next]))) }]
  };
}
