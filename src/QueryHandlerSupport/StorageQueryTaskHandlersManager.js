'use strict'

/**
 * adonis-groquel
 *
 * @license GPL-3.0-only
 * @copyright Ifeora Okechukwu <isocroft@gmail.com>
 */

const StorageQueryTaskHandler = require('../QueryHandlers/StorageQueryTaskHandler')

/**
 * Links handlers into a chain and runs tasks from its root.
 *
 * @NOTE: Handlers are linked by changing them (setNextHandler()), so give each
 *        manager its own handler instances. `Groquel.handlers()` (and the
 *        `Adonis/Addons/Groquel/HandlersList` binding) returns fresh ones.
 *
 * @class StorageQueryTaskHandlersManager
 */
class StorageQueryTaskHandlersManager {
  /**
   * @param {Array<StorageQueryTaskHandler|null>} storageQueryHandlers  null entries are ignored
   */
  constructor (storageQueryHandlers = []) {
    if (!Array.isArray(storageQueryHandlers)) {
      throw new Error('Cannot proceed: storage query task handlers must be given as an array')
    }

    const handlers = storageQueryHandlers.filter((handler) => handler !== null && handler !== undefined)

    if (handlers.length === 0) {
      throw new Error('Cannot proceed: No storage query task handlers found')
    }

    handlers.forEach((handler, index) => {
      if (!(handler instanceof StorageQueryTaskHandler)) {
        throw new Error(`Cannot proceed: item at index ${index} is not a handler`)
      }
    })

    if (new Set(handlers).size !== handlers.length) {
      throw new Error('Cannot proceed: the same handler instance was given more than once')
    }

    for (let index = 0; index < handlers.length - 1; index++) {
      handlers[index].setNextHandler(handlers[index + 1])
    }

    handlers[handlers.length - 1].setNextHandler(null)

    this.rootHandler = handlers[0]
  }

  /**
   * Whether `handler` is already somewhere in the chain.
   *
   * @param {StorageQueryTaskHandler} handler
   * @return {Boolean}
   */
  hasHandler (handler) {
    let current = this.rootHandler

    while (current !== null) {
      if (current === handler) {
        return true
      }
      current = current.getNextHandler()
    }

    return false
  }

  /**
   * Puts a new handler in front of the chain.
   *
   * @param {StorageQueryTaskHandler} newRootHandler
   * @return {void}
   */
  swapRootHandler (newRootHandler) {
    if (!(newRootHandler instanceof StorageQueryTaskHandler)) {
      throw new Error('Cannot swap root handler: object provided is not a handler')
    }

    if (this.hasHandler(newRootHandler)) {
      throw new Error('A handler already in the chain cannot become root')
    }

    newRootHandler.setNextHandler(this.rootHandler)
    this.rootHandler = newRootHandler
  }

  /**
   * @param {Object} queryTask
   * @return {Promise<*>}
   */
  execute (queryTask) {
    return this.rootHandler.handle(queryTask)
  }
}

module.exports = StorageQueryTaskHandlersManager
