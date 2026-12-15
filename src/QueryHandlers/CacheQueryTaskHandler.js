'use strict'

/**
 * adonis-groquel
 *
 * @license GPL-3.0-only
 * @copyright Ifeora Okechukwu <isocroft@gmail.com>
 */

const StorageQueryTaskHandler = require('./StorageQueryTaskHandler')
const LucidQueryBuilderTask = require('../QueryHandlerTasks/LucidQueryBuilderTask')
const ResultCodec = require('../Idempotency/ResultCodec')
const { config } = require('../Support/helpers')

const TABLE_VERSION_PREFIX = 'groquel:table-version:'

/**
 * Read-through cache for query tasks (port of the PHP `CacheQueryTaskHandler`).
 *
 * @INFO: Invalidation uses a per-table "version" counter that is part of every
 *        cache key. A write bumps the versions of its tables, which orphans
 *        every cached read of them at once on any store (old entries expire by
 *        TTL); no key scanning is needed.
 *
 *        query:<sha256>|posts@v3                             one table
 *        query:<sha256>|posts@default:comments=v1,default:posts=v3   several
 *        query:<sha256>|@default:orders=v2,default:users=v7          a callback
 *
 * Values are stored through ResultCodec, so a cache hit returns Lucid models
 * and serializers, not plain objects.
 *
 * @class CacheQueryTaskHandler
 */
class CacheQueryTaskHandler extends StorageQueryTaskHandler {
  /**
   * @param {Object} store  cache store (MemoryStore, RedisStore, or the same contract)
   * @param {Object} journal  TransactionCacheJournal
   * @param {String} [skipHandlerErrorMessage]
   */
  constructor (store, journal, skipHandlerErrorMessage = 'cache: skip') {
    super(skipHandlerErrorMessage)

    if (!store || typeof store.get !== 'function') {
      throw new TypeError('CacheQueryTaskHandler needs a cache store')
    }

    this.store = store
    this.journal = journal || null

    /*
     * @HINT: A failed cache write must not stop a database read (down the
     *        chain) from returning its result.
     */
    this.keepResultOnFinalizeError = true
  }

  /**
   * @param {String} connection
   * @return {String}
   * @private
   */
  _resolveConnection (connection) {
    return connection || config('database.connection', 'default')
  }

  /**
   * @param {LucidQueryBuilderTask} queryTask
   * @param {Boolean} includeJoins
   * @return {Array<{connection: String, table: String}>}
   * @private
   */
  _dependencies (queryTask, includeJoins = true) {
    return queryTask.getDependentTables(includeJoins).map((dependency) => ({
      connection: this._resolveConnection(dependency.connection),
      table: dependency.table
    }))
  }

  /**
   * @param {{connection: String, table: String}} dependency
   * @return {String}
   * @private
   */
  _tableVersionKey (dependency) {
    return `${TABLE_VERSION_PREFIX}${dependency.connection}:${dependency.table}`
  }

  /**
   * @param {{connection: String, table: String}} dependency
   * @return {Promise<Number>}
   * @private
   */
  async _currentTableVersion (dependency) {
    return Number(await this.store.get(this._tableVersionKey(dependency))) || 0
  }

  /**
   * @param {LucidQueryBuilderTask} queryTask
   * @return {Promise<String>}
   * @private
   */
  async _versionedCacheKey (queryTask) {
    const dependencies = this._dependencies(queryTask)

    if (dependencies.length === 0) {
      return `${queryTask.getQueryCacheKey()}@v0`
    }

    if (dependencies.length === 1 && dependencies[0].table === queryTask.getQueryBuilderTableName()) {
      return `${queryTask.getQueryCacheKey()}@v${await this._currentTableVersion(dependencies[0])}`
    }

    const versions = await Promise.all(dependencies.map(async (dependency) =>
      `${dependency.connection}:${dependency.table}=v${await this._currentTableVersion(dependency)}`
    ))

    return `${queryTask.getQueryCacheKey()}@${versions.join(',')}`
  }

  /**
   * Invalidates every cached read of the tables a write touches: its own table
   * plus any declared with `setQueryKey(key, tables)`.
   *
   * @NOTE: Joined tables are not bumped; a write only changes its own table.
   *
   * @param {LucidQueryBuilderTask} queryTask
   * @return {Promise<void>}
   * @private
   */
  async _bumpTableVersions (queryTask) {
    for (const dependency of this._dependencies(queryTask, false)) {
      const versionKey = this._tableVersionKey(dependency)

      await this.store.add(versionKey, '0')
      await this.store.increment(versionKey)
    }
  }

  /**
   * @param {Object} queryTask
   * @return {Object}
   */
  migrateQueryTask (queryTask) {
    if (queryTask instanceof LucidQueryBuilderTask) {
      return queryTask
    }

    this.skipHandlerProcessing()
  }

  /**
   * @param {LucidQueryBuilderTask} queryTask
   * @return {Promise<*>}
   */
  async beginProcessing (queryTask) {
    if (!queryTask.isCacheable()) {
      this.skipHandlerProcessing()
    }

    const cached = await this.store.get(await this._versionedCacheKey(queryTask))

    if (cached !== null && cached !== undefined) {
      return ResultCodec.decode(cached)
    }

    this.skipHandlerProcessing()
  }

  /**
   * @param {LucidQueryBuilderTask} queryTask
   * @param {*} result
   * @return {Promise<void>}
   */
  async finalizeProcessing (queryTask, result) {
    if (queryTask.isWrite()) {
      await this._bumpTableVersions(queryTask)

      /*
       * @HINT: Inside a transaction, another request can still read the OLD
       *        committed rows and cache them under the new version before we
       *        commit. Bump once more after commit to evict those.
       */
      if (queryTask.isTransacting() && this.journal) {
        this.journal.afterCommit(queryTask.getKnexClient(), () => this._bumpTableVersions(queryTask))
      }

      return
    }

    if (!queryTask.isCacheable() || result === null || result === undefined) {
      return
    }

    /*
     * @HINT: A read inside a transaction may include uncommitted writes. It is
     *        cached only when the journal watches that transaction (so the
     *        entry can be forgotten on rollback); otherwise it is not cached.
     */
    const client = queryTask.getKnexClient()

    if (queryTask.isTransacting() && !(this.journal && this.journal.isWatched(client))) {
      return
    }

    const cacheKey = await this._versionedCacheKey(queryTask)

    if (await this.store.has(cacheKey)) {
      return
    }

    await this.store.put(cacheKey, ResultCodec.encode(result), config('groquel.handler.cache.ttl', 2300))

    if (queryTask.isTransacting()) {
      this.journal.recordCachedRead(client, cacheKey)
    }
  }

  /**
   * The cache is an optimisation: record a failed cache write and let the
   * original error propagate unchanged.
   *
   * @param {Object} queryTask
   * @param {Error} error
   * @return {Promise<void>}
   */
  async finalizeProcessingWithError (queryTask, error) {
    if (String(error.message).startsWith('finalizeProcessing() failed') && error.cause) {
      process.emitWarning(
        `Groquel cache handler: query task='${queryTask.getQueryKey()}' → ${error.message} (${error.cause.message})`,
        'GroquelWarning'
      )
    }
  }

  /**
   * @param {Object} queryTask
   * @return {Promise<*>}
   */
  async alternateProcessing (queryTask) {
    throw new Error(`Cache query task='${queryTask.getQueryKey()}' failed; reason: cache miss and no next handler to fall back to`)
  }
}

CacheQueryTaskHandler.TABLE_VERSION_PREFIX = TABLE_VERSION_PREFIX

module.exports = CacheQueryTaskHandler
