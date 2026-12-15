'use strict'

/**
 * adonis-groquel
 *
 * @license GPL-3.0-only
 * @copyright Ifeora Okechukwu <isocroft@gmail.com>
 */

/**
 * In-process cache store (one Node process; tests and single-instance apps).
 *
 * @INFO: Store contract used by CacheQueryTaskHandler. Every method returns a
 *        Promise; values are strings (ResultCodec envelopes):
 *
 *          get(key): string|null        put(key, value, ttlSeconds)
 *          has(key): boolean            add(key, value, ttlSeconds?): boolean (only if absent)
 *          increment(key): number       forget(key): boolean
 *
 * @class MemoryStore
 */
class MemoryStore {
  /**
   * @param {Object} [options]
   * @param {String} [options.prefix]
   */
  constructor (options = {}) {
    this.prefix = options.prefix || ''
    this.entries = new Map()
  }

  /**
   * @param {String} key
   * @return {Object|null}
   * @private
   */
  _entry (key) {
    const entry = this.entries.get(this.prefix + key)

    if (!entry) {
      return null
    }

    if (entry.expiresAt !== null && entry.expiresAt <= Date.now()) {
      this.entries.delete(this.prefix + key)
      return null
    }

    return entry
  }

  async get (key) {
    const entry = this._entry(key)
    return entry ? entry.value : null
  }

  async has (key) {
    return this._entry(key) !== null
  }

  async put (key, value, ttlSeconds = null) {
    this.entries.set(this.prefix + key, {
      value: String(value),
      expiresAt: ttlSeconds ? Date.now() + ttlSeconds * 1000 : null
    })
  }

  async add (key, value, ttlSeconds = null) {
    if (this._entry(key) !== null) {
      return false
    }

    await this.put(key, value, ttlSeconds)
    return true
  }

  async increment (key) {
    const entry = this._entry(key)
    const next = (entry ? Number(entry.value) || 0 : 0) + 1

    this.entries.set(this.prefix + key, { value: String(next), expiresAt: entry ? entry.expiresAt : null })
    return next
  }

  async forget (key) {
    return this.entries.delete(this.prefix + key)
  }

  /**
   * @return {Promise<void>}
   */
  async flush () {
    this.entries.clear()
  }
}

module.exports = MemoryStore
