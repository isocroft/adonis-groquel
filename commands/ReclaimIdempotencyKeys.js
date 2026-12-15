'use strict'

/**
 * adonis-groquel
 *
 * @license GPL-3.0-only
 * @copyright Ifeora Okechukwu <isocroft@gmail.com>
 */

const { Command } = require('@adonisjs/ace')
const { ioc } = require('@adonisjs/fold')

/**
 * Resolves idempotency records nobody came back for.
 *
 *   adonis groquel:idempotency:reclaim
 *   adonis groquel:idempotency:reclaim --grace=60000 --completed-older-than=48
 *
 * @INFO: Deletes in-progress records whose deadline passed (plus an optional
 *        grace period). With --completed-older-than=<hours> it also deletes
 *        completed records older than that. Run it on a schedule (cron).
 *
 * @class ReclaimIdempotencyKeys
 */
class ReclaimIdempotencyKeys extends Command {
  static get signature () {
    return `
    groquel:idempotency:reclaim
    { --connection=@value: Database connection that holds the idempotency table }
    { --grace=@value: Extra milliseconds to wait past a record's deadline }
    { --completed-older-than=@value: Also delete completed records older than this many hours }
    `
  }

  static get description () {
    return 'Delete abandoned (and optionally old completed) Groquel idempotency records'
  }

  /**
   * @param {Object} args
   * @param {Object} options
   * @return {Promise<void>}
   */
  async handle (args, options) {
    const IdempotencyKeyStore = require('../src/Idempotency/IdempotencyKeyStore')
    const Config = ioc.use('Adonis/Src/Config')
    const Database = ioc.use('Adonis/Src/Database')

    try {
      const store = IdempotencyKeyStore.forConnection(
        Database,
        options.connection || Config.get('groquel.http.connection') || null
      )

      const abandoned = await store.purgeAbandoned(Number(options.grace) || 0)
      this.info(`Deleted ${abandoned} abandoned idempotency record(s).`)

      const hours = options.completedOlderThan

      if (hours !== undefined && hours !== null && hours !== '') {
        const before = new Date(Date.now() - Math.max(0, Number(hours)) * 3600 * 1000)
        const completed = await store.purgeCompletedBefore(before)
        this.info(`Deleted ${completed} completed idempotency record(s) older than ${hours} hour(s).`)
      }
    } finally {
      Database.close()
    }
  }
}

module.exports = ReclaimIdempotencyKeys
