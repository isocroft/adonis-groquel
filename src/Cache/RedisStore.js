'use strict'

/**
 * adonis-groquel
 *
 * @license GPL-3.0-only
 * @copyright Ifeora Okechukwu <isocroft@gmail.com>
 */

/**
 * Redis cache store over an ioredis client, or an Adonis Redis connection
 * (`use('Redis').connection('cache')`, which forwards ioredis commands).
 *
 * @INFO: Same contract as MemoryStore. `add()` uses `SET … NX`, which is
 *        atomic, so concurrent writers can't reset each other's table version.
 *
 * @class RedisStore
 */
class RedisStore {
  /**
   * @param {Object} redis  ioredis client / Adonis Redis connection
   * @param {Object} [options]
   * @param {String} [options.prefix]
   */
  constructor (redis, options = {}) {
    if (!redis || typeof redis.get !== 'function' || typeof redis.set !== 'function') {
      throw new TypeError('RedisStore needs an ioredis client or an Adonis Redis connection')
    }

    this.redis = redis
    this.prefix = options.prefix || ''
  }

  async get (key) {
    const value = await this.redis.get(this.prefix + key)
    return value === undefined ? null : value
  }

  async has (key) {
    return Number(await this.redis.exists(this.prefix + key)) > 0
  }

  async put (key, value, ttlSeconds = null) {
    if (ttlSeconds) {
      await this.redis.set(this.prefix + key, String(value), 'EX', Math.max(1, Math.ceil(ttlSeconds)))
      return
    }

    await this.redis.set(this.prefix + key, String(value))
  }

  async add (key, value, ttlSeconds = null) {
    const reply = ttlSeconds
      ? await this.redis.set(this.prefix + key, String(value), 'EX', Math.max(1, Math.ceil(ttlSeconds)), 'NX')
      : await this.redis.set(this.prefix + key, String(value), 'NX')

    return reply === 'OK'
  }

  async increment (key) {
    return Number(await this.redis.incr(this.prefix + key))
  }

  async forget (key) {
    return Number(await this.redis.del(this.prefix + key)) > 0
  }
}

module.exports = RedisStore
