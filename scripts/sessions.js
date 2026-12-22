/**
 * The module's socket channel, querying other users, and running a request only once when the same user
 * is connected more than once.
 *
 * Foundry sends a user query to every connection of the queried user. A GM signed in on two tabs (or two computers)
 * would run each transfer twice, duplicating items, money and chat messages. So before a GM-side handler acts, the
 * sessions of that user agree on one of them: each sends a claim for the request, and the lowest session id runs it.
 * The others wait for its result and return the same, which the server ignores (it keeps the first answer).
 */

import { MODULE_ID, logError } from "./constants.js";

const CHANNEL = `module.${MODULE_ID}`;

/** This connection's id, different in every tab. */
export const SESSION_ID = foundry.utils.randomID(16);

/** How long sessions collect claims for a request before the lowest id goes ahead, in milliseconds. */
const CLAIM_WINDOW = 300;

/** How long a session that didn't win a claim waits for the winner's result, in milliseconds. */
const RESULT_TIMEOUT = 10 * 60_000;

/** Other sessions of the same user we have heard from. */
const peers = new Set();

/** Claims per request id: session id → whether that session went ahead without waiting. */
const claims = new Map();

/** Sessions waiting for the result of a request another session runs: request id → resolve function. */
const waiting = new Map();

/** Handlers of the module's other socket messages, by type. */
const handlers = new Map();

/**
 * Send a message to all other connections (including this user's other sessions).
 * @param {string} type
 * @param {object} [data]
 */
export function broadcast(type, data={}) {
  game.socket.emit(CHANNEL, { data, type, userId: game.user.id, session: SESSION_ID });
}

/**
 * Handle a type of socket message sent with `broadcast`.
 * @param {string} type
 * @param {function(object, {userId: string, session: string}): void} handler
 */
export function onBroadcast(type, handler) {
  handlers.set(type, handler);
}

/**
 * Listen on the socket and say hello to this user's other sessions. Called in `setup`.
 */
export function registerSessions() {
  game.socket.on(CHANNEL, onMessage);
  broadcast("hello");
  window.addEventListener("beforeunload", () => broadcast("bye"));
}

/**
 * @param {string} requestId
 * @returns {Map<string, boolean>}
 */
function claimsOf(requestId) {
  let map = claims.get(requestId);
  if ( !map ) {
    map = new Map();
    claims.set(requestId, map);
    // Late claims of other sessions still find the entry for a while
    setTimeout(() => claims.delete(requestId), RESULT_TIMEOUT);
  }
  return map;
}

/**
 * @param {object} message
 */
function onMessage(message) {
  const { type, userId, session } = message ?? {};
  const data = message?.data ?? {};
  const sameUser = (userId === game.user.id) && (session !== SESSION_ID);
  switch ( type ) {
    case "hello":
      if ( !sameUser ) return;
      peers.add(session);
      broadcast("here");
      return;
    case "here":
      if ( sameUser ) peers.add(session);
      return;
    case "bye":
      peers.delete(session);
      return;
    case "claim":
      if ( !sameUser || (typeof data.requestId !== "string") ) return;
      peers.add(session);
      claimsOf(data.requestId).set(session, !!data.immediate);
      return;
    case "done":
      if ( sameUser ) waiting.get(data.requestId)?.(data.result);
      return;
  }
  try {
    handlers.get(type)?.(data, { userId, session });
  } catch(err) {
    logError(err);
  }
}

/**
 * Run a GM-side request in only one of this user's sessions.
 * @param {string|undefined} requestId  Sent along by the requesting client. Without one, the request just runs.
 * @param {function(): Promise<*>} fn
 * @returns {Promise<*>}  The result, in every session (the server keeps the first answer it gets).
 */
export async function runOnce(requestId, fn) {
  if ( (typeof requestId !== "string") || !requestId ) return fn();
  const own = claimsOf(requestId);
  // Without other known sessions, go ahead right away, but still tell any session we didn't know about
  const immediate = !peers.size;
  own.set(SESSION_ID, immediate);
  broadcast("claim", { requestId, immediate });
  if ( !immediate ) {
    await new Promise(resolve => setTimeout(resolve, CLAIM_WINDOW));
    const all = Array.from(own.entries());
    const first = all.find(([, wentAhead]) => wentAhead)?.[0];
    const winner = first ?? all.map(([id]) => id).sort()[0];
    if ( winner !== SESSION_ID ) return waitForResult(requestId);
  }
  let result = { status: "error", reason: "Failed" };
  try {
    result = await fn();
  } finally {
    // Also after an error, so the other sessions don't wait for nothing
    broadcast("done", { requestId, result });
  }
  return result;
}

/**
 * Query a user, but don't wait longer than needed: core only answers a query early when the *asking* user disconnects,
 * so without this a player would wait forever for a GM who closed the tab.
 * @param {User} user
 * @param {string} name
 * @param {object} data
 * @param {number} timeout  In milliseconds.
 * @returns {Promise<*>}  The answer. Rejects when the user disconnects or doesn't answer in time.
 */
export async function queryUser(user, name, data, timeout) {
  let hook;
  const disconnected = new Promise((resolve, reject) => {
    hook = Hooks.on("userConnected", (other, connected) => {
      if ( (other.id === user.id) && !connected ) reject(new Error(`${user.name} disconnected`));
    });
  });
  try {
    return await Promise.race([user.query(name, data, { timeout }), disconnected]);
  } finally {
    Hooks.off("userConnected", hook);
  }
}

/**
 * Wait for the session that runs a request to share its result.
 * @param {string} requestId
 * @returns {Promise<*>}
 */
function waitForResult(requestId) {
  return new Promise(resolve => {
    const timer = setTimeout(() => finish({ status: "error", reason: "Failed" }), RESULT_TIMEOUT);
    function finish(result) {
      clearTimeout(timer);
      waiting.delete(requestId);
      resolve(result);
    }
    waiting.set(requestId, finish);
  });
}
