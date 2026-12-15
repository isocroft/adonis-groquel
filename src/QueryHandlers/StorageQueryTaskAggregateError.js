'use strict'

/**
 * adonis-groquel
 *
 * @license GPL-3.0-only
 * @copyright Ifeora Okechukwu <isocroft@gmail.com>
 */

/**
 * Thrown when a handler's alternateProcessing() fails after the handler had
 * already failed (or skipped with nobody after it to answer).
 *
 * @INFO: Port of `StorageQueryTaskAggregateException`. `cause` is the original
 *        processing error; `errors` holds both, alternate failure first.
 *
 * @class StorageQueryTaskAggregateError
 */
class StorageQueryTaskAggregateError extends Error {
  /**
   * @param {Error} alternateError
   * @param {Error} processingError
   */
  constructor (alternateError, processingError) {
    super(`alternateProcessing() failed: ${alternateError.message}`)
    this.name = 'StorageQueryTaskAggregateError'
    this.cause = processingError
    this.errors = [alternateError, processingError]
  }

  /**
   * @return {Error[]}
   */
  getErrors () {
    return this.errors
  }
}

module.exports = StorageQueryTaskAggregateError
