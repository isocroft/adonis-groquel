'use strict'

/**
 * adonis-groquel
 *
 * @license GPL-3.0-only
 * @copyright Ifeora Okechukwu <isocroft@gmail.com>
 */

const CacheQueryTaskHandler = require('./QueryHandlers/CacheQueryTaskHandler')
const DatabaseQueryTaskHandler = require('./QueryHandlers/DatabaseQueryTaskHandler')
const StorageQueryTaskHandlersManager = require('./QueryHandlerSupport/StorageQueryTaskHandlersManager')
const LucidQueryBuilderTask = require('./QueryHandlerTasks/LucidQueryBuilderTask')
const IdempotencyKeyStore = require('./Idempotency/IdempotencyKeyStore')
const ResultCodec = require('./Idempotency/ResultCodec')

/**
 * The `Groquel` binding (`use('Groquel')`).
 *
 *   const Groquel = use('Groquel')
 *   const posts = new PostRepository(Groquel.handlers())       // fresh [cache, database]
 *   const rows = await Groquel.execute(Groquel.task(Post.query(), 'fetch'))
 *   await Groquel.transaction(async (trx) => { … })           // reads inside are rollback-safe
 *
 * @class Groquel
 */
class Groquel {
  /**
   * @param {Object} options
   * @param {Object} options.Database  `use('Database')`
   * @param {Object} options.store  cache store
   * @param {Object} options.journal  TransactionCacheJournal
   */
  constructor ({ Database, store, journal }) {
    this.Database = Database
    this.store = store
    this.journal = journal
    this.journal.setStore(store)
  }

  /**
   * Fresh default handlers: [cache, database].
   *
   * @NOTE: Handlers are linked by changing them, so every chain needs its own.
   *
   * @return {Array}
   */
  handlers () {
    return [
      new CacheQueryTaskHandler(this.store, this.journal),
      new DatabaseQueryTaskHandler()
    ]
  }

  /**
   * @param {Array} [handlers]
   * @return {StorageQueryTaskHandlersManager}
   */
  chain (handlers = this.handlers()) {
    return new StorageQueryTaskHandlersManager(handlers)
  }

  /**
   * @param {Object|Function} queryBuilder
   * @param {String} [trigger]
   * @param {Array} [args]
   * @param {Object} [options]
   * @return {LucidQueryBuilderTask}
   */
  task (queryBuilder, trigger = '', args = [], options = {}) {
    return new LucidQueryBuilderTask(queryBuilder, trigger, args, options)
  }

  /**
   * Runs one task through a fresh default chain.
   *
   * @param {LucidQueryBuilderTask} task
   * @return {Promise<*>}
   */
  execute (task) {
    return this.chain().execute(task)
  }

  /**
   * Runs `callback(trx)` in a transaction the cache journal watches: reads
   * cached inside it are forgotten if it rolls back.
   *
   * @param {Function} callback
   * @param {String} [connection]
   * @return {Promise<*>}
   */
  async transaction (callback, connection = null) {
    const db = connection ? this.Database.connection(connection) : this.Database.connection()
    const trx = await db.beginTransaction()

    this.journal.watch(trx)

    try {
      const result = await callback(trx)
      await trx.commit()
      return result
    } catch (error) {
      if (!trx.isCompleted()) {
        await trx.rollback(error)
      }

      await this.journal.rolledBack(trx.client)
      throw error
    }
  }

  /**
   * Lets the cache journal watch a transaction you manage yourself.
   *
   * @param {Object} trx
   * @param {Object} [parentTrx]
   * @return {Boolean}
   */
  watch (trx, parentTrx = null) {
    return this.journal.watch(trx, parentTrx)
  }

  /**
   * @param {Function} Model
   * @return {void}
   */
  registerModel (Model) {
    ResultCodec.registerModel(Model)
  }

  /**
   * @param {String} [connection]
   * @return {IdempotencyKeyStore}
   */
  idempotencyStore (connection = null) {
    return IdempotencyKeyStore.forConnection(this.Database, connection)
  }
}

module.exports = Groquel
