/**
 * Coin arithmetic: prices, paying and making change. Pure functions without Foundry or dnd5e, so they can be tested on
 * their own; `dnd5e.js` passes in the system's coins.
 *
 * Everything is counted in whole units of the smallest coin (copper in dnd5e). dnd5e's own
 * `CurrencyManager.getActorCurrencyUpdates` isn't used: it can't break a coin for a fraction of its own denomination
 * (0.5 gp with only gold: "can't afford"), and loses money when it rounds the change (1.5 gp with only platinum costs
 * 2 gp).
 */

/** Tolerance for floating point noise, in units of the smallest coin. */
const EPSILON = 1e-6;

/**
 * What each coin is worth in the smallest one, e.g. {pp: 1000, gp: 100, ep: 50, sp: 10, cp: 1}.
 * @param {Record<string, {conversion: number}>} currencies  `CONFIG.DND5E.currencies` (gp = 1, sp = 10).
 * @returns {Record<string, number>}
 */
export function coinWorths(currencies) {
  const conversions = Object.entries(currencies).map(([key, c]) => [key, Number(c.conversion) || 1]);
  const smallest = Math.max(...conversions.map(([, c]) => c));
  return Object.fromEntries(conversions.map(([key, c]) => [key, Math.max(1, Math.round(smallest / c))]));
}

/**
 * A price in whole units of the smallest coin.
 * @param {number} value
 * @param {number} worth       What one coin of the price's denomination is worth.
 * @param {"up"|"down"} rounding  Up for what somebody pays, down for what a sale brings.
 * @returns {number}
 */
export function toUnits(value, worth, rounding) {
  const exact = value * worth;
  if ( !(exact > 0) ) return 0;
  return rounding === "down" ? Math.floor(exact + EPSILON) : Math.max(1, Math.ceil(exact - EPSILON));
}

/**
 * @param {Record<string, number>} worths
 * @returns {string[]}  The coins, most valuable first.
 */
function byWorth(worths) {
  return Object.keys(worths).sort((a, b) => worths[b] - worths[a]);
}

/**
 * @param {number} ratio
 * @returns {boolean}  Whether the ratio is 1, 10, 100…
 */
function isPowerOfTen(ratio) {
  const log = Math.log10(ratio);
  return Math.abs(log - Math.round(log)) < EPSILON;
}

/**
 * Change as few coins as possible, leaving out unusual ones (electrum).
 * @param {number} units
 * @param {Record<string, number>} worths
 * @returns {Record<string, number>}
 */
function makeChange(units, worths) {
  const coins = {};
  // The smallest coin is worth 1, so this always comes out even
  for ( const key of byWorth(worths).filter(k => isPowerOfTen(worths[k])) ) {
    const count = Math.floor(units / worths[key]);
    if ( !count ) continue;
    coins[key] = count;
    units -= count * worths[key];
  }
  return coins;
}

/**
 * The coins an amount is paid out in: the price's own coin or the next smaller one that comes out even
 * (0.5 gp → 5 sp), otherwise a mix.
 * @param {number} units
 * @param {string} denomination
 * @param {Record<string, number>} worths
 * @returns {Record<string, number>}
 */
export function toCoins(units, denomination, worths) {
  if ( !(units > 0) ) return {};
  const base = worths[denomination] ?? 1;
  const key = byWorth(worths).find(k => (worths[k] <= base) && isPowerOfTen(base / worths[k])
    && (units % worths[k] === 0));
  return key ? { [key]: units / worths[key] } : makeChange(units, worths);
}

/**
 * Pay an amount from a purse: with the price's own coin first, then the most valuable coins that fit. If that doesn't
 * come out even, one bigger coin is broken and the change returned.
 * @param {Record<string, number>} purse
 * @param {number} units
 * @param {string} denomination
 * @param {Record<string, number>} worths
 * @returns {Record<string, number>|null}  The coins left, or null if there isn't enough money.
 */
export function pay(purse, units, denomination, worths) {
  const left = { ...purse };
  const count = key => Math.max(0, Math.floor(left[key] ?? 0));
  const order = byWorth(worths);
  if ( order.reduce((total, key) => total + (count(key) * worths[key]), 0) < units ) return null;

  let due = units;
  for ( const key of [denomination, ...order.filter(k => k !== denomination)] ) {
    if ( !(key in worths) ) continue;
    const used = Math.min(count(key), Math.floor(due / worths[key]));
    if ( !used ) continue;
    left[key] -= used;
    due -= used * worths[key];
  }
  if ( due > 0 ) {
    // Every coin still there is worth more than what is due: break the smallest one
    const broken = order.findLast(key => count(key) && (worths[key] > due));
    left[broken] -= 1;
    for ( const [key, n] of Object.entries(makeChange(worths[broken] - due, worths)) ) left[key] = (left[key] ?? 0) + n;
  }
  return left;
}

/**
 * Take back coins an actor received (positive values) and return coins they paid (negative values). Coins they no
 * longer have in that denomination are taken from others, with change.
 * @param {Record<string, number>} purse
 * @param {Record<string, number>} delta
 * @param {Record<string, number>} worths
 * @returns {Record<string, number>|null}  The new purse, or null if there isn't enough money left.
 */
export function reverse(purse, delta, worths) {
  let left = { ...purse };
  const entries = Object.entries(delta ?? {}).map(([k, v]) => [k, Math.round(Number(v))])
    .filter(([k, v]) => (k in worths) && Number.isFinite(v) && v);
  for ( const [key, n] of entries ) if ( n < 0 ) left[key] = (left[key] ?? 0) - n;
  for ( const [key, n] of entries ) {
    if ( n > 0 ) left = pay(left, n * worths[key], key, worths);
    if ( !left ) return null;
  }
  return left;
}

/**
 * @param {Record<string, number>} coins
 * @returns {Record<string, number>}  The same coins with the opposite sign.
 */
export function negateCoins(coins) {
  return Object.fromEntries(Object.entries(coins).map(([k, v]) => [k, -v]));
}

/**
 * Add up sets of coins.
 * @param {...Record<string, number>} sets
 * @returns {Record<string, number>}  Without coins that come to 0.
 */
export function sumCoins(...sets) {
  const total = {};
  for ( const coins of sets ) {
    for ( const [key, n] of Object.entries(coins ?? {}) ) total[key] = (total[key] ?? 0) + (Number(n) || 0);
  }
  return Object.fromEntries(Object.entries(total).filter(([, n]) => n));
}
