/**
 * Saving the document changes of a transfer or an undo: all of them, or none.
 *
 * A change is a plain description of one database operation:
 * @typedef {object} Change
 * @property {"create"|"update"|"delete"} action
 * @property {string} documentName
 * @property {object[]} [data]      For "create".
 * @property {object[]} [updates]   For "update".
 * @property {string[]} [ids]       For "delete".
 * @property {Document|null} [parent]
 * @property {string|null} [pack]
 * @property {boolean} [keepId]
 */

import { OPERATION_OPTIONS } from "./constants.js";

/** The property holding the documents of each kind of operation. */
const LIST = { create: "data", update: "updates", delete: "ids" };

/** Why changes weren't saved. `reason` is a key below `NGT.Error.` and `NGT.Undo.Error.`. */
export class CommitError extends Error {
  /**
   * @param {"Blocked"|"Incomplete"} reason
   * @param {string} message
   */
  constructor(reason, message) {
    super(message);
    this.reason = reason;
  }
}

/**
 * Core changes the operations it is given, so every call gets a fresh copy.
 * @param {Change} change
 * @param {object} [options]
 * @returns {object}
 */
function toOperation(change, options={}) {
  const list = LIST[change.action];
  const operation = {
    ...OPERATION_OPTIONS, ...options, action: change.action, documentName: change.documentName,
    [list]: foundry.utils.deepClone(change[list])
  };
  if ( change.parent ) operation.parent = change.parent;
  if ( change.pack ) operation.pack = change.pack;
  if ( change.keepId ) operation.keepId = true;
  return operation;
}

/**
 * Save changes in one batch. The server checks all of them before it saves the first one.
 *
 * Another module (or the system) can veto a change in a `pre…` hook. Core then leaves that change out of the batch and
 * saves the rest, which would lose or duplicate items. So the hooks run once in a dry run first.
 * @param {Change[]} changes  Must all really change something: core drops updates without a difference.
 * @returns {Promise<Document[][]>}  The documents of each change, in the same order.
 * @throws {CommitError}
 */
export async function commit(changes) {
  const rehearsal = changes.map(change => toOperation(change, { dryRun: true }));
  await foundry.documents.modifyBatch(rehearsal);
  changes.forEach((change, i) => {
    const list = LIST[change.action];
    if ( rehearsal[i][list].length < change[list].length ) {
      throw new CommitError("Blocked", `A hook prevented the ${change.action} of ${change.documentName} documents`);
    }
  });

  const results = await foundry.documents.modifyBatch(changes.map(change => toOperation(change)));
  const complete = (results.length === changes.length)
    && changes.every((change, i) => results[i].length >= change[LIST[change.action]].length);
  if ( !complete ) throw new CommitError("Incomplete", "The server didn't confirm every change");
  return results;
}

/** Transfers and undos run one after the other, so two of them can't move the same item at once. */
let queue = Promise.resolve();

/**
 * Run a function after everything that is already waiting.
 * @param {Function} fn
 * @returns {Promise<*>}
 */
export function enqueue(fn) {
  const run = queue.then(fn);
  queue = run.catch(() => {});
  return run;
}
