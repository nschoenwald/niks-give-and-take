/**
 * What players see of a finished transfer: the chat message, and notifications when chat messages are off.
 */

import { MODULE_ID, QUERY, REQUEST_TIMEOUT, SOLD_PACK_NAME, TEMPLATE_PATH, logError, tf } from "./constants.js";
import * as sys from "./dnd5e.js";
import { playerOwners } from "./rules.js";
import { broadcast, onBroadcast, queryUser, runOnce } from "./sessions.js";
import { CHAT, getSetting } from "./settings.js";

const { renderTemplate } = foundry.applications.handlebars;
const { escapeHTML } = foundry.utils;

/* -------------------------------------------- */
/*  Chat message                                */
/* -------------------------------------------- */

/**
 * @param {string} name
 * @param {number} quantity
 * @returns {string}  e.g. "3× Potion of Healing".
 */
export function itemLabel(name, quantity) {
  return quantity > 1 ? tf("Quantity", { quantity, name }) : name;
}

/**
 * Text of a finished transfer: plain (for notifications) and HTML (for the chat card).
 * @param {object} info
 * @param {"item"|"currency"} info.kind
 * @param {boolean} info.take
 * @param {Actor} info.source
 * @param {Actor} info.target
 * @param {Item|null} info.item         The item on the target.
 * @param {number} info.quantity
 * @param {Record<string, number>|null} info.amounts
 * @param {sys.Price} [info.price]       For purchases.
 * @returns {{text: string, html: string}}
 */
export function describe({ kind, take, source, target, item, quantity, amounts, price }) {
  let key;
  if ( kind === "sell" ) key = "Chat.Sold";
  else if ( kind === "buy" ) key = source ? "Chat.Bought" : "Chat.BoughtNoSeller";
  else key = `Chat.${kind === "grant" ? "Received" : (take ? "Took" : "Gave")}`;
  const priceText = price ? sys.formatPrice(price) : "";
  const isItem = kind !== "currency";
  const plainWhat = isItem ? itemLabel(item.name, quantity) : sys.formatCurrency(amounts);
  const htmlWhat = isItem
    ? itemLabel(item.uuid ? `@UUID[${item.uuid}]{${escapeHTML(item.name)}}` : `<strong>${escapeHTML(item.name)}</strong>`,
      quantity)
    : `<strong>${escapeHTML(plainWhat)}</strong>`;
  return {
    text: tf(key, { source: source?.name, target: target?.name, what: plainWhat, price: priceText }),
    html: tf(key, {
      source: `<strong>${escapeHTML(source?.name ?? "")}</strong>`,
      target: `<strong>${escapeHTML(target?.name ?? "")}</strong>`,
      what: htmlWhat,
      price: `<strong>${escapeHTML(priceText)}</strong>`
    })
  };
}

/**
 * Post the chat message of a finished transfer. The active GM creates it, so players can't edit or delete it: a
 * player who performed the transfer on their own client sends the facts to the GM, who builds the message from the
 * documents. Without an active GM, the player creates it.
 * @param {object} note       Plain facts of the transfer (UUIDs and numbers), see `Note` in transfer.js.
 * @param {User} requester    The user who asked for the transfer.
 */
export async function announce(note, requester) {
  if ( getSetting("chatMessages") === CHAT.off ) return;
  if ( !game.user.isGM ) {
    const gm = game.users.activeGM;
    if ( gm && game.user.hasPermission("QUERY_USER") ) {
      try {
        await queryUser(gm, QUERY.message, { ...note, requestId: foundry.utils.randomID() }, REQUEST_TIMEOUT);
        return;
      } catch(err) {
        logError(err);
      }
    }
  }
  await createMessage(note, game.user, requester);
}

/**
 * The GM-side handler of the message query.
 * @param {object} note
 * @param {{user: User}} context
 * @returns {Promise<boolean>}
 */
export async function onMessageQuery(note, { user }) {
  if ( !game.user.isActiveGM ) throw new Error("Not the active GM");
  return runOnce(note?.requestId, async () => {
    await createMessage(note, user, user);
    return true;
  });
}

/**
 * @param {Record<string, number>} [coins]  Coins from another client.
 * @returns {Record<string, number>}  Only the positive whole numbers.
 */
function cleanCoins(coins) {
  return Object.fromEntries(Object.entries(coins ?? {}).map(([k, v]) => [k, Math.round(Number(v))])
    .filter(([, v]) => v > 0));
}

/**
 * The speaker of a transfer message: the actor, without a token. Built by hand rather than with
 * `ChatMessage.getSpeaker`, which picks one of the actor's tokens; in Nik's world a module then replaced the alias of
 * token speakers with the GM's name.
 * @param {Actor} actor
 * @returns {object}
 */
function speakerFor(actor) {
  const token = actor.isToken ? actor.token : null;
  return { scene: token?.parent?.id ?? null, actor: actor.id, token: token?.id ?? null, alias: actor.name };
}

/**
 * Build and create the chat message from the transfer's facts.
 * @param {object} note
 * @param {User} user       The user who performed the transfer and vouches for the facts.
 * @param {User} requester  The user who asked for it.
 */
async function createMessage(note, user, requester) {
  const mode = getSetting("chatMessages");
  if ( mode === CHAT.off ) return;
  const grant = note.kind === "grant";
  const buy = note.kind === "buy";
  const sell = note.kind === "sell";
  const source = (grant || (buy && !note.sourceUuid)) ? null : await fromUuid(note.sourceUuid);
  const target = sell ? null : await fromUuid(note.targetUuid);
  // A sale made without a GM may have no copy in the compendium: then the message only names the item
  const unarchived = sell && !note.itemUuid;
  const item = unarchived ? { uuid: null, name: String(note.itemName ?? ""), img: String(note.itemImg ?? "") || null }
    : (note.itemUuid ? await fromUuid(note.itemUuid) : null);
  if ( (!sell && !(target instanceof Actor)) || (note.sourceUuid && !(source instanceof Actor)) ) return;
  if ( !grant && !buy && !source ) return;
  // A sold item is the copy in the "Sold Items" compendium; everything else is the item on the recipient
  if ( sell ? (unarchived ? !item.name : (item?.pack !== `world.${SOLD_PACK_NAME}`))
    : ((note.kind !== "currency") && (item?.parent !== target)) ) return;
  // Only the GM hands out items. Players announce their own sales, purchases without a seller (both only run on their
  // client without a GM) and transfers they are involved in.
  const owns = actor => !!actor?.testUserPermission(user, "OWNER");
  let allowed;
  if ( user.isGM ) allowed = true;
  else if ( grant ) allowed = false;
  else if ( buy ) allowed = !source && owns(target);
  else if ( sell ) allowed = owns(source);
  else allowed = owns(source) || owns(target);
  if ( !allowed ) return;
  let price = null;
  if ( buy || sell ) {
    const value = Number(note.price?.value);
    const denomination = note.price?.denomination;
    if ( !(value >= 0) || !Number.isFinite(value) || !sys.isDenomination(denomination) ) return;
    price = { value, denomination };
  }

  const quantity = Math.max(1, Math.round(Number(note.quantity)) || 1);
  const amounts = cleanCoins(note.amounts);
  const coinsInside = sys.formatCurrency(cleanCoins(note.coins));
  const take = !!note.take;
  const summary = describe({ kind: note.kind, take, source, target, item, quantity, amounts, price });
  const actor = (take || grant || buy) ? target : source;
  const content = await renderTemplate(`${TEMPLATE_PATH}/chat-card.hbs`, {
    img: item?.img ?? null,
    icon: item ? null : "fa-solid fa-coins",
    text: summary.html,
    reminder: note.remind ? tf("Chat.CombatReminder", { name: actor.name }) : null,
    coins: (coinsInside && source) ? tf("Dialog.CoinsStay", { coins: coinsInside, name: source.name }) : null
  });
  const data = {
    author: game.user.id,
    speaker: speakerFor(actor),
    content,
    flags: {
      [MODULE_ID]: {
        transfer: {
          kind: note.kind, source: source?.uuid ?? null, target: target?.uuid ?? null, item: item?.uuid ?? null, price
        },
        // A player who ran the transfer on their own client sent these facts; undo then only touches actors that
        // player owns (see undo.js)
        undo: note.undo ? { ...note.undo, user: user.isGM ? null : user.id } : null
      }
    }
  };
  if ( mode === CHAT.whisper ) {
    const ids = new Set([user.id, requester.id, ...(target ? playerOwners(target).map(u => u.id) : [])]);
    if ( source ) playerOwners(source).forEach(u => ids.add(u.id));
    game.users.filter(u => u.isGM).forEach(u => ids.add(u.id));
    data.whisper = Array.from(ids);
  }
  await ChatMessage.implementation.create(data);
}

/* -------------------------------------------- */
/*  Notifications for other players             */
/* -------------------------------------------- */

/**
 * With chat messages turned off, tell the active players of an actor (other than the one who asked) what happened
 * to it, in a notification on their screen.
 * @param {Actor} actor
 * @param {object} info  For `describe`.
 * @param {User} user    The user who asked for the transfer (they get their own notification).
 */
export function notifyOwners(actor, info, user) {
  if ( getSetting("chatMessages") !== CHAT.off ) return;
  const users = playerOwners(actor).filter(u => u.active && (u !== user) && !u.isSelf).map(u => u.id);
  if ( !users.length ) return;
  broadcast("notify", {
    users,
    info: {
      kind: info.kind, take: !!info.take, source: info.source?.name ?? null, target: info.target?.name ?? null,
      item: info.item?.name ?? null, quantity: info.quantity, amounts: info.amounts ?? null, price: info.price ?? null
    }
  });
}

/**
 * Show a notification sent with `notifyOwners`, if it is meant for this user.
 * @param {object} data
 */
function onNotify(data) {
  if ( !Array.isArray(data?.users) || !data.users.includes(game.user.id) ) return;
  const info = data.info ?? {};
  const named = name => (name ? { name: String(name) } : null);
  const value = Number(info.price?.value);
  const price = (Number.isFinite(value) && sys.isDenomination(info.price?.denomination))
    ? { value, denomination: info.price.denomination } : null;
  const amounts = cleanCoins(info.amounts);
  const kind = ["item", "currency", "grant", "buy", "sell"].includes(info.kind) ? info.kind : "item";
  if ( (kind !== "currency") && !info.item ) return;
  const summary = describe({
    kind, take: !!info.take, source: named(info.source), target: named(info.target),
    item: info.item ? { name: String(info.item), uuid: null } : null,
    quantity: Math.max(1, Math.round(Number(info.quantity)) || 1), amounts, price
  });
  ui.notifications.info(summary.text);
}

/**
 * Listen for notifications from the client that performed a transfer. Called in `setup`.
 */
export function registerNotifications() {
  onBroadcast("notify", onNotify);
}
