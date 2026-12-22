import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { addActor, inventory, item, purse, resetWorld, settings } from "./foundry.mjs";

const { requestGrant, requestPurchase, requestSale, requestTransfer, registerTransferQueries } =
  await import("../scripts/transfer.js");
const { onMessageQuery } = await import("../scripts/messages.js");
const { onOfferQuery } = await import("../scripts/approval.js");
const { undoTransfer, registerUndo } = await import("../scripts/undo.js");
const { getTargets, getBuyers, canSellFrom, spaceDistance } = await import("../scripts/rules.js");
const { QUERY } = await import("../scripts/constants.js");

const ID = "niks-give-and-take";
const OWNER = 3;
const OBSERVER = 2;
let users;
let aria;
let bren;
let shop;

beforeEach(() => {
  users = resetWorld();
  registerTransferQueries();
  CONFIG.queries[QUERY.message] = onMessageQuery;
  CONFIG.queries[QUERY.offer] = onOfferQuery;
  aria = addActor({ _id: "aria", name: "Aria", ownership: { anna: OWNER }, system: { currency: { gp: 10 } } });
  bren = addActor({ _id: "bren", name: "Bren", ownership: { ben: OWNER } });
  shop = addActor({ _id: "shop", name: "Mira", type: "npc", ownership: { default: OBSERVER } });
});

const lastMessage = () => Array.from(game.messages).at(-1);
const give = (source, target, doc, quantity=1) => requestTransfer({
  kind: "item", sourceUuid: source.uuid, targetUuid: target.uuid, itemId: doc.id, quantity
});
const undo = () => undoTransfer(lastMessage());
const arrows = (actor, quantity=60) => actor.addItem(item("Arrow", {
  type: "consumable", quantity, price: 1, flags: { [ID]: { bundle: 20 } }
}));
const pouch = actor => {
  const bag = actor.addItem(item("Pouch", { id: "pouch", type: "container", price: 2, currency: { gp: 50 } }));
  actor.addItem(item("Gem", { id: "gem", price: 10, container: "pouch" }));
  actor.addItem(item("Rope", { id: "rope", quantity: 3, price: 1, container: "pouch" }));
  return bag;
};

/* -------------------------------------------- */
/*  Give and take                               */
/* -------------------------------------------- */

test("part of a stack moves and stacks, and undo reverses it", async () => {
  const rope = aria.addItem(item("Rope", { quantity: 5 }));
  bren.addItem(item("Rope", { quantity: 1 }));
  assert.equal((await give(aria, bren, rope, 2)).status, "done");
  assert.deepEqual([inventory(aria), inventory(bren)], [["Rope x3"], ["Rope x3"]]);
  await undo();
  assert.deepEqual([inventory(aria), inventory(bren)], [["Rope x5"], ["Rope x1"]]);
});

test("a player's request runs on the GM's client", async () => {
  const sword = aria.addItem(item("Sword", { type: "weapon" }));
  game.user = users.anna;
  assert.equal((await give(aria, bren, sword)).status, "done");
  assert.deepEqual([inventory(aria), inventory(bren)], [[], ["Sword x1"]]);
});

test("players can't move what isn't theirs", async () => {
  const sword = aria.addItem(item("Sword", { type: "weapon" }));
  game.user = users.ben;
  assert.equal((await give(aria, bren, sword)).reason, "NotAllowed");
});

test("a query only accepts its own kinds", async () => {
  const result = await CONFIG.queries[QUERY.transfer]({ kind: "grant" }, { user: users.anna });
  assert.equal(result.reason, "Missing");
});

test("money moves, and undo takes it back even when it was changed", async () => {
  await requestTransfer({ kind: "currency", sourceUuid: aria.uuid, targetUuid: bren.uuid, amounts: { gp: 3, sp: 0 } });
  assert.deepEqual([purse(aria), purse(bren)], [{ gp: 7 }, { gp: 3 }]);
  Object.assign(bren.system.currency, { gp: 2, sp: 10 });
  await undo();
  assert.deepEqual([purse(aria), purse(bren)], [{ gp: 10 }, {}]);
});

/* -------------------------------------------- */
/*  All or nothing                              */
/* -------------------------------------------- */

for ( const hook of ["preCreateItem", "preDeleteItem"] ) {
  test(`a ${hook} veto changes nothing`, async () => {
    const sword = aria.addItem(item("Sword", { type: "weapon" }));
    Hooks.on(hook, () => false);
    assert.equal((await give(aria, bren, sword)).reason, "Blocked");
    assert.deepEqual([inventory(aria), inventory(bren)], [["Sword x1"], []]);
    assert.equal(game.messages.size, 0);
  });
}

test("a vetoed payment doesn't hand over the item", async () => {
  const ring = shop.addItem(item("Ring", { price: 5 }));
  Hooks.on("preUpdateActor", doc => doc !== aria);
  const result = await requestPurchase({ itemUuid: ring.uuid, targetUuid: aria.uuid, quantity: 1 });
  assert.equal(result.reason, "Blocked");
  assert.deepEqual([inventory(shop), inventory(aria), purse(aria), purse(shop)], [["Ring x1"], [], { gp: 10 }, {}]);
});

test("one of several container items being vetoed stops the whole transfer", async () => {
  const bag = pouch(aria);
  Hooks.on("preCreateItem", data => data.name !== "Gem");
  assert.equal((await give(aria, bren, bag)).reason, "Blocked");
  assert.deepEqual([inventory(aria).length, inventory(bren).length], [3, 0]);
});

test("a vetoed undo leaves the button", async () => {
  const sword = aria.addItem(item("Sword", { type: "weapon" }));
  await give(aria, bren, sword);
  Hooks.on("preDeleteItem", () => false);
  await undo();
  assert.deepEqual([inventory(aria), inventory(bren)], [[], ["Sword x1"]]);
  assert.ok(lastMessage().getFlag(ID, "undo"));
});

/* -------------------------------------------- */
/*  Containers                                  */
/* -------------------------------------------- */

test("a container moves with contents and coins, and comes back the same", async () => {
  const bag = pouch(aria);
  await give(aria, bren, bag);
  assert.deepEqual([inventory(aria), inventory(bren)], [[], ["Gem x1", "Pouch x1", "Rope x3"]]);
  const moved = bren.items.find(i => i.name === "Pouch");
  assert.equal(moved.system.currency.gp, 50);
  assert.equal(bren.items.find(i => i.name === "Gem").system.container, moved.id);
  await undo();
  assert.deepEqual([inventory(aria), inventory(bren)], [["Gem x1", "Pouch x1", "Rope x3"], []]);
  assert.equal(aria.items.get("gem").system.container, "pouch");
});

test("undo is refused when something from the container is gone", async () => {
  await give(aria, bren, pouch(aria));
  bren.items.find(i => i.name === "Rope")._source.system.quantity = 2;
  await undo();
  assert.deepEqual([inventory(aria), inventory(bren)], [[], ["Gem x1", "Pouch x1", "Rope x2"]]);
  assert.match(ui.notifications.warnings[0], /no longer has all/);
});

test("undo is refused when coins were taken out of the container", async () => {
  await give(aria, bren, pouch(aria));
  bren.items.find(i => i.name === "Pouch")._source.system.currency.gp = 20;
  await undo();
  assert.deepEqual(inventory(aria), []);
  assert.match(ui.notifications.warnings[0], /no longer has the money/);
});

test("what the recipient added to the container stays with them after an undo", async () => {
  await give(aria, bren, pouch(aria));
  const moved = bren.items.find(i => i.name === "Pouch");
  moved._source.system.currency.gp = 57;
  bren.items.find(i => i.name === "Rope")._source.system.quantity = 5;
  const own = bren.addItem(item("Map", { container: moved.id }));
  await undo();
  assert.deepEqual([inventory(bren), purse(bren)], [["Map x1", "Rope x2"], { gp: 7 }]);
  assert.equal(own.system.container, null);
  assert.deepEqual(inventory(aria), ["Gem x1", "Pouch x1", "Rope x3"]);
});

test("part of a stack of filled containers is refused", async () => {
  const bag = pouch(aria);
  bag._source.system.quantity = 2;
  assert.equal((await give(aria, bren, bag, 1)).reason, "ContainerWhole");
  assert.equal((await give(aria, bren, bag, 2)).status, "done");
});

/* -------------------------------------------- */
/*  Buying                                      */
/* -------------------------------------------- */

test("ten arrows cost 5 sp, also with only gold", async () => {
  const stack = arrows(shop);
  game.user = users.anna;
  assert.equal((await requestPurchase({ itemUuid: stack.uuid, targetUuid: aria.uuid, quantity: 10 })).status, "done");
  assert.deepEqual([purse(aria), purse(shop)], [{ gp: 9, sp: 5 }, { sp: 5 }]);
  assert.deepEqual([inventory(aria), inventory(shop)], [["Arrow x10"], ["Arrow x50"]]);
  game.user = users.gm;
  await undo();
  assert.deepEqual([purse(aria), purse(shop)], [{ gp: 10 }, {}]);
  assert.deepEqual([inventory(aria), inventory(shop)], [[], ["Arrow x60"]]);
});

test("a player's own price is ignored, the GM's counts", async () => {
  const ring = shop.addItem(item("Ring", { price: 5, quantity: 2 }));
  const request = { itemUuid: ring.uuid, targetUuid: aria.uuid, quantity: 1, unitPrice: 0 };
  game.user = users.anna;
  await requestPurchase(request);
  assert.deepEqual(purse(aria), { gp: 5 });
  game.user = users.gm;
  assert.equal((await requestPurchase(request)).status, "done");
  assert.deepEqual(purse(aria), { gp: 5 });
});

test("coins inside a bought container stay with the seller", async () => {
  const bag = pouch(shop);
  Object.assign(aria.system.currency, { gp: 20 });
  await requestPurchase({ itemUuid: bag.uuid, targetUuid: aria.uuid, quantity: 1 });
  assert.deepEqual([purse(aria), purse(shop)], [{ gp: 5 }, { gp: 65 }]);
  assert.equal(aria.items.find(i => i.name === "Pouch").system.currency.gp, 0);
  await undo();
  assert.deepEqual([purse(aria), purse(shop)], [{ gp: 20 }, {}]);
  assert.equal(shop.items.get("pouch").system.currency.gp, 50);
});

test("a price that changed while someone was asked stops the purchase", async () => {
  settings.approvalMode = "gm";
  const ring = shop.addItem(item("Ring", { price: 5 }));
  game.answerDialog = () => {
    ring._source.system.price.value = 8;
    return "accept";
  };
  game.user = users.anna;
  const result = await requestPurchase({ itemUuid: ring.uuid, targetUuid: aria.uuid, quantity: 1 });
  assert.equal(result.reason, "PriceChanged");
  assert.deepEqual(purse(aria), { gp: 10 });
});

test("prices of container contents load each compendium once", async () => {
  const pack = await foundry.documents.collections.CompendiumCollection.createCompendium({ name: "gear", label: "Gear" });
  const requests = [];
  pack.getDocuments = async query => requests.push(query._id__in.length);
  const bag = shop.addItem(item("Bag", { id: "bag", type: "container", price: 1 }));
  for ( let i = 0; i < 4; i++ ) {
    pack.contents.set(`o${i}`, new Item(item("Arrow", { id: `o${i}`, quantity: 20 }), { pack: pack.collection }));
    shop.addItem(item(`Arrow ${i}`, {
      price: 1, quantity: 20, container: "bag", _stats: { compendiumSource: `Compendium.world.gear.Item.o${i}` }
    }));
  }
  const { getPrice } = await import("../scripts/dnd5e.js");
  assert.deepEqual(await getPrice(bag, 1), { value: 5, denomination: "gp" });
  assert.deepEqual(requests, [4]);
});

/* -------------------------------------------- */
/*  Selling                                     */
/* -------------------------------------------- */

const soldItems = () => inventory({ items: game.packs.get("world.ngt-sold-items")?.contents ?? new Map() });

test("a player's sale through the GM keeps a copy", async () => {
  const ring = aria.addItem(item("Ring", { price: 5 }));
  game.user = users.anna;
  assert.equal((await requestSale({ itemUuid: ring.uuid, quantity: 1, priceMode: "half" })).status, "done");
  assert.deepEqual([inventory(aria), purse(aria), soldItems()], [[], { gp: 10, sp: 25 }, ["Ring x1"]]);
  game.user = users.gm;
  await undo();
  assert.deepEqual([inventory(aria), purse(aria), soldItems()], [["Ring x1"], { gp: 10 }, []]);
});

test("a locked compendium stops a player's sale", async () => {
  const pack = await foundry.documents.collections.CompendiumCollection
    .createCompendium({ name: "ngt-sold-items", label: "Sold" });
  pack.locked = true;
  const ring = aria.addItem(item("Ring", { price: 5 }));
  game.user = users.anna;
  assert.equal((await requestSale({ itemUuid: ring.uuid, quantity: 1, priceMode: "half" })).reason, "PackLocked");
  assert.deepEqual(inventory(aria), ["Ring x1"]);
});

test("without a GM, a sale works without a copy", async () => {
  users.gm.active = false;
  const ring = aria.addItem(item("Ring", { price: 5 }));
  game.user = users.anna;
  assert.equal((await requestSale({ itemUuid: ring.uuid, quantity: 1, priceMode: "full" })).status, "done");
  assert.deepEqual([inventory(aria), purse(aria)], [[], { gp: 15 }]);
  assert.match(lastMessage()._source.content, /Ring/);
});

test("coins inside a sold container are paid out", async () => {
  const bag = pouch(aria);
  await requestSale({ itemUuid: bag.uuid, quantity: 1, priceMode: "full" });
  assert.deepEqual(purse(aria), { gp: 75 });
  await undo();
  assert.deepEqual(purse(aria), { gp: 10 });
  assert.equal(aria.items.get("pouch").system.currency.gp, 50);
});

test("selling bullets one at a time doesn't bring more than all at once", async () => {
  const bullets = aria.addItem(item("Bullet", {
    type: "consumable", quantity: 20, price: 4, denomination: "cp", flags: { [ID]: { bundle: 20 } }
  }));
  for ( let i = 0; i < 5; i++ ) await requestSale({ itemUuid: bullets.uuid, quantity: 1, priceMode: "full" });
  assert.deepEqual(purse(aria), { gp: 10 });
  await requestSale({ itemUuid: bullets.uuid, quantity: 15, priceMode: "full" });
  assert.deepEqual(purse(aria), { gp: 10, cp: 3 });
});

test("a whispered sale for a group also reaches the player who sold", async () => {
  settings.chatMessages = "whisper";
  const party = addActor({ _id: "party", name: "Party", type: "group", system: { members: [{ actor: aria }] } });
  const ring = party.addItem(item("Ring", { price: 5 }));
  game.user = users.anna;
  assert.equal((await requestSale({ itemUuid: ring.uuid, quantity: 1, priceMode: "half" })).status, "done");
  assert.ok(lastMessage()._source.whisper.includes("anna"));
  assert.equal(lastMessage().getFlag(ID, "undo").user, null);
});

/* -------------------------------------------- */
/*  Queries                                     */
/* -------------------------------------------- */

test("a GM who disconnects doesn't leave the player waiting", async () => {
  const sword = aria.addItem(item("Sword", { type: "weapon" }));
  users.gm.query = () => new Promise(() => {});
  game.user = users.anna;
  const pending = give(aria, bren, sword);
  await new Promise(resolve => setTimeout(resolve, 5));
  Hooks.callAll("userConnected", users.gm, false);
  assert.equal((await pending).reason, "NoAnswer");
});

/* -------------------------------------------- */
/*  Undo data                                   */
/* -------------------------------------------- */

test("messages keep one copy of an item, and none after the undo", async () => {
  await give(aria, bren, aria.addItem(item("Sword", { type: "weapon" })));
  const { removed } = lastMessage().getFlag(ID, "undo").items;
  assert.ok(removed.restore && !removed.fallback);
  await undo();
  assert.equal(lastMessage().getFlag(ID, "undo"), undefined);
  assert.equal(lastMessage().getFlag(ID, "undone").user, "gm");
});

test("undo works for messages from before 14.8.0, contents included", async () => {
  const data = [
    item("Bag", { id: "newbag", type: "container" }), item("Rope", { id: "newrope", quantity: 3, container: "newbag" })
  ];
  data.forEach(d => bren.addItem(d));
  const old = () => ChatMessage.create({ flags: { [ID]: { undo: { items: {
    target: bren.uuid, added: { quantity: 1, createdIds: ["newbag", "newrope"] }, source: aria.uuid,
    removed: {
      itemId: "bag", fallback: data,
      restore: [item("Bag", { id: "bag", type: "container" }), item("Rope", { id: "r", quantity: 3, container: "bag" })]
    }
  } } } } });
  bren.items.get("newrope")._source.system.quantity = 1;
  await undoTransfer(await old());
  assert.deepEqual(inventory(aria), []);
  bren.items.get("newrope")._source.system.quantity = 3;
  await undoTransfer(await old());
  assert.deepEqual([inventory(aria), inventory(bren)], [["Bag x1", "Rope x3"], []]);
});

test("a forged message can't touch other players' actors", async () => {
  const message = await ChatMessage.create({ flags: { [ID]: { undo: {
    user: "anna", currency: [{ actor: bren.uuid, delta: { gp: -100 } }]
  } } } });
  await undoTransfer(message);
  assert.deepEqual(purse(bren), {});
});

test("undo data expires after 30 days", async () => {
  const day = 24 * 60 * 60_000;
  const flags = { [ID]: { undo: { currency: [] } } };
  const old = await ChatMessage.create({ timestamp: Date.now() - (31 * day), flags });
  const recent = await ChatMessage.create({ timestamp: Date.now() - (29 * day), flags });
  registerUndo();
  Hooks.callAll("ready");
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(old.getFlag(ID, "undo"), undefined);
  assert.ok(recent.getFlag(ID, "undo"));
});

/* -------------------------------------------- */
/*  Vehicles and tokens                         */
/* -------------------------------------------- */

test("vehicles give, receive, buy and sell", async () => {
  const cart = addActor({
    _id: "cart", name: "Cart", type: "vehicle", ownership: { anna: OWNER }, system: { currency: { gp: 5 } }
  });
  const warship = addActor({ _id: "ship", name: "Warship", type: "vehicle" });
  assert.ok(getTargets(aria, users.anna).includes(cart));
  assert.ok(!getTargets(aria, users.anna).includes(warship));
  assert.ok(!getTargets(aria, users.gm).includes(warship));
  assert.ok(getBuyers(shop, users.anna).includes(cart));
  assert.ok(canSellFrom(cart, users.anna) && !canSellFrom(cart, users.ben));

  game.user = users.anna;
  await give(aria, cart, aria.addItem(item("Crate")));
  assert.deepEqual(inventory(cart), ["Crate x1"]);
  await give(cart, aria, cart.items.find(() => true));
  assert.deepEqual(inventory(aria), ["Crate x1"]);
  await requestPurchase({ itemUuid: shop.addItem(item("Wheel", { price: 5 })).uuid, targetUuid: cart.uuid, quantity: 1 });
  assert.deepEqual([inventory(cart), purse(cart)], [["Wheel x1"], {}]);
  await requestSale({ itemUuid: cart.items.find(() => true).uuid, quantity: 1, priceMode: "full" });
  assert.deepEqual([inventory(cart), purse(cart)], [[], { gp: 5 }]);
});

test("the GM gets vehicles on the current scene, and can load them from the party", () => {
  const warship = addActor({ _id: "ship", name: "Warship", type: "vehicle" });
  const party = addActor({ _id: "party", name: "Party", type: "group", system: { members: [{ actor: aria }] } });
  canvas.scene = { tokens: [{ actor: warship }] };
  assert.ok(getTargets(aria).includes(warship));
  assert.ok(getTargets(party).includes(warship));
});

test("handing out a stack from the sidebar", async () => {
  const torch = new Item(item("Torch", { id: "torch", type: "consumable", quantity: 10 }));
  game.items.set("torch", torch);
  assert.equal((await requestGrant({ itemUuid: "Item.torch", targetUuid: bren.uuid, quantity: 4 })).status, "done");
  await requestGrant({ itemUuid: "Item.torch", targetUuid: bren.uuid, quantity: 1 });
  assert.deepEqual(inventory(bren), ["Torch x5"]);
  assert.equal(bren.items.find(() => true).getFlag(ID, "bundle"), 10);
  game.user = users.anna;
  assert.equal((await requestGrant({ itemUuid: "Item.torch", targetUuid: aria.uuid, quantity: 1 })).reason, "NotAllowed");
});

test("two tokens of the same guard are different, a token and its base actor aren't", async () => {
  const { sameActor } = await import("../scripts/rules.js");
  const guard = (uuid, isToken) => ({ id: "guard", uuid, isToken });
  assert.ok(!sameActor(guard("Scene.s.Token.a.Actor.guard", true), guard("Scene.s.Token.b.Actor.guard", true)));
  assert.ok(sameActor(guard("Scene.s.Token.a.Actor.guard", true), guard("Actor.guard", false)));
});

test("distance is measured between the nearest spaces", () => {
  const grid = {
    sizeX: 100, sizeY: 100, distance: 5,
    // Like a square grid with equidistant diagonals
    measurePath: ([a, b]) => ({ distance: 5 * Math.max(
      Math.abs(Math.floor(a.x / 100) - Math.floor(b.x / 100)), Math.abs(Math.floor(a.y / 100) - Math.floor(b.y / 100)),
      Math.abs(Math.floor(a.elevation / 5) - Math.floor(b.elevation / 5))
    ) })
  };
  const token = (x, y, size=1, elevation=0) => ({
    x: x * 100, y: y * 100, elevation, depth: size, getSize: () => ({ width: size * 100, height: size * 100 })
  });
  assert.equal(spaceDistance(token(0, 0), token(1, 1), grid), 5);
  assert.equal(spaceDistance(token(0, 0, 4), token(4, 2, 3), grid), 5);
  assert.equal(spaceDistance(token(6, 0), token(0, 0, 4), grid), 15);
  assert.equal(spaceDistance(token(1, 1), token(0, 0, 4), grid), 0);
  assert.equal(spaceDistance(token(0, 0), token(0, 0, 1, 30), grid), 30);
});
