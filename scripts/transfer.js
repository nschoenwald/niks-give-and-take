/**
 * Transfers: every kind (give, take, hand out, buy, sell) goes through the same steps here. What differs between them
 * is in kinds.js.
 *
 * A request is plain JSON so it can travel in a user query. `sceneId` (the scene the user views, for the distance rule)
 * and `requestId` (so a GM signed in more than once runs it only once) are filled in by `submit`.
 * @typedef {object} TransferRequest
 * @property {"item"|"currency"} kind
 * @property {string} sourceUuid             Actor that gives (or the group that is taken from).
 * @property {string} targetUuid             Actor that receives.
 * @property {string} [itemId]               Item on the source (kind "item").
 * @property {number} [quantity]             Quantity that changes hands (kind "item").
 * @property {Record<string, number>} [amounts]  Currency per denomination (kind "currency").
 *
 * @typedef {object} GrantRequest
 * @property {string} itemUuid               The item in the sidebar or a compendium.
 * @property {string} targetUuid             The actor that receives the copy.
 * @property {number} quantity
 *
 * @typedef {object} PurchaseRequest
 * @property {string} itemUuid               The item on the seller, or in the sidebar or a compendium.
 * @property {string} targetUuid             The buyer, who pays and receives the item.
 * @property {number} quantity
 * @property {number|null} [unitPrice]       Price per item set by the GM. Ignored for players.
 *
 * @typedef {object} SaleRequest
 * @property {string} itemUuid               The item on the seller.
 * @property {number} quantity
 * @property {"half"|"full"|"custom"} priceMode
 * @property {number|null} [customPrice]     Total price for "custom", in the item's denomination.
 *
 * The plain facts of a finished transfer, for its chat message:
 * @typedef {object} Note
 * @property {string} kind
 * @property {boolean} take
 * @property {string|null} sourceUuid
 * @property {string|null} targetUuid
 * @property {string|null} itemUuid          The item on the recipient, or the copy of a sold item.
 * @property {string|null} itemName          Name and image, when a sold item has no copy.
 * @property {string|null} itemImg
 * @property {number} quantity
 * @property {Record<string, number>|null} amounts
 * @property {sys.Price|null} price
 * @property {Record<string, number>|null} coins  Coins inside a bought or sold container, which stayed with the seller.
 * @property {boolean} remind                Whether to remind of the object interaction.
 * @property {UndoData} undo                 See plan.js.
 */

import { MODULE_ID, QUERY, REQUEST_TIMEOUT, logError, tf } from "./constants.js";
import * as sys from "./dnd5e.js";
import { askApproval } from "./approval.js";
import { CommitError, commit, enqueue } from "./commit.js";
import { KINDS, resolveRequest } from "./kinds.js";
import { announce, describe, notifyOwners } from "./messages.js";
import { sumCoins } from "./money.js";
import { isTake } from "./rules.js";
import { queryUser, runOnce } from "./sessions.js";
import { CHAT, getSetting } from "./settings.js";

/* -------------------------------------------- */
/*  Requesting                                  */
/* -------------------------------------------- */

/**
 * Give or take an item or money.
 * @param {TransferRequest} request
 * @returns {Promise<object>}  The result (`status`: "done", "declined", "expired" or "error").
 */
export function requestTransfer(request) {
  return submit({ ...request, kind: request.kind === "currency" ? "currency" : "item" });
}

/**
 * Give a copy of an item from the sidebar or a compendium to an actor. GM only.
 * @param {GrantRequest} request
 * @returns {Promise<object>}  The result, see `requestTransfer`.
 */
export function requestGrant(request) {
  return submit({ ...request, kind: "grant" });
}

/**
 * Buy an item from an actor, or a copy of a sidebar or compendium item.
 * @param {PurchaseRequest} request
 * @returns {Promise<object>}  The result, see `requestTransfer`.
 */
export function requestPurchase(request) {
  return submit({ ...request, kind: "buy" });
}

/**
 * Sell an item of a character, group or vehicle.
 * @param {SaleRequest} request
 * @returns {Promise<object>}  The result, see `requestTransfer`.
 */
export function requestSale(request) {
  return submit({ ...request, kind: "sell" });
}

/**
 * Check a request, then run it: a GM on their own client, a player on theirs where the kind allows it, otherwise on
 * the active GM's client.
 * @param {object} request
 * @returns {Promise<object>}  The result.
 */
async function submit(request) {
  const user = game.user;
  request = { ...request, sceneId: request.sceneId ?? canvas.scene?.id ?? null, requestId: foundry.utils.randomID() };
  const kind = KINDS[request.kind];
  const resolved = await resolveRequest(request, user);
  const check = await kind.check({ ...resolved, user });
  if ( !check.ok ) return report(failure(check));

  const local = user.isGM || kind.runsLocally(resolved, user, check);
  if ( local === true ) return report(await processRequest(request, user));
  if ( !game.users.activeGM ) return report(failure(typeof local === "string" ? { reason: local } : local));
  if ( !user.hasPermission("QUERY_USER") ) return report(failure({ reason: "NoQueryPermission" }));
  return report(await askGM(kind.query, request, kind.approval(resolved, user, check)));
}

/**
 * Send a request to the active GM. While someone has to approve it, a notification says who the user waits for; it
 * stays until the answer arrives.
 * @param {string} name                    The query name.
 * @param {object} request
 * @param {Approval|null} approval
 * @returns {Promise<object>}  The result.
 */
async function askGM(name, request, approval) {
  const waiting = approval
    ? ui.notifications.info(tf(`Notify.Waiting.${approval.type}`, { name: approval.name }), { permanent: true })
    : null;
  try {
    return await queryUser(game.users.activeGM, name, request, REQUEST_TIMEOUT);
  } catch(err) {
    logError(err);
    // The GM's client may have gone away before or after saving, so don't claim that nothing changed
    return failure({ reason: "NoAnswer" });
  } finally {
    if ( waiting ) ui.notifications.remove(waiting);
  }
}

/**
 * @param {{reason: string, data?: object}} problem  `reason` is a key below `NGT.Error.`.
 * @returns {object}  An error result.
 */
function failure({ reason, data }) {
  return { status: "error", reason, data };
}

/**
 * Tell the requesting user how it went.
 * @param {object} result
 * @returns {object}  The result.
 */
function report(result) {
  switch ( result?.status ) {
    case "done":
      if ( getSetting("chatMessages") === CHAT.off ) ui.notifications.info(result.summary);
      break;
    case "declined":
      ui.notifications.warn(tf("Notify.Declined", { name: result.by }));
      break;
    case "expired":
      ui.notifications.warn(tf("Notify.Expired", { name: result.by }));
      break;
    default:
      ui.notifications.warn(tf(`Error.${result?.reason ?? "Failed"}`, result?.data ?? {}));
  }
  return result;
}

/* -------------------------------------------- */
/*  Processing                                  */
/* -------------------------------------------- */

/**
 * The GM-side handler of a query.
 * @param {...string} kinds  The kinds players may send with it.
 * @returns {function(object, {user: User}): Promise<object>}
 */
function queryHandler(...kinds) {
  return async (request, { user }) => {
    if ( !game.user.isActiveGM ) return failure({ reason: "NoGM" });
    if ( !kinds.includes(request?.kind) ) return failure({ reason: "Missing" });
    return runOnce(request.requestId, () => processRequest(request, user));
  };
}

/**
 * Register the queries players send to the GM. Called in `init`.
 */
export function registerTransferQueries() {
  CONFIG.queries[QUERY.transfer] = queryHandler("item", "currency");
  CONFIG.queries[QUERY.buy] = queryHandler("buy");
  CONFIG.queries[QUERY.sell] = queryHandler("sell");
}

/**
 * Check, ask for approval, then perform a transfer for the user who requested it.
 * @param {object} request
 * @param {User} user
 * @returns {Promise<object>}  The result.
 */
async function processRequest(request, user) {
  const kind = KINDS[request.kind];
  const resolved = await resolveRequest(request, user);
  const check = await kind.check({ ...resolved, user });
  if ( !check.ok ) return failure(check);

  // Ask outside the queue, so a pending offer doesn't hold up other transfers
  const approval = kind.approval(resolved, user, check);
  if ( approval ) {
    const answer = await askApproval(resolved, user, approval, check);
    if ( answer === null ) return { status: "expired", by: approval.name };
    if ( !answer ) return { status: "declined", by: approval.name };
  }
  return enqueue(() => execute(kind, request, user, approval ? check : null));
}

/**
 * Perform a transfer. Runs in the queue; everything is looked up and checked again, since things may have changed
 * while waiting.
 * @param {TransferKind} kind
 * @param {object} request
 * @param {User} user
 * @param {object|null} approved  The check somebody agreed to, if anybody was asked.
 * @returns {Promise<object>}  The result.
 */
async function execute(kind, request, user, approved) {
  const resolved = await resolveRequest(request, user);
  const check = await kind.check({ ...resolved, user });
  if ( !check.ok ) return failure(check);
  const samePrice = (check.price?.value === approved?.price?.value)
    && (check.price?.denomination === approved?.price?.denomination);
  if ( approved ? !samePrice : check.needsApproval ) return failure({ reason: "PriceChanged" });

  let plan;
  let received;
  try {
    plan = await kind.plan(resolved, check);
    if ( plan.error ) return failure(plan.error);
    received = plan.itemOf(await commit(plan.changes));
  } catch(err) {
    logError(err);
    return failure({ reason: err instanceof CommitError ? err.reason : "Failed" });
  }

  const { source, target, item, quantity } = resolved;
  const isItem = resolved.kind !== "currency";
  const facts = {
    kind: resolved.kind,
    take: ["item", "currency"].includes(resolved.kind) && isTake(source, user),
    quantity,
    amounts: isItem ? null : sumCoins(resolved.amounts),
    price: check.price ?? null
  };
  // A sale without a copy in the compendium names the item by its name and image
  const shown = isItem ? (received ?? { uuid: null, name: item.name, img: item.img }) : null;
  const note = {
    ...facts,
    sourceUuid: source?.uuid ?? null, targetUuid: target?.uuid ?? null, itemUuid: received?.uuid ?? null,
    itemName: received ? null : (shown?.name ?? null), itemImg: received ? null : (shown?.img ?? null),
    coins: check.coins ?? null, remind: !!check.remind, undo: plan.undo
  };
  const info = { ...facts, source, target, item: shown };
  await finish(note, user, { ...facts, source, target, item: received });

  // The other side learns about it: the seller of a purchase, otherwise the recipient
  const other = resolved.kind === "buy" ? source : target;
  if ( other && !sys.isGroup(other) ) notifyOwners(other, info, user);
  return { status: "done", summary: describe(info).text };
}

/**
 * Post the chat message and call the hook of a finished transfer. A failure here doesn't undo the transfer.
 * @param {Note} note
 * @param {User} user
 * @param {object} facts
 */
async function finish(note, user, { kind, source, target, item, quantity, amounts, price }) {
  try {
    await announce(note, user);
  } catch(err) {
    logError(err);
  }
  Hooks.callAll(`${MODULE_ID}.transferred`, { kind, source, target, item, quantity, amounts, price, user });
}
