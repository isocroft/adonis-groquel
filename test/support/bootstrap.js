'use strict'

/**
 * adonis-groquel
 *
 * @license GPL-3.0-only
 * @copyright Ifeora Okechukwu <isocroft@gmail.com>
 */

/**
 * @INFO: Boots only what Groquel needs, the way an Adonis app's providers
 *        would: Config, Lucid's Database (SQLite in memory, or PostgreSQL with
 *        GROQUEL_TEST_DB=pg), Schema, a fake Event provider, and Groquel's
 *        own provider.
 */

const { ioc } = require('@adonisjs/fold')
const { Config } = require('@adonisjs/sink')

require('@adonisjs/lucid/lib/iocResolver').setFold(require('@adonisjs/fold'))

global.use = (namespace) => ioc.use(namespace)

const DIALECT = process.env.GROQUEL_TEST_DB === 'pg' ? 'pg' : 'sqlite'

/**
 * @param {Object} [overrides]  merged into the `groquel` config
 * @return {Object} { Config, Database, Groquel, events }
 */
function boot (overrides = {}) {
  const config = new Config()

  config.set('database', {
    connection: DIALECT,
    sqlite: {
      client: 'sqlite3',
      connection: { filename: ':memory:' },
      useNullAsDefault: true,
      pool: { min: 1, max: 1 }
    },
    pg: {
      client: 'pg',
      connection: {
        host: process.env.PG_HOST || '127.0.0.1',
        port: Number(process.env.PG_PORT || 54329),
        user: process.env.PG_USER || 'postgres',
        password: process.env.PG_PASSWORD || '',
        database: process.env.PG_DATABASE || 'groquel_test'
      }
    }
  })

  config.set('groquel', Object.assign({
    handler: { cache: { driver: 'memory', ttl: 2300, prefix: 'groquel:' } },
    tasks: { idempotencyKeysTableName: 'groquel_idempotency_keys', reconciliationWaitMilliseconds: 50000 },
    http: { header: 'Idempotency-Key', connection: null },
    models: { namespace: 'App/Models' }
  }, overrides))

  config.set('app.http', { trustProxy: false, etag: false, jsonpCallback: 'callback' })

  ioc.singleton('Adonis/Src/Config', () => config)
  ioc.alias('Adonis/Src/Config', 'Config')

  ioc.singleton('Adonis/Src/Database', () => {
    const DatabaseManager = require('@adonisjs/lucid/src/Database/Manager')
    return new DatabaseManager(config)
  })
  ioc.alias('Adonis/Src/Database', 'Database')

  ioc.bind('Adonis/Src/Schema', () => require('@adonisjs/lucid/src/Schema'))
  ioc.alias('Adonis/Src/Schema', 'Schema')

  const events = []
  ioc.singleton('Adonis/Src/Event', () => ({
    fire (name, payload) { events.push({ name, payload }) }
  }))

  const GroquelProvider = require('../../providers/GroquelProvider')
  new GroquelProvider(ioc).register()

  return {
    Config: config,
    Database: ioc.use('Adonis/Src/Database'),
    Groquel: ioc.use('Adonis/Addons/Groquel'),
    events
  }
}

/**
 * Drops and creates the tables used by the tests, including Groquel's own
 * migration from templates/.
 *
 * @param {Object} Database
 * @return {Promise<void>}
 */
async function migrate (Database) {
  for (const table of ['comments', 'posts', 'groquel_idempotency_keys']) {
    await Database.schema.dropTableIfExists(table)
  }

  await Database.schema.createTable('posts', (table) => {
    table.increments()
    table.string('title').notNullable()
    table.string('status').defaultTo('draft')
    table.integer('reads_count').defaultTo(0)
    table.timestamps()
  })

  await Database.schema.createTable('comments', (table) => {
    table.increments()
    table.integer('post_id').notNullable()
    table.string('body')
    table.timestamps()
  })

  const IdempotencySchema = require('../../templates/groquel_idempotency_keys_schema')
  const schema = new IdempotencySchema(Database)
  schema.up()
  await schema.executeActions()
}

/**
 * Closes database connections and forgets IoC bindings.
 *
 * @param {Object} Database
 * @return {Promise<void>}
 */
async function teardown (Database) {
  Database.close()
  require('../../src/Idempotency/ResultCodec').flushRegistry()
  ioc._bindings = {}
  ioc._aliases = {}
}

module.exports = { boot, migrate, teardown, DIALECT, ioc }
