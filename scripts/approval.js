/**
 * Approval: who has to agree to a transfer, and the dialog that asks them.
 *
 * @typedef {object} Approval
 * @property {"GM"|"Recipient"|"Seller"} type
 * @property {User|null} user
 * @property {string} name  The user's name, for messages.
 */

import { OFFER_TIMEOUT, QUERY, TEMPLATE_PATH, logError, t, tf } from "./constants.js";
import * as sys from "./dnd5e.js";
import { itemLabel } from "./messages.js";
import { isTake, playerOwners } from "./rules.js";
import { broadcast, onBroadcast, queryUser } from "./sessions.js";
import { APPROVAL, getSetting } from "./settings.js";

const { renderTemplate } = foundry.applications.handlebars;

/* -------------------------------------------- */
/*  Who has to agree                            */
/* -------------------------------------------- */

/**
 * @returns {Approval}  The active GM as the one who has to agree.
 */
function gmApproval() {
  const gm = game.users.activeGM;
  return { type: "GM", user: gm, name: gm?.name ?? t("GM") };
}

/**
 * Who has to agree before the transfer happens.
 * - GM approval mode: the GM, for every give and take by a player.
 * - Recipient mode: the recipient's player, when a player gives to a character they don't own. Giving to the party
 *   and taking from it need no answer. Without an active player, the GM answers.
 * @param {object} resolved
 * @param {User} user  The requesting user.
 * @returns {Approval|null}  null when no approval is needed.
 */
export function transferApproval({ source, target }, user) {
  if ( user.isGM ) return null;
  const mode = getSetting("approvalMode");
  if ( mode === APPROVAL.gm ) return gmApproval();
  if ( mode !== APPROVAL.recipient ) return null;
  if ( sys.isGroup(target) || sys.isGroup(source) || target.testUserPermission(user, "OWNER") ) return null;
  const owners = playerOwners(target).filter(u => u.active && (u !== user));
  const recipient = owners.find(u => u.character?.id === target.id) ?? owners[0];
  if ( recipient ) return { type: "Recipient", user: recipient, name: recipient.name };
  return gmApproval();
}

/**
 * Who has to agree before a purchase happens.
 * - GM approval mode: the GM, for every purchase by a player.
 * - Buying from a character a player owns (and the buyer doesn't): that player, always, so nobody's things are
 *   bought away without asking. Without an active player, the GM answers.
 * - Otherwise nobody.
 * @param {object} resolved
 * @param {User} user  The buyer's user.
 * @returns {Approval|null}
 */
export function purchaseApproval({ source }, user) {
  if ( user.isGM ) return null;
  if ( getSetting("approvalMode") === APPROVAL.gm ) return gmApproval();
  if ( !source || source.testUserPermission(user, "OWNER") ) return null;
  const owners = playerOwners(source);
  if ( !owners.length ) return null;
  const active = owners.filter(u => u.active && (u !== user));
  const seller = active.find(u => u.character?.id === source.id) ?? active[0];
  return seller ? { type: "Seller", user: seller, name: seller.name } : gmApproval();
}

/**
 * Who has to agree before a player's sale: the GM in the GM approval mode, and for a custom price above the full
 * price from an actor the player doesn't own (see `checkSale`). Otherwise nobody: on their own characters, players
 * can change the money on the sheet anyway.
 * @param {object} resolved
 * @param {User} user
 * @param {object} check  From `checkSale`.
 * @returns {Approval|null}
 */
export function saleApproval(resolved, user, check) {
  if ( user.isGM ) return null;
  if ( (getSetting("approvalMode") !== APPROVAL.gm) && !check?.needsApproval ) return null;
  return gmApproval();
}

/* -------------------------------------------- */
/*  Asking                                      */
/* -------------------------------------------- */

/**
 * The data an offer dialog needs. Plain strings, localized on the client that shows the dialog.
 * @param {object} resolved   See `resolveRequest` in kinds.js.
 * @param {User} user         The user who asked for the transfer.
 * @param {Approval} approval
 * @param {object} check      The result of the kind's check, with the price of purchases and sales.
 * @returns {object}
 */
function offerData({ kind, source, target, item, quantity, amounts }, user, approval, check) {
  const isItem = kind !== "currency";
  return {
    type: approval.type,
    take: (kind === "item" || kind === "currency") && isTake(source, user),
    kind,
    source: source?.name ?? null,
    target: target?.name ?? null,
    user: user.name,
    img: isItem ? item.img : (source.img ?? null),
    what: isItem ? itemLabel(item.name, quantity) : sys.formatCurrency(amounts),
    price: check.price ? sys.formatPrice(check.price) : null,
    full: check.needsApproval ? sys.formatPrice(check.fullPrice) : null,
    description: isItem ? sys.getDescription(item) : null,
    offerId: foundry.utils.randomID()
  };
}

/**
 * Ask the user who has to agree. Runs on the client that processes the transfer.
 * @param {object} resolved
 * @param {User} user
 * @param {Approval} approval
 * @param {object} check
 * @returns {Promise<boolean|null>}  true to accept, false to decline, null without an answer.
 */
export async function askApproval(resolved, user, approval, check) {
  return sendOffer(approval, offerData(resolved, user, approval, check));
}

/**
 * Show an offer to the user who has to answer it. Goes through a query even when that is this user: then it opens in
 * every session of the user (a GM signed in on two tabs sees it in both), and the first answer counts.
 * @param {{user: User|null}} approval
 * @param {object} data  Offer data, see `offerData`.
 * @returns {Promise<boolean|null>}
 */
async function sendOffer(approval, data) {
  const asker = approval.user;
  if ( !asker?.active ) return null;
  try {
    return await queryUser(asker, QUERY.offer, data, OFFER_TIMEOUT + 5000);
  } catch(err) {
    logError(err);
    return null;
  }
}

/**
 * The handler of the offer query, on the recipient's or the GM's client. Only the active GM may ask.
 * @param {object} data
 * @param {{user: User}} context
 * @returns {Promise<boolean|null>}
 */
export async function onOfferQuery(data, { user }) {
  if ( !user?.isGM ) throw new Error("Only a GM can send offers");
  return showOffer(data);
}

/**
 * @param {object} data  From `offerData`.
 * @returns {string}  The question of an offer dialog.
 */
function offerText(data) {
  const args = {
    user: data.user, source: data.source, target: data.target, what: data.what, price: data.price, full: data.full
  };
  if ( data.kind === "sell" ) return tf(data.full ? "Offer.GM.SellAbove" : "Offer.GM.Sell", args);
  if ( data.kind === "buy" ) {
    if ( data.type === "Seller" ) return tf("Offer.Seller", args);
    return tf(data.source ? "Offer.GM.Buy" : "Offer.GM.BuyNoSeller", args);
  }
  if ( data.type === "GM" ) return tf(`Offer.GM.${data.take ? "Take" : "Give"}`, args);
  return tf("Offer.Recipient", args);
}

/** Offer dialogs open on this client, by offer id. */
const openOffers = new Map();

/**
 * Show an offer and wait for the answer. Shows the item's description, counts down and closes itself after the
 * timeout, and closes when the same user answers it in another session.
 * @param {object} data  From `offerData`.
 * @returns {Promise<boolean|null>}
 */
async function showOffer(data) {
  const text = offerText(data);
  const description = data.description ? await foundry.applications.ux.TextEditor.implementation.enrichHTML(
    foundry.utils.cleanHTML(String(data.description)), { secrets: false }
  ) : null;
  const content = await renderTemplate(`${TEMPLATE_PATH}/offer.hbs`, {
    img: data.img, text, description, detailsLabel: t("Offer.Details")
  });
  const offerId = (typeof data.offerId === "string") ? data.offerId : null;
  let timer;
  let ticker;
  const answer = await foundry.applications.api.DialogV2.wait({
    window: {
      title: t(`Offer.Title.${data.type}`),
      icon: { buy: "fa-solid fa-sack-dollar", sell: "fa-solid fa-hand-holding-dollar" }[data.kind]
        ?? "fa-solid fa-hand-holding-hand"
    },
    classes: ["ngt-dialog", "ngt-offer"],
    position: { width: 400 },
    content,
    buttons: [
      { action: "accept", label: t("Offer.Accept"), icon: "fa-solid fa-check", default: true },
      { action: "decline", label: t("Offer.Decline"), icon: "fa-solid fa-xmark" }
    ],
    rejectClose: false,
    render: (event, dialog) => {
      if ( timer ) return;
      const deadline = Date.now() + OFFER_TIMEOUT;
      const countdown = dialog.element.querySelector("[data-countdown]");
      const tick = () => {
        const seconds = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
        if ( countdown ) countdown.textContent = tf("Offer.Countdown", { seconds });
      };
      tick();
      ticker = setInterval(tick, 1000);
      timer = setTimeout(() => dialog.close(), OFFER_TIMEOUT);
      if ( offerId ) openOffers.set(offerId, dialog);
    }
  });
  clearTimeout(timer);
  clearInterval(ticker);
  if ( offerId ) {
    openOffers.delete(offerId);
    if ( (answer === "accept") || (answer === "decline") ) broadcast("offerAnswered", { offerId });
  }
  if ( answer === "accept" ) return true;
  if ( answer === "decline" ) return false;
  return null;
}

/**
 * Listen for answers given in another session of this user. Called in `setup`.
 */
export function registerOffers() {
  onBroadcast("offerAnswered", (data, { userId }) => {
    if ( userId === game.user.id ) openOffers.get(data?.offerId)?.close();
  });
}
