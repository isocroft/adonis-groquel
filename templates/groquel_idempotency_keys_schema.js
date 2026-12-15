'use strict'

/** @type {import('@adonisjs/lucid/src/Schema')} */
const Schema = use('Schema')
const Config = use('Config')

/**
 * @INFO: Table used by Groquel's idempotent writes and its HTTP middleware.
 *        Same schema as laravel-groquel (`reconcilation_wait_until` keeps
 *        its spelling).
 */
class GroquelIdempotencyKeysSchema extends Schema {
  get tableName () {
    return Config.get('groquel.tasks.idempotencyKeysTableName', 'groquel_idempotency_keys')
  }

  up () {
    this.create(this.tableName, (table) => {
      table.string('idempotency_key', 255).notNullable()
      table.string('scope', 255).notNullable()
      table.string('request_hash', 64).notNullable()
      table.string('reconcilation_wait_until', 13).notNullable()
      table.text('response', 'longtext').nullable()
      table.integer('response_status_code').unsigned().nullable()
      table.text('response_headers').nullable()
      table.string('response_class', 255).nullable()
      table.text('response_body', 'longtext').nullable()
      table.timestamp('created_at').defaultTo(this.fn.now())
      table.timestamp('completed_at').nullable()

      /* @HINT: the composite key is what makes the reservation insert race-safe. */
      table.primary(['idempotency_key', 'scope'])
      table.index(['completed_at', 'reconcilation_wait_until'], 'groquel_idempotency_keys_state_index')
    })
  }

  down () {
    this.drop(this.tableName)
  }
}

module.exports = GroquelIdempotencyKeysSchema
