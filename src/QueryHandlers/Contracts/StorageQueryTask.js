'use strict'

/**
 * adonis-groquel
 *
 * @license GPL-3.0-only
 * @copyright Ifeora Okechukwu <isocroft@gmail.com>
 */

/**
 * The methods every query task must provide (port of the PHP `StorageQueryTask`
 * interface). JavaScript has no interfaces, so handlers check tasks with
 * `StorageQueryTask.isImplementedBy(task)`.
 *
 * @NOTE: Methods (all synchronous except getQueryTaskResult):
 *
 *   getQueryKey(): string
 *   setQueryKey(key, tables = []): void
 *   hasExplicitQueryKey(): boolean
 *   getIdempotencyKey(): string|null
 *   getIdempotencyTableName(): string|null
 *   setIdempotencyKey(key, request): void
 *   isExecuted(): boolean
 *   isRead(): boolean
 *   isWrite(): boolean
 *   isCacheable(): boolean
 *   getQueryCacheKey(): string
 *   setAsCompletelyExecuted(): void
 *   getQueryTaskResult(): Promise<any>
 */
const METHODS = [
  'getQueryKey',
  'setQueryKey',
  'hasExplicitQueryKey',
  'getIdempotencyKey',
  'getIdempotencyTableName',
  'setIdempotencyKey',
  'isExecuted',
  'isRead',
  'isWrite',
  'isCacheable',
  'getQueryCacheKey',
  'setAsCompletelyExecuted',
  'getQueryTaskResult'
]

class StorageQueryTask {
  /**
   * @param {*} task
   * @return {Boolean}
   */
  static isImplementedBy (task) {
    return task !== null &&
      typeof task === 'object' &&
      METHODS.every((method) => typeof task[method] === 'function')
  }

  /**
   * @return {String[]}
   */
  static get methods () {
    return METHODS.slice()
  }
}

module.exports = StorageQueryTask
