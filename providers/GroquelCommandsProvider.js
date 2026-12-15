'use strict'

/**
 * adonis-groquel
 *
 * @license GPL-3.0-only
 * @copyright Ifeora Okechukwu <isocroft@gmail.com>
 */

const { ServiceProvider } = require('@adonisjs/fold')

/**
 * Registers Groquel's ace commands (add it to `aceProviders` in start/app.js).
 *
 * @class GroquelCommandsProvider
 */
class GroquelCommandsProvider extends ServiceProvider {
  /**
   * @return {void}
   */
  register () {
    this.app.bind('Adonis/Commands/Groquel:IdempotencyReclaim', () => require('../commands/ReclaimIdempotencyKeys'))
  }

  /**
   * @return {void}
   */
  boot () {
    const ace = require('@adonisjs/ace')
    ace.addCommand('Adonis/Commands/Groquel:IdempotencyReclaim')
  }
}

module.exports = GroquelCommandsProvider
