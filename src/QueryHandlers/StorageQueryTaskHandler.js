'use strict'

/**
 * adonis-groquel
 *
 * @license GPL-3.0-only
 * @copyright Ifeora Okechukwu <isocroft@gmail.com>
 */

const StorageQueryTask = require('./Contracts/StorageQueryTask')
const StorageQueryTaskSkipSignal = require('./StorageQueryTaskSkipSignal')
const StorageQueryTaskAggregateError = require('./StorageQueryTaskAggregateError')

const DEFAULT_SKIP_HANDLER_MESSAGE = 'storage query task handler skipped processing'

/**
 * Base class of every handler in the chain (port of the PHP
 * `StorageQueryTaskHandler`).
 *
 * Lifecycle of `handle(task)`, the same for every handler:
 *
 * 1. migrateQueryTask() adapts the task, or skips; a handler that skips
 *    here is bypassed completely.
 * 2. beginProcessing() answers, or calls skipHandlerProcessing() so the
 *    next handler gets the task.
 * 3. finalizeProcessing() runs with the result, even when a handler further
 *    down produced it (this is how the cache stores database results).
 * 4. On failure finalizeProcessingWithError() runs; if this handler skipped
 *    and nobody after it could answer, alternateProcessing() gets a last try.
 *
 * Handler contract:
 *
 * - finalizeProcessingWithError() observes a failure (log, metrics, clean up).
 *   `handle()` re-throws the original error, or runs alternateProcessing(),
 *   after it returns.
 *
 * @NOTE: Throwing from finalizeProcessingWithError() REPLACES the original
 *        error and SKIPS alternateProcessing() for this handler. Only throw
 *        there to stop the fallback, and pass the original as `cause`.
 *
 * @class StorageQueryTaskHandler
 */
class StorageQueryTaskHandler {
  /**
   * @param {String} [skipHandlerErrorMessage]
   */
  constructor (skipHandlerErrorMessage = '') {
    if (new.target === StorageQueryTaskHandler) {
      throw new TypeError('StorageQueryTaskHandler is abstract; extend it')
    }

    this.message = skipHandlerErrorMessage || DEFAULT_SKIP_HANDLER_MESSAGE
    this.nextHandler = null

    /**
     * @HINT: When true, a failing finalizeProcessing() is reported to
     *        finalizeProcessingWithError() but the result is still returned.
     */
    this.keepResultOnFinalizeError = false
  }

  /**
   * Links the next handler; `null` ends the chain.
   *
   * @param {StorageQueryTaskHandler|null} handler
   * @return {void}
   */
  setNextHandler (handler) {
    if (handler === this) {
      throw new Error('Cannot set next handler as a handler cannot be its own next handler')
    }

    if (handler !== null && !(handler instanceof StorageQueryTaskHandler)) {
      throw new Error('Cannot set next handler as object provided is not a handler')
    }

    this.nextHandler = handler
  }

  /**
   * @return {StorageQueryTaskHandler|null}
   */
  getNextHandler () {
    return this.nextHandler
  }

  /**
   * Passes the task to the next handler (or, at the end of the chain,
   * throws so alternateProcessing() can run).
   *
   * @param {Error} [error]  thrown instead of the signal when this is the last handler
   * @throws {StorageQueryTaskSkipSignal|Error}
   */
  skipHandlerProcessing (error = null) {
    if (this.nextHandler === null && error) {
      throw error
    }

    throw new StorageQueryTaskSkipSignal(this.message, this)
  }

  /**
   * Adapts the task for this handler. Override to reject unsupported tasks
   * with skipHandlerProcessing().
   *
   * @param {Object} queryTask
   * @return {Object}
   */
  migrateQueryTask (queryTask) {
    return queryTask
  }

  /* eslint-disable no-unused-vars */

  /**
   * @param {Object} queryTask
   * @return {Promise<*>}
   */
  async beginProcessing (queryTask) {
    throw new Error(`${this.constructor.name} must implement beginProcessing()`)
  }

  /**
   * @param {Object} queryTask
   * @param {*} result
   * @return {Promise<void>}
   */
  async finalizeProcessing (queryTask, result) {
    throw new Error(`${this.constructor.name} must implement finalizeProcessing()`)
  }

  /**
   * @param {Object} queryTask
   * @param {Error} error
   * @return {Promise<void>}
   */
  async finalizeProcessingWithError (queryTask, error) {
    throw new Error(`${this.constructor.name} must implement finalizeProcessingWithError()`)
  }

  /**
   * @param {Object} queryTask
   * @return {Promise<*>}
   */
  async alternateProcessing (queryTask) {
    throw new Error(`${this.constructor.name} must implement alternateProcessing()`)
  }

  /* eslint-enable no-unused-vars */

  /**
   * Whether `error` is THIS handler's skip signal.
   *
   * @param {*} error
   * @return {Boolean}
   */
  isOwnSkipSignal (error) {
    return error instanceof StorageQueryTaskSkipSignal && error.handler === this
  }

  /**
   * Runs the task through this handler (and, on a skip, the rest of the chain).
   *
   * @param {Object} queryTask
   * @return {Promise<*>}
   */
  async handle (queryTask) {
    if (!StorageQueryTask.isImplementedBy(queryTask)) {
      throw new TypeError('The query task does not implement the StorageQueryTask contract')
    }

    let migratedQueryTask

    try {
      migratedQueryTask = await this.migrateQueryTask(queryTask)
    } catch (migrationError) {
      if (this.isOwnSkipSignal(migrationError) && this.nextHandler !== null) {
        return this.nextHandler.handle(queryTask)
      }

      throw migrationError
    }

    let result = null
    let processingError = null
    let hasError = false
    let isNextHandlerError = false

    try {
      result = await this.beginProcessing(migratedQueryTask)
    } catch (error) {
      hasError = true
      processingError = error

      if (this.isOwnSkipSignal(error) && this.nextHandler !== null) {
        try {
          result = await this.nextHandler.handle(queryTask)
          hasError = false
          processingError = null
        } catch (nextHandlerError) {
          processingError = nextHandlerError
          isNextHandlerError = true
        }
      }
    }

    if (!hasError) {
      try {
        await this.finalizeProcessing(migratedQueryTask, result)
      } catch (finalizeError) {
        if (this.keepResultOnFinalizeError !== true) {
          throw finalizeError
        }

        await this._recordFinalizeError(migratedQueryTask, finalizeError)
      }

      return result
    }

    await this.finalizeProcessingWithError(migratedQueryTask, processingError)

    if (!isNextHandlerError && this.isOwnSkipSignal(processingError)) {
      try {
        return await this.alternateProcessing(migratedQueryTask)
      } catch (alternateError) {
        throw new StorageQueryTaskAggregateError(alternateError, processingError)
      }
    }

    throw processingError
  }

  /**
   * @param {Object} queryTask
   * @param {Error} finalizeError
   * @return {Promise<void>}
   *
   * @private
   */
  async _recordFinalizeError (queryTask, finalizeError) {
    const finalizeFailure = new Error('finalizeProcessing() failed; the result was still returned')
    finalizeFailure.cause = finalizeError

    try {
      await this.finalizeProcessingWithError(queryTask, finalizeFailure)
    } catch (recordingError) {
      process.emitWarning(
        `finalizeProcessingWithError() failed while recording a finalizeProcessing() error: ${recordingError.message}`,
        'GroquelWarning'
      )
    }
  }
}

StorageQueryTaskHandler.DEFAULT_SKIP_HANDLER_MESSAGE = DEFAULT_SKIP_HANDLER_MESSAGE

module.exports = StorageQueryTaskHandler
