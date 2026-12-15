'use strict'

/**
 * adonis-groquel
 *
 * @license GPL-3.0-only
 * @copyright Ifeora Okechukwu <isocroft@gmail.com>
 */

const { ServiceProvider } = require('@adonisjs/fold')

/**
 * Registers Groquel in the IoC container.
 *
 * | Binding                                 | What                                      |
 * |-----------------------------------------|-------------------------------------------|
 * | Adonis/Addons/Groquel (alias: Groquel)  | the Groquel service (singleton)           |
 * | Adonis/Addons/Groquel/CacheStore        | cache store from config (singleton)       |
 * | Adonis/Addons/Groquel/Journal           | TransactionCacheJournal (singleton)       |
 * | Adonis/Addons/Groquel/HandlersList      | fresh [cache, database] handlers per use  |
 * | Adonis/Middleware/GroquelIdempotency    | the HTTP idempotency middleware           |
 *
 * @class GroquelProvider
 */
class GroquelProvider extends ServiceProvider {
  /**
   * @return {void}
   * @private
   */
  _registerCacheStore () {
    this.app.singleton('Adonis/Addons/Groquel/CacheStore', (app) => {
      const Config = app.use('Adonis/Src/Config')
      const cache = Config.get('groquel.handler.cache', {})
      const prefix = cache.prefix || 'groquel:'

      if (cache.store && typeof cache.store === 'object') {
        return cache.store
      }

      if (cache.driver === 'memory') {
        const MemoryStore = require('../src/Cache/MemoryStore')
        return new MemoryStore({ prefix })
      }

      /* @NOTE: @adonisjs/redis (ioredis) must be registered for the redis driver. */
      const RedisStore = require('../src/Cache/RedisStore')
      const Redis = app.use('Adonis/Addons/Redis')
      const connection = cache.redis && cache.redis.connection

      return new RedisStore(connection ? Redis.connection(connection) : Redis, { prefix })
    })
  }

  /**
   * @return {void}
   * @private
   */
  _registerJournal () {
    this.app.singleton('Adonis/Addons/Groquel/Journal', () => {
      const TransactionCacheJournal = require('../src/QueryHandlerSupport/TransactionCacheJournal')
      return new TransactionCacheJournal()
    })
  }

  /**
   * @return {void}
   * @private
   */
  _registerGroquel () {
    this.app.singleton('Adonis/Addons/Groquel', (app) => {
      const Groquel = require('../src/Groquel')

      return new Groquel({
        Database: app.use('Adonis/Src/Database'),
        store: app.use('Adonis/Addons/Groquel/CacheStore'),
        journal: app.use('Adonis/Addons/Groquel/Journal')
      })
    })

    this.app.alias('Adonis/Addons/Groquel', 'Groquel')

    /*
     * @HINT: `bind`, not `singleton`: handlers are linked by changing them, so
     *        every repository needs its own instances.
     */
    this.app.bind('Adonis/Addons/Groquel/HandlersList', (app) => app.use('Adonis/Addons/Groquel').handlers())
  }

  /**
   * @return {void}
   * @private
   */
  _registerMiddleware () {
    this.app.bind('Adonis/Middleware/GroquelIdempotency', (app) => {
      const EnforceIdempotency = require('../src/Http/Middleware/EnforceIdempotency')
      return new EnforceIdempotency(app.use('Adonis/Src/Database'))
    })
  }

  /**
   * @return {void}
   */
  register () {
    this._registerCacheStore()
    this._registerJournal()
    this._registerGroquel()
    this._registerMiddleware()
  }
}

module.exports = GroquelProvider
