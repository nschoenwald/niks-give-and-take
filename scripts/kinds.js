/**
 * The kinds of transfer. Each one only says what is special about it; transfer.js takes every kind through the same
 * steps (check, approval, check again, save, announce).
 *
 * @typedef {object} TransferKind
 * @property {string|null} query     The query that sends this kind to the GM (null: GM only).
 * @property {function(object): object|Promise<object>} check
 *   The rules, given what `resolveRequest` returned plus `user`. Returns `{ok: true, …}` or `{ok: false, reason, data}`.
 * @property {function(object, User, object): Approval|null} approval  Who has to agree: (resolved, user, check).
 * @property {function(object, User, object): true|string|{reason: string, data: object}} runsLocally
 *   Whether a player may run it on their own client: true, or the reason why it needs a GM. (resolved, user, check).
 * @property {function(object, object): Promise<object>} plan
 *   What to change: (resolved, check). Returns `TransferPlan#finish()` or `{error: {reason, data}}`.
 */

import { QUERY, SOLD_PACK_NAME, t } from "./constants.js";
import * as sys from "./dnd5e.js";
import { purchaseApproval, saleApproval, transferApproval } from "./approval.js";
import { negateCoins } from "./money.js";
import { TransferPlan } from "./plan.js";
import { checkGrant, checkPurchase, checkSale, checkTransfer } from "./rules.js";
import { APPROVAL, getSetting } from "./settings.js";

/* -------------------------------------------- */
/*  Resolving                                   */
/* -------------------------------------------- */

/**
 * @param {string} uuid
 * @param {Function} cls  `Actor` or `Item`.
 * @returns {Promise<Document|null>}
 */
async function load(uuid, cls) {
  if ( typeof uuid !== "string" ) return null;
  const doc = await fromUuid(uuid).catch(() => null);
  return doc instanceof cls ? doc : null;
}

/**
 * The scene a user looks at, for the distance rule. Foundry tracks which scene other users view, so for them that
 * counts rather than what their client sent.
 * @param {object} request
 * @param {User} user
 * @returns {Scene|null}
 */
function sceneFor(request, user) {
  const id = (!user.isSelf && user.viewedScene) ? user.viewedScene : request.sceneId;
  return game.scenes.get(id) ?? null;
}

/**
 * @param {*} value
 * @returns {number|null}  null when nothing was entered.
 */
function optionalNumber(value) {
  return ((value === null) || (value === undefined) || (value === "")) ? null : Number(value);
}

/**
 * Turn a request into documents and numbers. Never trusts anything but the UUIDs and numbers.
 * @param {object} request  See the request typedefs in transfer.js.
 * @param {User} user       The requesting user.
 * @returns {Promise<object>}
 */
export async function resolveRequest(request, user) {
  let source;
  let item;
  if ( request.itemUuid ) {
    item = await load(request.itemUuid, Item);
    source = item?.parent ?? null;
    if ( source && !(source instanceof Actor) ) item = source = null;
  } else {
    source = await load(request.sourceUuid, Actor);
    item = source?.items.get(request.itemId) ?? null;
  }
  return {
    kind: request.kind,
    source,
    item,
    target: await load(request.targetUuid, Actor),
    quantity: Number(request.quantity),
    amounts: Object.fromEntries(Object.entries(request.amounts ?? {}).map(([k, v]) => [k, Number(v)])),
    unitPrice: optionalNumber(request.unitPrice),
    priceMode: String(request.priceMode ?? ""),
    customPrice: optionalNumber(request.customPrice),
    scene: sceneFor(request, user)
  };
}

/* -------------------------------------------- */
/*  Without a GM                                */
/* -------------------------------------------- */

/**
 * A player may give and take on their own client when they own both actors and no GM approval is required. Several
 * players may own a group, so with a GM online, transfers with a group go through the GM's queue: two players can't
 * take the last potion at the same moment.
 */
function transferRunsLocally({ source, target }, user) {
  if ( getSetting("approvalMode") === APPROVAL.gm ) return "NoGM";
  if ( !source.testUserPermission(user, "OWNER") || !target.testUserPermission(user, "OWNER") ) return "NoGM";
  const viaGM = (sys.isGroup(source) || sys.isGroup(target)) && game.users.activeGM
    && user.hasPermission("QUERY_USER");
  return viaGM ? "NoGM" : true;
}

/**
 * Without an active GM, a player may buy a sidebar or compendium item for an actor they own: nobody else's documents
 * change.
 */
function purchaseRunsLocally({ source, target }, user) {
  if ( game.users.activeGM || source || (getSetting("approvalMode") === APPROVAL.gm) ) return "NoGM";
  return target.testUserPermission(user, "OWNER") ? true : "NoGM";
}

/**
 * Without an active GM, a player may sell from an actor they own.
 */
function saleRunsLocally({ source }, user, check) {
  if ( game.users.activeGM ) return "NoGM";
  if ( check.needsApproval ) return { reason: "PriceNeedsGM", data: { price: sys.formatPrice(check.fullPrice) } };
  if ( getSetting("approvalMode") === APPROVAL.gm ) return "NoGM";
  return source.testUserPermission(user, "OWNER") ? true : "NoGM";
}

/* -------------------------------------------- */
/*  "Sold Items" compendium                     */
/* -------------------------------------------- */

/**
 * The compendium that keeps a copy of sold items. What counts is who runs the sale, not who asked for it: on a GM's
 * client it is created when it doesn't exist yet. A player selling without a GM only uses it when they can write to it.
 * @returns {Promise<CompendiumCollection|null>}
 */
async function soldPack() {
  const pack = game.packs.get(`world.${SOLD_PACK_NAME}`) ?? null;
  if ( !game.user.isGM ) return (pack && !pack.locked && pack.testUserPermission(game.user, "OWNER")) ? pack : null;
  return pack ?? foundry.documents.collections.CompendiumCollection.createCompendium({
    label: t("Sell.Compendium"), name: SOLD_PACK_NAME, type: "Item"
  });
}

/**
 * The folder for an actor's sold items in the compendium (one per actor name), created on first use.
 * @param {CompendiumCollection} pack
 * @param {string} name
 * @returns {Promise<Folder>}
 */
async function soldFolder(pack, name) {
  return pack.folders.find(f => f.name === name)
    ?? Folder.implementation.create({ name, type: "Item" }, { pack: pack.collection });
}

/* -------------------------------------------- */
/*  Kinds                                       */
/* -------------------------------------------- */

/** @type {Record<string, TransferKind>} */
export const KINDS = {
  /** Give or take an item. */
  item: {
    query: QUERY.transfer,
    check: checkTransfer,
    approval: transferApproval,
    runsLocally: transferRunsLocally,
    async plan({ source, target, item, quantity }) {
      const plan = new TransferPlan(quantity);
      await plan.move(item);
      plan.addTo(target);
      plan.removeFrom(source, item);
      return plan.finish();
    }
  },

  /** Give or take money. */
  currency: {
    query: QUERY.transfer,
    check: checkTransfer,
    approval: transferApproval,
    runsLocally: transferRunsLocally,
    async plan({ source, target, amounts }) {
      const plan = new TransferPlan();
      plan.addCoins(target, amounts);
      plan.addCoins(source, negateCoins(amounts));
      return plan.finish();
    }
  },

  /** The GM hands out a copy of a sidebar or compendium item. */
  grant: {
    query: null,
    check: checkGrant,
    approval: () => null,
    runsLocally: () => "NoGM",
    async plan({ target, item, quantity }) {
      const plan = new TransferPlan(quantity);
      await plan.move(item);
      plan.addTo(target);
      return plan.finish();
    }
  },

  /** Buy an item from an actor, or a copy of a sidebar or compendium item (then the money is just spent). */
  buy: {
    query: QUERY.buy,
    check: checkPurchase,
    approval: purchaseApproval,
    runsLocally: purchaseRunsLocally,
    async plan({ source, target, item, quantity }, { price, payment, coins }) {
      const plan = new TransferPlan(quantity);
      await plan.move(item, { withCoins: false });
      plan.addTo(target);
      const before = sys.getCurrency(target);
      plan.addCoins(target, Object.fromEntries(Object.entries(payment).map(([k, v]) => [k, v - (before[k] ?? 0)])));
      if ( source ) {
        plan.addCoins(source, sys.toCoins(price));
        plan.addCoins(source, coins);
        plan.removeFrom(source, item);
      }
      return plan.finish();
    }
  },

  /** Sell an item for money from nowhere. A copy goes into the "Sold Items" compendium. */
  sell: {
    query: QUERY.sell,
    check: checkSale,
    approval: saleApproval,
    runsLocally: saleRunsLocally,
    async plan({ source, item, quantity }, { price, coins }) {
      const plan = new TransferPlan(quantity);
      await plan.move(item, { withCoins: false });
      const pack = await soldPack();
      if ( pack?.locked ) return { error: { reason: "PackLocked", data: { name: pack.title } } };
      if ( pack ) plan.archiveIn(pack, await soldFolder(pack, source.name));
      plan.addCoins(source, sys.toCoins(price));
      plan.addCoins(source, coins);
      plan.removeFrom(source, item);
      return plan.finish();
    }
  }
};
