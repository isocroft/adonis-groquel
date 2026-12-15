'use strict'

/**
 * adonis-groquel
 *
 * @license GPL-3.0-only
 * @copyright Ifeora Okechukwu <isocroft@gmail.com>
 */

/**
 * Payload of the rollback notification for a repository batch.
 *
 * @INFO: The original error is still thrown to the caller of
 *        executeAllAndReturnResults(); this only reports what happened. It is
 *        passed to listeners registered with `onTransactionRollback()` and
 *        fired through Adonis' Event provider as
 *        `QueryTransactionRolledBack.EVENT` ("groquel::transaction.rolledBack").
 *
 * @class QueryTransactionRolledBack
 */
class QueryTransactionRolledBack {
  /**
   * @param {String} connectionName
   * @param {String[]} invalidatedCacheKeys  cache entries built from rolled-back data
   * @param {String[]} queryKeys  query keys of the tasks in the failed batch
   * @param {Error} reason
   */
  constructor (connectionName, invalidatedCacheKeys, queryKeys, reason) {
    this.connectionName = connectionName
    this.invalidatedCacheKeys = invalidatedCacheKeys
    this.queryKeys = queryKeys
    this.reason = reason
    Object.freeze(this)
  }
}

QueryTransactionRolledBack.EVENT = 'groquel::transaction.rolledBack'

module.exports = QueryTransactionRolledBack
