'use strict'

/**
 * adonis-groquel
 *
 * @license GPL-3.0-only
 * @copyright Ifeora Okechukwu <isocroft@gmail.com>
 */

/**
 * Remembers which cache entries were written inside a knex transaction, so
 * they can be forgotten if that transaction rolls back.
 *
 * @INFO: Port of the PHP `TransactionCacheJournal`. Laravel exposes an ambient,
 *        per-connection transaction level and `TransactionRolledBack` events;
 *        Adonis v4 / knex do not. A query joins a transaction only through
 *        `.transacting(trx)`, and only the code holding `trx` can see how it
 *        ends. So the journal works per transaction:
 *
 *        - watch(trx) subscribes to `trx.executionPromise` (commit / rollback).
 *          Repository batches and `Groquel.transaction()` watch automatically.
 *        - CacheQueryTaskHandler caches a read inside a transaction ONLY when
 *          that transaction is watched, and records the key here. A read in an
 *          unwatched transaction is not cached at all: its outcome can't be
 *          observed, so not caching is the only safe choice.
 *        - Rollback → the recorded keys are forgotten. Commit → nested entries
 *          move to the parent transaction, outermost entries are dropped.
 *
 * @class TransactionCacheJournal
 */
class TransactionCacheJournal {
  constructor () {
    /**
     * knex transaction client → { trx, parentClient, keys: Set, onCommit: [] }
     *
     * @type {WeakMap<Object, Object>}
     */
    this.states = new WeakMap()

    /**
     * keys forgotten by rollbacks, per transaction client, until taken
     *
     * @type {WeakMap<Object, String[]>}
     */
    this.invalidated = new WeakMap()

    /**
     * rollbacks still forgetting their keys, per transaction client
     *
     * @type {WeakMap<Object, Promise>}
     */
    this.rollbacks = new WeakMap()

    /**
     * cache store used to forget keys
     */
    this.store = null
  }

  /**
   * @param {Object} store  cache store (see MemoryStore for the contract)
   * @return {void}
   */
  setStore (store) {
    this.store = store
  }

  /**
   * Starts watching a knex transaction.
   *
   * @param {Object} trx  knex transaction (from `Database.beginTransaction()` / `transaction(cb)`)
   * @param {Object} [parentTrx]  the outer transaction, for nested (savepoint) transactions
   * @return {Boolean}  false when the transaction can't be observed (no `executionPromise`)
   */
  watch (trx, parentTrx = null) {
    if (!trx || !trx.client || !trx.client.transacting) {
      throw new TypeError('watch() expects a knex transaction')
    }

    if (this.states.has(trx.client)) {
      return true
    }

    if (!trx.executionPromise || typeof trx.executionPromise.then !== 'function') {
      return false
    }

    this.states.set(trx.client, {
      trx,
      parentClient: parentTrx && parentTrx.client ? parentTrx.client : null,
      keys: new Set(),
      onCommit: []
    })

    trx.executionPromise.then(
      () => this.committed(trx.client),
      () => this.rolledBack(trx.client)
    )

    return true
  }

  /**
   * @param {Object} client  knex (transaction) client
   * @return {Boolean}
   */
  isWatched (client) {
    return Boolean(client) && this.states.has(client)
  }

  /**
   * Records a cache key written inside a watched transaction.
   *
   * @param {Object} client
   * @param {String} cacheKey
   * @return {Boolean}  false when the transaction is not watched
   */
  recordCachedRead (client, cacheKey) {
    const state = this.states.get(client)

    if (!state) {
      return false
    }

    state.keys.add(cacheKey)
    return true
  }

  /**
   * Runs `callback` after the transaction (and, when nested, its parent) commits.
   *
   * @param {Object} client
   * @param {Function} callback
   * @return {Boolean}  false when the transaction is not watched
   */
  afterCommit (client, callback) {
    const state = this.states.get(client)

    if (!state) {
      return false
    }

    state.onCommit.push(callback)
    return true
  }

  /**
   * Forgets every key recorded for this transaction.
   *
   * @param {Object} client
   * @return {Promise<String[]>}  keys forgotten by this call
   */
  async rolledBack (client) {
    /*
     * @HINT: The journal's own listener and the executor can both report the
     *        same rollback; the second caller waits for the first to finish
     *        forgetting, so takeInvalidatedKeys() is complete afterwards.
     */
    if (this.rollbacks.has(client)) {
      await this.rollbacks.get(client)
      return []
    }

    const state = this.states.get(client)

    if (!state) {
      return []
    }

    this.states.delete(client)

    const keys = Array.from(state.keys)

    if (keys.length > 0) {
      this.invalidated.set(client, (this.invalidated.get(client) || []).concat(keys))
    }

    const forgetting = this.store
      ? Promise.all(keys.map((key) => this.store.forget(key)))
      : Promise.resolve()

    this.rollbacks.set(client, forgetting)

    try {
      await forgetting
    } finally {
      this.rollbacks.delete(client)
    }

    return keys
  }

  /**
   * Moves a committed nested transaction's entries to its parent, or drops
   * them (and runs after-commit callbacks) for an outermost transaction.
   *
   * @param {Object} client
   * @return {Promise<void>}
   */
  async committed (client) {
    const state = this.states.get(client)

    if (!state) {
      return
    }

    this.states.delete(client)

    const parent = state.parentClient ? this.states.get(state.parentClient) : null

    if (parent) {
      state.keys.forEach((key) => parent.keys.add(key))
      parent.onCommit.push(...state.onCommit)
      return
    }

    for (const callback of state.onCommit) {
      try {
        await callback()
      } catch (error) {
        process.emitWarning(`Groquel after-commit callback failed: ${error.message}`, 'GroquelWarning')
      }
    }
  }

  /**
   * Returns, and clears, the keys forgotten by rollbacks of this transaction.
   *
   * @param {Object} client
   * @return {String[]}
   */
  takeInvalidatedKeys (client) {
    const keys = this.invalidated.get(client) || []
    this.invalidated.delete(client)
    return Array.from(new Set(keys))
  }

  /**
   * Keys waiting on the outcome of a transaction.
   *
   * @param {Object} client
   * @return {String[]}
   */
  pendingKeys (client) {
    const state = this.states.get(client)
    return state ? Array.from(state.keys) : []
  }
}

module.exports = TransactionCacheJournal
