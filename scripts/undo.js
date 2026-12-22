/**
 * Undo: a button on transfer chat messages (GM only) that reverses what the transfer changed. The transfer stores
 * what it did in the message (`flags.niks-give-and-take.undo`, see the UndoData typedef in plan.js).
 *
 * Everything is checked before anything changes: if the item (or anything inside a container) was used, moved or sold
 * on since, or the money was spent (and the actor's other coins don't cover it), the undo is refused and nothing
 * happens. The changes are saved together with the message's "undone" mark, so an undo never happens halfway or twice.
 */

import { MODULE_ID, SOLD_PACK_NAME, UNDO_MAX_AGE, logError, t, tf } from "./constants.js";
import * as sys from "./dnd5e.js";
import { CommitError, commit, enqueue } from "./commit.js";
import { negateCoins, sumCoins } from "./money.js";
import { currencyChange } from "./plan.js";

const { DialogV2 } = foundry.applications.api;
const { escapeHTML } = foundry.utils;

/** Why an undo isn't possible. `reason` is a key below `NGT.Undo.Error.`. */
class UndoError extends Error {
  /**
   * @param {string} reason
   * @param {object} [data]
   */
  constructor(reason, data={}) {
    super(`Can't undo: ${reason}`);
    this.reason = reason;
    this.data = data;
  }
}

/**
 * What a transfer created on the recipient, also from messages before 14.8.0.
 * @param {object} items  `UndoData#items`.
 * @returns {import("./plan.js").CreatedItem[]}  The item first, then its contents.
 */
function createdItems({ added, removed, quantity }) {
  if ( Array.isArray(added?.created) ) return added.created;
  const ids = Array.isArray(added?.createdIds) ? added.createdIds : [];
  return ids.map((id, i) => {
    const data = removed?.fallback?.find(d => d._id === id);
    return {
      id, quantity: data ? sys.getQuantity(data) : (i ? 1 : (added.quantity ?? quantity)), coins: sys.coinsInside(data)
    };
  });
}

/**
 * Work out every change of an undo.
 * @param {object} undo  UndoData from the message.
 * @returns {Promise<import("./commit.js").Change[]>}
 * @throws {UndoError}
 */
async function planUndo(undo) {
  // Facts a player sent from their own client: only touch actors that player owns, so a forged message can't do
  // more than the player could do themselves
  const player = undo.user ? game.users.get(undo.user) : null;
  if ( undo.user && !player ) throw new UndoError("NotAllowed");
  const loadActor = async uuid => {
    const actor = (typeof uuid === "string") ? await fromUuid(uuid).catch(() => null) : null;
    if ( !(actor instanceof Actor) ) throw new UndoError("Missing");
    if ( player && !actor.testUserPermission(player, "OWNER") ) throw new UndoError("NotAllowed");
    return actor;
  };

  const changes = [];
  /** Coins to take away (+) or give back (−), by actor. */
  const coins = new Map();
  for ( const { actor: uuid, delta } of undo.currency ?? [] ) {
    const actor = await loadActor(uuid);
    coins.set(actor, sumCoins(coins.get(actor), delta));
  }

  if ( undo.items ) {
    const quantity = Math.round(Number(undo.items.added?.quantity ?? undo.items.quantity));
    if ( !(quantity > 0) ) throw new UndoError("Missing");
    // Like a transfer: the receiving side first. Sidebar and compendium items have no source, sales no target
    if ( undo.items.source ) changes.push(giveBack(await loadActor(undo.items.source), undo.items.removed, quantity));
    if ( undo.items.target ) {
      const target = await loadActor(undo.items.target);
      const { changes: taken, extraCoins } = takeBack(target, undo.items, quantity);
      changes.push(...taken);
      coins.set(target, sumCoins(coins.get(target), extraCoins));
    }
    if ( undo.items.pack ) changes.push(...removeCopies(undo.items.pack, player));
  }

  for ( const [actor, delta] of coins ) {
    // Coins of another denomination can pay back what was received, with change (the gold was broken into silver)
    const purse = sys.hasCurrency(actor) ? sys.reverseCurrency(actor, delta) : null;
    if ( !purse ) throw new UndoError("MoneySpent", { name: actor.name });
    const change = currencyChange(actor, purse);
    if ( change ) changes.push(change);
  }
  if ( !changes.length ) throw new UndoError("Missing");
  return changes;
}

/**
 * What the source gets back: added to the rest of its stack, or created again.
 * @param {Actor} source
 * @param {object} removed  `UndoData#items.removed`.
 * @param {number} quantity
 * @returns {import("./commit.js").Change}
 */
function giveBack(source, removed, quantity) {
  const original = removed?.restore ? null : source.items.get(removed?.itemId);
  if ( original ) return {
    action: "update", documentName: "Item", parent: source,
    updates: [sys.quantityUpdate(original, sys.getQuantity(original) + quantity)]
  };
  const docs = removed?.restore ?? removed?.fallback ?? [];
  if ( !docs.length ) throw new UndoError("Missing");
  return {
    action: "create", documentName: "Item", parent: source, keepId: true, data: sys.restoreData(source, docs)
  };
}

/**
 * What the recipient has to give back. Everything has to be there still, also inside containers. Things the recipient
 * added since stay with them: more of an item, other items in the container, and coins in it.
 * @param {Actor} target
 * @param {object} items  `UndoData#items`.
 * @param {number} quantity
 * @returns {{changes: import("./commit.js").Change[], extraCoins: Record<string, number>}}  `extraCoins` as a delta to
 *   reverse: negative values are given back.
 */
function takeBack(target, items, quantity) {
  const name = target.name;
  const expected = items.added?.stackId ? [{ id: items.added.stackId, quantity }] : createdItems(items);
  if ( !expected.length ) throw new UndoError("ItemChanged", { name });
  const updates = [];
  const ids = [];
  const extraCoins = {};
  for ( const { id, quantity: count, coins={} } of expected ) {
    const item = target.items.get(id);
    const left = item ? sys.getQuantity(item) - count : -1;
    if ( left < 0 ) throw new UndoError("ItemChanged", { name });
    if ( left > 0 ) {
      // Out of the container, since that goes away
      updates.push({ ...sys.quantityUpdate(item, left), ...(expected.length > 1 ? sys.unpackUpdate(item) : {}) });
      continue;
    }
    ids.push(id);
    const inside = sys.coinsInside(item);
    for ( const [key, n] of Object.entries(sumCoins(inside, negateCoins(coins))) ) {
      if ( n < 0 ) throw new UndoError("MoneySpent", { name });
      extraCoins[key] = (extraCoins[key] ?? 0) - n;
    }
  }
  const known = new Set(expected.map(e => e.id));
  for ( const item of target.items ) {
    if ( !known.has(item.id) && ids.includes(sys.containerId(item)) ) updates.push(sys.unpackUpdate(item));
  }
  const changes = [];
  if ( updates.length ) changes.push({ action: "update", documentName: "Item", parent: target, updates });
  if ( ids.length ) changes.push({ action: "delete", documentName: "Item", parent: target, ids });
  return { changes, extraCoins };
}

/**
 * Remove the copies of a sold item from the "Sold Items" compendium, if they're still there.
 * @param {{id: string, ids: string[]}} copies
 * @param {User|null} player  The player who sent these facts, if any.
 * @returns {import("./commit.js").Change[]}
 */
function removeCopies(copies, player) {
  const pack = game.packs.get(copies.id);
  if ( !pack ) return [];
  // Facts a player sent: only the "Sold Items" compendium, and only if that player can write to it
  if ( player && ((pack.collection !== `world.${SOLD_PACK_NAME}`) || !pack.testUserPermission(player, "OWNER")) ) {
    throw new UndoError("NotAllowed");
  }
  if ( pack.locked ) throw new UndoError("PackLocked", { name: pack.title });
  const ids = (copies.ids ?? []).filter(id => pack.index.has(id));
  return ids.length ? [{ action: "delete", documentName: "Item", pack: pack.collection, ids }] : [];
}

/**
 * @param {ChatMessage} message
 * @param {User} [user]
 * @returns {boolean}  Whether the user may undo this message's transfer: GM only, not yet undone.
 */
function canUndo(message, user=game.user) {
  return user.isGM && !!message?.getFlag(MODULE_ID, "undo") && !message.getFlag(MODULE_ID, "undone");
}

/**
 * Ask, then undo a transfer and mark its message as undone. GM only, runs in the transfer queue.
 * @param {ChatMessage} message
 */
export async function undoTransfer(message) {
  if ( !canUndo(message) ) return;
  const confirmed = await DialogV2.confirm({
    window: { title: t("Undo.Title"), icon: "fa-solid fa-rotate-left" },
    content: `<p>${t("Undo.Confirm")}</p>`,
    rejectClose: false
  });
  if ( !confirmed ) return;

  try {
    await enqueue(async () => {
      // Another GM may have undone it while this one was asked
      if ( !canUndo(message) ) throw new UndoError("AlreadyUndone");
      const changes = await planUndo(message.getFlag(MODULE_ID, "undo"));
      // The stored data isn't needed anymore: drop it with the same update
      await commit([...changes, {
        action: "update", documentName: "ChatMessage", updates: [{
          _id: message.id,
          [`flags.${MODULE_ID}.undone`]: { user: game.user.id, time: Date.now() },
          [`flags.${MODULE_ID}.undo`]: _del
        }]
      }]);
    });
  } catch(err) {
    const known = (err instanceof UndoError) || (err instanceof CommitError);
    if ( !(err instanceof UndoError) ) logError(err);
    ui.notifications.warn(tf(`Undo.Error.${known ? err.reason : "Failed"}`, err.data ?? {}));
    return;
  }
  Hooks.callAll(`${MODULE_ID}.undone`, { message, transfer: message.getFlag(MODULE_ID, "transfer") ?? null });
}

/**
 * Add the undo button (GM, not yet undone) or the "undone" note to a transfer message.
 * @param {ChatMessage} message
 * @param {HTMLElement} html
 */
function onRenderChatMessageHTML(message, html) {
  const card = html.querySelector(".ngt-card");
  if ( !card ) return;
  const undone = message.getFlag(MODULE_ID, "undone");
  if ( undone ) {
    card.classList.add("ngt-undone");
    const name = game.users.get(undone.user)?.name ?? t("GM");
    const note = document.createElement("p");
    note.className = "ngt-card-undone";
    note.innerHTML = `<i class="fa-solid fa-rotate-left" inert></i> ${escapeHTML(tf("Undo.Done", { name }))}`;
    card.querySelector(".ngt-card-body")?.append(note);
    return;
  }
  if ( !canUndo(message) ) return;
  const button = document.createElement("button");
  button.type = "button";
  button.className = "ngt-undo-button";
  button.dataset.tooltip = t("Undo.Button");
  button.setAttribute("aria-label", t("Undo.Button"));
  button.innerHTML = '<i class="fa-solid fa-rotate-left" inert></i>';
  button.addEventListener("click", event => {
    event.preventDefault();
    event.stopPropagation();
    undoTransfer(message);
  });
  card.append(button);
}

/**
 * Drop the undo data of old messages. It holds copies of the items, which every client would otherwise load with the
 * chat log forever.
 */
async function expireUndoData() {
  if ( !game.user.isActiveGM ) return;
  const updates = game.messages
    .filter(m => m.getFlag(MODULE_ID, "undo") && ((Date.now() - m.timestamp) > UNDO_MAX_AGE))
    .map(m => ({ _id: m.id, [`flags.${MODULE_ID}.undo`]: _del }));
  if ( updates.length ) await ChatMessage.implementation.updateDocuments(updates);
}

/**
 * Register the hooks. Called in `init`.
 */
export function registerUndo() {
  Hooks.on("renderChatMessageHTML", onRenderChatMessageHTML);
  Hooks.once("ready", () => expireUndoData().catch(logError));
}
