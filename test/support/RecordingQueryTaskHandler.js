'use strict'

/**
 * adonis-groquel
 *
 * @license GPL-3.0-only
 * @copyright Ifeora Okechukwu <isocroft@gmail.com>
 */

const StorageQueryTaskHandler = require('../../src/QueryHandlers/StorageQueryTaskHandler')

const SKIP = Symbol('skip')

/**
 * @INFO: Configurable handler that writes every hook call to a shared journal,
 *        e.g. "cache:begin", to observe the chain-of-responsibility flow.
 */
class RecordingQueryTaskHandler extends StorageQueryTaskHandler {
  /**
   * @param {String} name
   * @param {String[]} journal
   * @param {*} [answer]  a value, SKIP, or an Error to throw
   * @param {Object} [options]  { alternate: Function, refuseMigration: Boolean }
   */
  constructor (name, journal, answer = SKIP, options = {}) {
    super(`${name}: skip`)
    this.name = name
    this.journal = journal
    this.answer = answer
    this.options = options
  }

  migrateQueryTask (task) {
    if (this.options.refuseMigration) {
      this.journal.push(`${this.name}:refuse`)
      this.skipHandlerProcessing()
    }

    return task
  }

  async beginProcessing () {
    this.journal.push(`${this.name}:begin`)

    if (this.answer === SKIP) {
      this.skipHandlerProcessing()
    }

    if (this.answer instanceof Error) {
      throw this.answer
    }

    return this.answer
  }

  async finalizeProcessing (task, result) {
    this.journal.push(`${this.name}:finalize(${JSON.stringify(result)})`)
  }

  async finalizeProcessingWithError (task, error) {
    this.journal.push(`${this.name}:error(${error.message})`)
  }

  async alternateProcessing () {
    this.journal.push(`${this.name}:alternate`)

    if (!this.options.alternate) {
      throw new Error(`${this.name} has no alternative`)
    }

    return this.options.alternate()
  }
}

RecordingQueryTaskHandler.SKIP = SKIP

module.exports = RecordingQueryTaskHandler
