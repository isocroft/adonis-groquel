'use strict'

/**
 * adonis-groquel
 *
 * @license GPL-3.0-only
 * @copyright Ifeora Okechukwu <isocroft@gmail.com>
 */

const test = require('japa')
const MemoryStore = require('../src/Cache/MemoryStore')
const RedisStore = require('../src/Cache/RedisStore')

const REDIS_PORT = Number(process.env.REDIS_PORT || 63799)

/**
 * Runs the cache store contract against a store.
 */
function contract (name, makeStore, before = async () => {}, after = async () => {}) {
  test.group(`${name} (cache store contract)`, (group) => {
    let store

    group.before(async () => {
      await before()
      store = await makeStore()
    })

    group.after(after)

    test('get / put / has / forget', async (assert) => {
      assert.isNull(await store.get('k1'))
      await store.put('k1', 'v1', 60)
      assert.equal(await store.get('k1'), 'v1')
      assert.isTrue(await store.has('k1'))
      assert.isTrue(await store.forget('k1'))
      assert.isFalse(await store.has('k1'))
    })

    test('add() only sets an absent key', async (assert) => {
      assert.isTrue(await store.add('k2', '0'))
      assert.isFalse(await store.add('k2', '9'))
      assert.equal(await store.get('k2'), '0')
    })

    test('increment() counts from zero and from an existing value', async (assert) => {
      assert.equal(await store.increment('k3'), 1)
      await store.add('k4', '0')
      assert.equal(await store.increment('k4'), 1)
      assert.equal(await store.increment('k4'), 2)
    })

    test('ttl expires entries', async (assert) => {
      await store.put('k5', 'v', 1)
      await new Promise((resolve) => setTimeout(resolve, 1100))
      assert.isNull(await store.get('k5'))
    }).timeout(3000)
  })
}

contract('MemoryStore', () => new MemoryStore({ prefix: 'test:' }))

let redis = null

contract(
  'RedisStore (real Redis via ioredis)',
  () => new RedisStore(redis, { prefix: `groquel-test-${process.pid}:` }),
  async () => {
    const Redis = require('ioredis')
    redis = new Redis({ port: REDIS_PORT, lazyConnect: true, maxRetriesPerRequest: 1 })
    await redis.connect()
  },
  async () => {
    const keys = await redis.keys(`groquel-test-${process.pid}:*`)
    if (keys.length) await redis.del(...keys)
    redis.disconnect()
  }
)
