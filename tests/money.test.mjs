import assert from "node:assert/strict";
import { test } from "node:test";
import { coinWorths, pay, reverse, sumCoins, toCoins, toUnits } from "../scripts/money.js";

const W = coinWorths({
  pp: { conversion: 0.1 }, gp: { conversion: 1 }, ep: { conversion: 2 }, sp: { conversion: 10 }, cp: { conversion: 100 }
});
const value = coins => Object.entries(coins).reduce((sum, [k, n]) => sum + (n * W[k]), 0);
const owned = coins => Object.fromEntries(Object.entries(coins).filter(([, n]) => n));

test("coins are worth whole coppers", () => {
  assert.deepEqual(W, { pp: 1000, gp: 100, ep: 50, sp: 10, cp: 1 });
});

test("purchases round up, sales round down", () => {
  assert.equal(toUnits(0.05, W.gp, "up"), 5);
  assert.equal(toUnits(0.29, W.gp, "down"), 29); // 0.29 * 100 = 28.999999999999996
  assert.equal(toUnits(1.1, W.gp, "up"), 110); // 110.00000000000001
  assert.equal(toUnits(0.2, W.cp, "up"), 1);
  assert.equal(toUnits(0.2, W.cp, "down"), 0);
  assert.equal(toUnits(0, W.gp, "up"), 0);
});

test("fractions are paid out in the next coin that comes out even", () => {
  assert.deepEqual(toCoins(50, "gp", W), { sp: 5 });
  assert.deepEqual(toCoins(200, "gp", W), { gp: 2 });
  assert.deepEqual(toCoins(5, "gp", W), { cp: 5 });
  assert.deepEqual(toCoins(25, "ep", W), { sp: 2, cp: 5 });
  assert.deepEqual(toCoins(0, "gp", W), {});
});

test("cases dnd5e's own helper gets wrong", () => {
  assert.deepEqual(owned(pay({ gp: 10 }, 50, "gp", W)), { gp: 9, sp: 5 });
  assert.deepEqual(owned(pay({ gp: 10, sp: 3 }, 50, "gp", W)), { gp: 9, sp: 8 });
  assert.deepEqual(owned(pay({ pp: 5 }, 150, "gp", W)), { pp: 4, gp: 8, sp: 5 });
  assert.deepEqual(owned(pay({ gp: 1, cp: 5 }, 10, "sp", W)), { sp: 9, cp: 5 });
});

test("the price's own coin goes first", () => {
  assert.deepEqual(owned(pay({ pp: 1, gp: 10 }, 1000, "gp", W)), { pp: 1 });
});

test("too little money", () => {
  assert.equal(pay({ gp: 1 }, 101, "gp", W), null);
  assert.deepEqual(owned(pay({ gp: 1 }, 100, "gp", W)), {});
});

test("paying never creates or loses money, whatever is in the purse", () => {
  let seed = 7;
  const random = max => (seed = (seed * 48271) % 2147483647) % max;
  for ( let i = 0; i < 20000; i++ ) {
    const purse = { pp: random(3), gp: random(6), ep: random(4), sp: random(15), cp: random(30) };
    const units = 1 + random(4000);
    const denomination = Object.keys(W)[random(5)];
    const left = pay(purse, units, denomination, W);
    if ( value(purse) < units ) assert.equal(left, null);
    else {
      assert.equal(value(purse) - value(left), units, JSON.stringify({ purse, units, denomination, left }));
      assert.ok(Object.values(left).every(n => Number.isInteger(n) && (n >= 0)));
    }
    assert.equal(value(toCoins(units, denomination, W)), units);
  }
});

test("undoing a payment gives back what was paid and takes back the change", () => {
  const before = { gp: 10 };
  const after = pay(before, 50, "gp", W);
  const delta = sumCoins(after, { gp: -10 });
  assert.deepEqual(owned(reverse(after, delta, W)), before);
  assert.equal(reverse({ cp: 3 }, { gp: 1 }, W), null);
  assert.deepEqual(owned(reverse({ sp: 12 }, { gp: 1 }, W)), { sp: 2 });
});

test("currencies that don't divide evenly still work in whole units", () => {
  const odd = coinWorths({ crown: { conversion: 1 }, shard: { conversion: 3 } });
  assert.deepEqual(odd, { crown: 3, shard: 1 });
  assert.deepEqual(pay({ crown: 1, shard: 0 }, 1, "shard", odd), { crown: 0, shard: 2 });
});
