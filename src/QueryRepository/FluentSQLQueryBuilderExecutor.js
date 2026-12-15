'use strict'

/**
 * adonis-groquel
 *
 * @license GPL-3.0-only
 * @copyright Ifeora Okechukwu <isocroft@gmail.com>
 */

const LucidQueryBuilderTask = require('../QueryHandlerTasks/LucidQueryBuilderTask')
const QueryTransactionRolledBack = require('../Events/QueryTransactionRolledBack')
const { iocUse, config } = require('../Support/helpers')

/**
 * Records query tasks and runs them as one batch inside one transaction
 * (port of the PHP `FluentSQLQueryBuilderExecutor`).
 *
 * @INFO: Laravel queries join the open transaction of their connection
 *        automatically; knex queries only join a transaction through
 *        `.transacting(trx)`. The executor therefore opens the batch
 *        transaction itself and hands it to every task (useTransaction()).
 *
 * @class FluentSQLQueryBuilderExecutor
 */
class FluentSQLQueryBuilderExecutor {
  /**
   * @param {Object} queryManager  StorageQueryTaskHandlersManager
   * @param {Object} [options]
   * @param {Object} [options.Database]  `use('Database')`
   * @param {String} [options.connection]  connection for the batch transaction ('' = default)
   * @param {Object} [options.journal]  TransactionCacheJournal
   */
  constructor (queryManager, options = {}) {
    this.queryBuilderTasks = []
    this.queryManager = queryManager
    this.Database = options.Database || null
    this.connectionName = options.connection || ''
    this.journal = options.journal || null
    this.rollbackListeners = []
  }

  /**
   * @param {Function} listener  called with a QueryTransactionRolledBack
   * @return {void}
   */
  addRollbackListener (listener) {
    if (typeof listener !== 'function') {
      throw new TypeError('A rollback listener must be a function')
    }

    this.rollbackListeners.push(listener)
  }

  /**
   * @param {Object} newRootHandler
   * @return {void}
   */
  setNewRootHandler (newRootHandler) {
    this.queryBuilderTasks = []
    this.queryManager.swapRootHandler(newRootHandler)
  }

  /**
   * Records a task (run later by extractExecutorResults()).
   *
   * @param {Object|Function} queryBuilder
   * @param {String} trigger
   * @param {Array} [args]
   * @return {LucidQueryBuilderTask}
   */
  recordExecutorBuilderTask (queryBuilder, trigger, args = []) {
    const task = new LucidQueryBuilderTask(queryBuilder, trigger, args)
    this.queryBuilderTasks.push(task)
    return task
  }

  /**
   * Records a task and runs it through the chain immediately (no batch transaction).
   *
   * @param {Object|Function} queryBuilder
   * @param {String} trigger
   * @param {Array} [args]
   * @return {Promise<*>}
   */
  async runExecutorBuildTask (queryBuilder, trigger, args = []) {
    const task = this.recordExecutorBuilderTask(queryBuilder, trigger, args)
    const result = await this.queryManager.execute(task)
    task.setAsCompletelyExecuted()
    return result
  }

  /**
   * @return {String}
   */
  getLastExecutedSQLQueryAsString () {
    for (let index = this.queryBuilderTasks.length - 1; index >= 0; index--) {
      if (this.queryBuilderTasks[index].isExecuted()) {
        return this.queryBuilderTasks[index].getQueryBuilderSqlString()
      }
    }

    return ''
  }

  /**
   * @return {Object} Adonis Database connection
   * @private
   */
  _connection () {
    const Database = this.Database || iocUse('Adonis/Src/Database')

    if (!Database) {
      throw new Error('The repository needs Adonis/Src/Database (Lucid) to run a batch')
    }

    return this.connectionName ? Database.connection(this.connectionName) : Database.connection()
  }

  /**
   * Runs every pending task in one transaction.
   *
   * @return {Promise<Object>}  results keyed by explicit query key, or by cache key when none was set
   */
  async extractExecutorResults () {
    const pending = this.queryBuilderTasks.filter((task) => !task.isExecuted())
    const queryKeys = pending.map((task) => task.getQueryKey())
    const trx = await this._connection().beginTransaction()

    if (this.journal) {
      this.journal.watch(trx)
    }

    try {
      const results = {}

      for (const task of pending) {
        this._assertCanRunInTransaction(task)
        task.useTransaction(trx)
        task.setPreviousResults(Object.assign({}, results))

        const resultKey = task.hasExplicitQueryKey() ? task.getQueryKey() : task.getQueryCacheKey()

        results[resultKey] = await this.queryManager.execute(task)
        task.setAsCompletelyExecuted()
      }

      await trx.commit()

      return results
    } catch (error) {
      if (!trx.isCompleted()) {
        await trx.rollback(error)
      }

      await this._reportRollback(trx, queryKeys, error)

      throw error
    } finally {
      /*
       * @HINT: Keep only the last executed task (for getLastExecutedSQLQueryAsString());
       *        repositories are often singletons, so the list must not grow.
       */
      const last = this.queryBuilderTasks[this.queryBuilderTasks.length - 1]
      this.queryBuilderTasks = last && last.isExecuted() ? [last] : []
    }
  }

  /**
   * Fails fast instead of deadlocking on eager loads in a single-connection pool.
   *
   * @NOTE: Lucid v4 runs eager-load queries (`with()`) on the plain connection;
   *        it can't pass a transaction to them. Inside a batch they therefore
   *        run outside the batch transaction (reading committed data), and on a
   *        pool with one connection (SQLite) they would wait forever for the
   *        connection the transaction holds.
   *
   * @param {LucidQueryBuilderTask} task
   * @return {void}
   * @private
   */
  _assertCanRunInTransaction (task) {
    const builder = task.getQueryBuilder()
    const eagerLoads = builder && builder._eagerLoads ? Object.keys(builder._eagerLoads) : []
    const client = task.getKnexClient()
    const pool = client && client.pool

    if (eagerLoads.length > 0 && pool && pool.max === 1) {
      throw new Error(
        `Query task='${task.getQueryKey()}' eager-loads (${eagerLoads.join(', ')}) inside a repository batch on a ` +
        'single-connection pool. Lucid v4 runs eager loads outside the batch transaction, which would deadlock here; ' +
        'run this read outside executeAllAndReturnResults() (e.g. Groquel.execute(task)).'
      )
    }
  }

  /**
   * Forgets cache entries built from the rolled-back data, then notifies.
   *
   * @param {Object} trx
   * @param {String[]} queryKeys
   * @param {Error} error
   * @return {Promise<void>}
   * @private
   */
  async _reportRollback (trx, queryKeys, error) {
    let invalidated = []

    if (this.journal) {
      /* @NOTE: a no-op when the journal's own rollback listener got there first. */
      await this.journal.rolledBack(trx.client)
      invalidated = this.journal.takeInvalidatedKeys(trx.client)
    }

    const event = new QueryTransactionRolledBack(
      this.connectionName || config('database.connection', 'default'),
      invalidated,
      queryKeys,
      error
    )

    const Event = iocUse('Adonis/Src/Event')

    if (Event && typeof Event.fire === 'function') {
      Event.fire(QueryTransactionRolledBack.EVENT, event)
    }

    for (const listener of this.rollbackListeners) {
      await listener(event)
    }
  }
}

module.exports = FluentSQLQueryBuilderExecutor
