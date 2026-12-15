'use strict'

/**
 * adonis-groquel
 *
 * @license GPL-3.0-only
 * @copyright Ifeora Okechukwu <isocroft@gmail.com>
 */

/**
 * The "I can't answer, ask the next handler" signal.
 *
 * @INFO: The PHP package recognises its skip signal by comparing exception
 *        messages. Here the signal is its own error class that remembers which
 *        handler raised it, so a downstream error that happens to share the
 *        message is never mistaken for a skip.
 *
 * @class StorageQueryTaskSkipSignal
 */
class StorageQueryTaskSkipSignal extends Error {
  /**
   * @param {String} message
   * @param {Object} handler  the handler that skipped
   */
  constructor (message, handler) {
    super(message)
    this.name = 'StorageQueryTaskSkipSignal'
    this.handler = handler
  }
}

module.exports = StorageQueryTaskSkipSignal
