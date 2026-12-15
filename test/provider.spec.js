'use strict'

/**
 * adonis-groquel
 *
 * @license GPL-3.0-only
 * @copyright Ifeora Okechukwu <isocroft@gmail.com>
 */

const test = require('japa')
const path = require('path')
const { boot, migrate, teardown, ioc } = require('./support/bootstrap')
const Groquel = require('../src/Groquel')
const MemoryStore = require('../src/Cache/MemoryStore')
const RedisStore = require('../src/Cache/RedisStore')
const CacheQueryTaskHandler = require('../src/QueryHandlers/CacheQueryTaskHandler')
const DatabaseQueryTaskHandler = require('../src/QueryHandlers/DatabaseQueryTaskHandler')
const EnforceIdempotency = require('../src/Http/Middleware/EnforceIdempotency')

test.group('Providers, command and installer', (group) => {
  let app

  group.before(async () => {
    app = boot()
    await migrate(app.Database)
  })

  group.after(async () => {
    await teardown(app.Database)
  })

  test('GroquelProvider registers its bindings', (assert) => {
    assert.instanceOf(ioc.use('Adonis/Addons/Groquel'), Groquel)
    assert.strictEqual(ioc.use('Groquel'), ioc.use('Adonis/Addons/Groquel'))
    assert.instanceOf(ioc.use('Adonis/Addons/Groquel/CacheStore'), MemoryStore)
    assert.instanceOf(ioc.use('Adonis/Middleware/GroquelIdempotency'), EnforceIdempotency)

    const [cache, database] = ioc.use('Adonis/Addons/Groquel/HandlersList')
    assert.instanceOf(cache, CacheQueryTaskHandler)
    assert.instanceOf(database, DatabaseQueryTaskHandler)
  })

  test('the redis driver wraps an Adonis Redis connection', (assert) => {
    const connections = []
    ioc.singleton('Adonis/Addons/Redis', () => ({
      connection (name) { connections.push(name); return { get () {}, set () {} } }
    }))
    app.Config.set('groquel.handler.cache', { driver: 'redis', redis: { connection: 'cache' } })

    const GroquelProvider = require('../providers/GroquelProvider')
    new GroquelProvider(ioc).register()

    assert.instanceOf(ioc.use('Adonis/Addons/Groquel/CacheStore'), RedisStore)
    assert.deepEqual(connections, ['cache'])

    app.Config.set('groquel.handler.cache', { driver: 'memory' })
    new GroquelProvider(ioc).register()
  })

  test('GroquelCommandsProvider registers the reclaim command with ace', (assert) => {
    const ace = require('@adonisjs/ace')
    const GroquelCommandsProvider = require('../providers/GroquelCommandsProvider')
    const provider = new GroquelCommandsProvider(ioc)

    provider.register()
    provider.boot()

    assert.property(ace.commands, 'groquel:idempotency:reclaim')
  })

  test('the reclaim command purges abandoned and old completed records', async (assert) => {
    const ReclaimIdempotencyKeys = require('../commands/ReclaimIdempotencyKeys')
    const now = Date.now()

    await app.Database.table('groquel_idempotency_keys').insert({
      idempotency_key: 'abandoned', scope: 's', request_hash: 'a'.repeat(64), reconcilation_wait_until: String(now - 5000).padStart(13, '0')
    })
    await app.Database.table('groquel_idempotency_keys').insert({
      idempotency_key: 'old', scope: 's', request_hash: 'c'.repeat(64), reconcilation_wait_until: '0000000000000', completed_at: new Date(now - 72 * 3600 * 1000)
    })

    const command = new ReclaimIdempotencyKeys()
    const messages = []
    command.info = (message) => messages.push(message)

    /* @NOTE: the command closes the connection when done, like a real ace run. */
    await command.handle({}, { completedOlderThan: '48' })

    assert.deepEqual(messages, [
      'Deleted 1 abandoned idempotency record(s).',
      'Deleted 1 completed idempotency record(s) older than 48 hour(s).'
    ])
  })

  test('instructions.js copies the config and the migration', async (assert) => {
    const calls = []
    const cli = {
      helpers: { migrationsPath: () => '/app/database/migrations' },
      command: { completed: (action, file) => calls.push(`${action} ${file}`) },
      makeConfig: async (file, template) => calls.push(`config ${file} ← ${path.basename(template)}`),
      copy: async (from, to) => calls.push(`copy ${path.basename(from)} → ${path.dirname(to)}`)
    }

    await require('../instructions')(cli)

    assert.equal(calls[0], 'config groquel.js ← groquel.js')
    assert.equal(calls[1], 'create config/groquel.js')
    assert.equal(calls[2], 'copy groquel_idempotency_keys_schema.js → /app/database/migrations')
    assert.match(calls[3], /^create database\/migrations\/\d+_groquel_idempotency_keys_schema\.js$/)
  })
})
