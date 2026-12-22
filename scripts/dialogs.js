/**
 * The give / take, money, buy and sell dialogs. They share `prompt`, which shows a dialog and keeps its button greyed
 * out while something is missing or wrong.
 */

import { TEMPLATE_PATH, t, tf } from "./constants.js";
import * as sys from "./dnd5e.js";
import { SALE_PRICE, canSellFrom, getBuyers, getGrantTargets, getTargets, isTake, sameActor } from "./rules.js";
import { requestGrant, requestPurchase, requestSale, requestTransfer } from "./transfer.js";

const { DialogV2 } = foundry.applications.api;
const { renderTemplate } = foundry.applications.handlebars;

/* -------------------------------------------- */
/*  Shared parts                                */
/* -------------------------------------------- */

/**
 * Show a dialog with a confirm and a cancel button.
 * @param {object} config
 * @param {string} config.title
 * @param {string} config.confirm     Label of the confirm button.
 * @param {string} config.icon
 * @param {string} config.template    File name in the templates folder, without extension.
 * @param {object} config.context     Data for the template.
 * @param {function(HTMLFormElement): void} [config.onRender]    Adds listeners.
 * @param {function(HTMLFormElement): boolean} [config.isValid]  Extra condition for the confirm button.
 * @returns {Promise<object|null>}  The form's values, or null if cancelled.
 */
async function prompt({ title, confirm, icon, template, context, onRender, isValid }) {
  const content = await renderTemplate(`${TEMPLATE_PATH}/${template}.hbs`, context);
  const result = await DialogV2.wait({
    window: { title, icon },
    classes: ["ngt-dialog"],
    position: { width: 420 },
    content,
    buttons: [
      {
        action: "confirm", label: confirm, icon, default: true,
        callback: (event, button) => new foundry.applications.ux.FormDataExtended(button.form).object
      },
      // Not a submit button: the browser would refuse to submit the form while a number is missing
      { action: "cancel", type: "button", label: t("Dialog.Cancel"), icon: "fa-solid fa-xmark" }
    ],
    rejectClose: false,
    render: (event, dialog) => {
      const form = dialog.element.querySelector("form") ?? dialog.form;
      onRender?.(form);
      guardConfirm(form, isValid);
    }
  });
  return (!result || (result === "cancel")) ? null : result;
}

/**
 * Keep the confirm button greyed out until a recipient is chosen and all numbers are valid, so the dialog doesn't close
 * and lose what was entered.
 * @param {HTMLFormElement} form
 * @param {function(HTMLFormElement): boolean} [isValid]
 */
function guardConfirm(form, isValid=() => true) {
  const button = form.querySelector('button[data-action="confirm"]');
  const targets = Array.from(form.querySelectorAll('input[type=radio][name="target"]'));
  const update = () => {
    const chosen = !targets.length || targets.some(r => r.checked);
    button.disabled = !chosen || !form.checkValidity() || !isValid(form);
  };
  form.addEventListener("input", update);
  form.addEventListener("change", update);
  update();
}

/**
 * The quantity to calculate with while the user types.
 * @param {HTMLFormElement} form
 * @returns {number}
 */
function currentQuantity(form) {
  const input = form.querySelector("input[type=number][data-quantity]");
  if ( input ) return Math.max(1, Math.round(Number(input.value)) || 1);
  return Number(form.querySelector("[data-fixed-quantity]")?.dataset.fixedQuantity) || 1;
}

/**
 * Put an actor something was dropped on into the list: it takes the place of its base actor (for an unlinked token), so
 * the token that was dropped on gets the item.
 * @param {Actor[]} targets
 * @param {Actor|null} preset
 * @param {object} [options]
 * @param {boolean} [options.force]  Add the actor even if it isn't one of the usual ones.
 * @returns {Actor[]}
 */
function withPreset(targets, preset, { force=false }={}) {
  if ( !preset || targets.some(a => a.uuid === preset.uuid) ) return targets;
  if ( targets.some(a => sameActor(a, preset)) ) return targets.map(a => (sameActor(a, preset) ? preset : a));
  return (force && sys.canHoldItems(preset)) ? [preset, ...targets] : targets;
}

/**
 * Target entries for the template.
 * @param {Actor[]} targets
 * @param {Actor|null} preset  Target to select (e.g. the token an item was dropped on).
 * @param {object} [options]
 * @param {boolean} [options.preferOwn]  Select the user's own character when nothing else is selected (taking and
 *   buying, where the user's character is the likely recipient).
 * @returns {object[]}
 */
function prepareTargets(targets, preset, { preferOwn=false }={}) {
  const own = preferOwn ? game.user.character : null;
  const selected = targets.find(a => preset && (a.uuid === preset.uuid))
    ?? (targets.length === 1 ? targets[0] : null)
    ?? targets.find(a => own && sameActor(a, own))
    ?? null;
  return targets.map(actor => ({
    uuid: actor.uuid,
    name: actor.name,
    img: actor.img,
    group: sys.isGroup(actor),
    typeIcon: sys.isGroup(actor) ? "fa-users" : (sys.isVehicle(actor) ? "fa-sailboat" : null),
    checked: actor === selected
  }));
}

/**
 * Keep the range and number inputs of the quantity row in sync.
 * @param {HTMLElement} root
 */
function syncQuantity(root) {
  const range = root.querySelector("input[type=range][data-quantity]");
  const number = root.querySelector("input[type=number][data-quantity]");
  if ( !range || !number ) return;
  range.addEventListener("input", () => number.value = range.value);
  number.addEventListener("input", () => {
    const value = Math.clamp(Number(number.value) || 1, Number(number.min), Number(number.max));
    range.value = value;
  });
}

/**
 * The item's listed price and what it is for, e.g. "Listed price: 1 gp for 20".
 * @param {Item} item
 * @returns {Promise<string|null>}
 */
async function priceBasisText(item) {
  const { listed, bundle, known } = await sys.getPriceBasis(item);
  if ( !(listed.value > 0) ) return null;
  const price = sys.formatPrice(listed);
  if ( bundle > 1 ) return tf("Dialog.ListedBundle", { price, count: bundle });
  // On an actor without a known origin, the price is taken to be per item: say so, so a GM can correct it
  if ( !known && (sys.getQuantity(item) > 1) ) return tf("Dialog.ListedAssumed", { price });
  return tf("Dialog.ListedEach", { price });
}

/**
 * @param {Item} item
 * @param {number} contents  How many items are inside it.
 * @param {number|null} [max]  The quantity on its actor.
 * @returns {object}  What the templates show about the item.
 */
function itemContext(item, contents, max=null) {
  return {
    item: { name: item.name, img: item.img, stack: max > 1 ? tf("Dialog.Owned", { quantity: max }) : null },
    contents: contents ? tf("Dialog.Contents", { count: contents }) : null
  };
}

/**
 * The note that coins inside a container aren't sold with it.
 * @param {Item} item
 * @param {Actor|null} seller
 * @returns {string|null}
 */
function coinsText(item, seller) {
  const coins = seller ? sys.formatCurrency(sys.allCoinsInside(item)) : "";
  return coins ? tf("Dialog.CoinsStay", { coins, name: seller.name }) : null;
}

/**
 * @param {string} key  A key below `NGT.Error.`.
 * @param {object} [data]
 * @returns {null}
 */
function refuse(key, data={}) {
  ui.notifications.warn(tf(`Error.${key}`, data));
  return null;
}

/* -------------------------------------------- */
/*  Give, take and hand out                     */
/* -------------------------------------------- */

/**
 * Open the dialog to give an item (or take it from a group). Items in the sidebar or a compendium open the GM's
 * dialog to hand out a copy instead.
 * @param {Item} item
 * @param {object} [options]
 * @param {Actor} [options.target]  Preselected recipient.
 * @returns {Promise<object|null>}  The transfer result, or null if cancelled.
 */
export async function openItemDialog(item, { target=null }={}) {
  if ( item && !item.parent ) return openGrantDialog(item, { target });
  const source = item?.actor;
  if ( !source || !sys.isGiveable(item) ) return null;
  const targets = withPreset(getTargets(source), target);
  if ( !targets.length ) return refuse("NoTargets");

  const take = isTake(source);
  const max = sys.getQuantity(item);
  const fixedQuantity = (max <= 1) || sys.isFilled(item);
  const verb = take ? "Take" : "Give";
  const result = await prompt({
    title: tf(`Dialog.${verb}ItemTitle`, { name: item.name }),
    confirm: t(`Dialog.${verb}`),
    icon: "fa-solid fa-hand-holding-hand",
    template: "give-item",
    context: {
      ...itemContext(item, await sys.countContents(item), max),
      targets: prepareTargets(targets, target, { preferOwn: take }),
      targetLabel: t(take ? "Dialog.TakeFor" : "Dialog.GiveTo"),
      quantity: fixedQuantity ? null : { max, value: 1 }
    },
    onRender: syncQuantity
  });
  if ( !result ) return null;
  return requestTransfer({
    kind: "item",
    sourceUuid: source.uuid,
    targetUuid: result.target,
    itemId: item.id,
    quantity: fixedQuantity ? max : Math.round(Number(result.quantity))
  });
}

/**
 * Open the GM's dialog to hand out a copy of a sidebar or compendium item.
 * @param {Item} item
 * @param {object} [options]
 * @param {Actor} [options.target]  Preselected recipient.
 * @returns {Promise<object|null>}  The result, or null if cancelled.
 */
async function openGrantDialog(item, { target=null }={}) {
  if ( !sys.isGrantable(item) ) return null;
  // An actor the item was dropped onto is a recipient too, even if it isn't one of the usual ones (an NPC)
  const targets = withPreset(getGrantTargets(), target, { force: true });
  if ( !targets.length ) return refuse("NoTargets");

  const contents = await sys.countContents(item);
  const quantity = Math.max(1, sys.getQuantity(item));
  const result = await prompt({
    title: tf("Dialog.GiveItemTitle", { name: item.name }),
    confirm: t("Dialog.Give"),
    icon: "fa-solid fa-hand-holding-hand",
    template: "give-item",
    context: {
      ...itemContext(item, contents),
      targets: prepareTargets(targets, target),
      targetLabel: t("Dialog.GiveTo"),
      quantity: contents ? null : { max: null, value: quantity }
    }
  });
  if ( !result ) return null;
  return requestGrant({
    itemUuid: item.uuid, targetUuid: result.target, quantity: contents ? quantity : Math.round(Number(result.quantity))
  });
}

/**
 * Open the dialog to give currency (or take it from a group).
 * @param {Actor} source
 * @param {object} [options]
 * @param {Actor} [options.target]  Preselected recipient.
 * @returns {Promise<object|null>}  The transfer result, or null if cancelled.
 */
export async function openCurrencyDialog(source, { target=null }={}) {
  if ( !sys.hasCurrency(source) ) return null;
  const targets = withPreset(getTargets(source).filter(a => sys.hasCurrency(a)), target);
  if ( !targets.length ) return refuse("NoTargets");
  const have = sys.getCurrency(source);
  if ( !Object.values(have).some(v => v > 0) ) return refuse("NoMoney", { name: source.name });

  const take = isTake(source);
  const verb = take ? "Take" : "Give";
  const result = await prompt({
    title: tf(`Dialog.${verb}CurrencyTitle`, { name: source.name }),
    confirm: t(`Dialog.${verb}`),
    icon: "fa-solid fa-coins",
    template: "give-currency",
    context: {
      id: foundry.utils.randomID(),
      source: { name: source.name, img: source.img },
      available: t("Dialog.Available"),
      denominations: sys.getDenominations().map(d => ({ ...d, max: have[d.key], disabled: !have[d.key] })),
      targets: prepareTargets(targets, target, { preferOwn: take }),
      targetLabel: t(take ? "Dialog.TakeFor" : "Dialog.GiveTo")
    },
    isValid: form => Array.from(form.querySelectorAll(".ngt-currency input")).some(input => Number(input.value) > 0)
  });
  if ( !result ) return null;

  const amounts = {};
  for ( const { key } of sys.getDenominations() ) {
    const value = Math.round(Number(result[`amount.${key}`]) || 0);
    if ( value > 0 ) amounts[key] = value;
  }
  return requestTransfer({ kind: "currency", sourceUuid: source.uuid, targetUuid: result.target, amounts });
}

/* -------------------------------------------- */
/*  Buy                                         */
/* -------------------------------------------- */

/**
 * Keep the total of the buy dialog in step with the quantity and (for the GM) the price per item.
 * @param {HTMLFormElement} form
 * @param {string} denomination
 */
function syncTotal(form, denomination) {
  const { unitPrice, shownUnit } = form.querySelector(".ngt-buy").dataset;
  const total = form.querySelector("[data-total]");
  const priceInput = form.querySelector("input[data-unit-price]");
  const update = () => {
    // The field shows a rounded price; until the GM changes it, the exact price counts
    const changed = priceInput && (Number(priceInput.value) !== Number(shownUnit));
    const unit = Math.max(0, Number(changed ? priceInput.value : unitPrice) || 0);
    total.textContent = sys.formatPrice(
      sys.roundPrice({ value: unit * currentQuantity(form), denomination }, "up")
    );
  };
  form.addEventListener("input", update);
  update();
}

/**
 * Open the dialog to buy an item: from another actor, or a copy of a sidebar or compendium item. The buyer pays the
 * item's price (the GM can change it). Containers are bought with their contents, at their combined price.
 * @param {Item} item
 * @param {object} [options]
 * @param {Actor} [options.target]  Preselected buyer.
 * @returns {Promise<object|null>}  The result, or null if cancelled.
 */
export async function openBuyDialog(item, { target=null }={}) {
  const source = item?.parent instanceof Actor ? item.parent : null;
  if ( source ? !sys.isGiveable(item) : !sys.isGrantable(item) ) return null;
  const buyers = withPreset(getBuyers(source), target);
  if ( !buyers.length ) return refuse("NoBuyers");

  const isGM = game.user.isGM;
  const contents = await sys.countContents(item);
  const max = source ? sys.getQuantity(item) : null;
  let fixedQuantity = null;
  if ( source ? ((max <= 1) || sys.isFilled(item)) : contents ) fixedQuantity = Math.max(1, sys.getQuantity(item));
  const priceQuantity = fixedQuantity ?? 1;
  const total = await sys.getPrice(item, priceQuantity);
  const unit = { value: total.value / priceQuantity, denomination: total.denomination };
  if ( !isGM && sys.isUnidentified(item) ) return refuse("Unidentified");
  if ( !isGM && !(unit.value > 0) ) return refuse("NoPrice");

  const shownUnit = Math.round(unit.value * 100) / 100;
  const result = await prompt({
    title: tf("Dialog.BuyItemTitle", { name: item.name }),
    confirm: t("Dialog.Buy"),
    icon: "fa-solid fa-sack-dollar",
    template: "buy-item",
    context: {
      ...itemContext(item, contents, max),
      seller: source ? tf("Dialog.SoldBy", { name: source.name }) : null,
      basis: await priceBasisText(item),
      coins: coinsText(item, source),
      targets: prepareTargets(buyers, target, { preferOwn: true }),
      targetLabel: t("Dialog.BuyFor"),
      fixedQuantity,
      // Sidebar and compendium items default to the bundle their price is for (Arrows: 20)
      quantity: fixedQuantity ? null : { max, value: source ? 1 : Math.max(1, sys.getQuantity(item)) },
      price: {
        label: t(fixedQuantity === 1 ? "Dialog.Price" : "Dialog.UnitPrice"),
        editable: isGM,
        unit: shownUnit,
        exact: unit.value,
        unitText: sys.formatPrice(unit),
        abbr: sys.denominationAbbr(unit.denomination)
      }
    },
    onRender: form => {
      syncQuantity(form);
      syncTotal(form, unit.denomination);
    }
  });
  if ( !result ) return null;

  // Only send the GM's price when they changed it, so the rounded display value doesn't replace an exact price
  const typed = isGM ? Number(result.unitPrice) : shownUnit;
  return requestPurchase({
    itemUuid: item.uuid,
    targetUuid: result.target,
    quantity: fixedQuantity ?? Math.round(Number(result.quantity)),
    unitPrice: typed === shownUnit ? null : typed
  });
}

/* -------------------------------------------- */
/*  Sell                                        */
/* -------------------------------------------- */

/**
 * Keep the half / full amounts of the sell dialog in step with the quantity; typing a custom price picks "custom".
 * @param {HTMLFormElement} form
 * @param {string} denomination
 */
function syncSale(form, denomination) {
  const unitPrice = Number(form.querySelector(".ngt-sell").dataset.unitPrice) || 0;
  const custom = form.querySelector("input[name=customPrice]");
  const customMode = form.querySelector("input[name=priceMode][value=custom]");
  const update = () => {
    // An empty custom price only matters when it is the chosen one
    custom.required = customMode.checked;
    const total = unitPrice * currentQuantity(form);
    for ( const amount of form.querySelectorAll("[data-factor]") ) {
      amount.textContent = sys.formatPrice(
        sys.roundPrice({ value: total * Number(amount.dataset.factor), denomination }, "down")
      );
    }
  };
  form.addEventListener("input", event => {
    if ( event.target === custom ) customMode.checked = true;
    update();
  });
  update();
}

/**
 * Open the dialog to sell an item of a character, group or vehicle. The item goes into the "Sold Items" compendium and
 * the seller gets the money: half the price by default, full price for valuables, or a custom price. Containers are
 * sold with their contents.
 * @param {Item} item
 * @returns {Promise<object|null>}  The result, or null if cancelled.
 */
export async function openSellDialog(item) {
  const source = item?.parent instanceof Actor ? item.parent : null;
  if ( !source || !sys.isGiveable(item) || !canSellFrom(source) ) return null;
  const isGM = game.user.isGM;
  if ( !isGM && sys.isUnidentified(item) ) return refuse("Unidentified");

  const max = sys.getQuantity(item);
  const fixedQuantity = ((max <= 1) || sys.isFilled(item)) ? max : null;
  const priceQuantity = fixedQuantity ?? 1;
  const total = await sys.getPrice(item, priceQuantity);
  const priced = total.value > 0;
  let mode = SALE_PRICE.custom;
  if ( priced ) mode = sys.isValuable(item) ? SALE_PRICE.full : SALE_PRICE.half;
  const startPrice = sys.roundPrice(
    { value: mode === SALE_PRICE.half ? total.value / 2 : total.value, denomination: total.denomination }, "down"
  );

  // A player selling from a group they don't own needs the GM's OK for more than the full price (see checkSale)
  const limited = !isGM && !source.testUserPermission(game.user, "OWNER");
  const result = await prompt({
    title: tf("Dialog.SellItemTitle", { name: item.name }),
    confirm: t("Dialog.Sell"),
    icon: "fa-solid fa-hand-holding-dollar",
    template: "sell-item",
    context: {
      ...itemContext(item, await sys.countContents(item), max),
      basis: await priceBasisText(item),
      coins: coinsText(item, source),
      priceHint: limited ? t("Dialog.CustomPriceLimit") : null,
      fixedQuantity,
      quantity: fixedQuantity ? null : { max, value: 1 },
      price: {
        exact: total.value / priceQuantity,
        abbr: sys.denominationAbbr(total.denomination),
        customValue: startPrice.value
      },
      options: [
        { value: SALE_PRICE.half, label: t("Dialog.HalfPrice"), factor: 0.5, checked: mode === SALE_PRICE.half,
          disabled: !priced },
        { value: SALE_PRICE.full, label: t("Dialog.FullPrice"), factor: 1, checked: mode === SALE_PRICE.full,
          disabled: !priced },
        { value: SALE_PRICE.custom, label: t("Dialog.CustomPrice"), custom: true, checked: mode === SALE_PRICE.custom }
      ]
    },
    onRender: form => {
      syncQuantity(form);
      syncSale(form, total.denomination);
    }
  });
  if ( !result ) return null;

  const priceMode = Object.values(SALE_PRICE).includes(result.priceMode) ? result.priceMode : mode;
  return requestSale({
    itemUuid: item.uuid,
    quantity: fixedQuantity ?? Math.round(Number(result.quantity)),
    priceMode,
    customPrice: priceMode === SALE_PRICE.custom ? Number(result.customPrice) : null
  });
}
