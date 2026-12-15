'use strict'

/** @type {import('@adonisjs/framework/src/Env')} */
const Env = use('Env')

module.exports = {
  handler: {
    cache: {
      /*
       * @INFO: 'redis' (uses @adonisjs/redis, i.e. ioredis) or 'memory' (one
       *        process only). For anything else, set `store` to an object with
       *        the cache store contract (see src/Cache/MemoryStore.js).
       */
      driver: Env.get('GROQUEL_CACHE_DRIVER', 'redis'),

      /* @NOTE: seconds a cached read lives. */
      ttl: 2300,

      prefix: 'groquel:',

      redis: {
        /* @NOTE: a connection name from config/redis.js. */
        connection: Env.get('GROQUEL_REDIS_CONNECTION', 'local')
      }
    }
  },

  tasks: {
    /* @HINT: created by the migration `adonis install` copied into database/migrations. */
    idempotencyKeysTableName: 'groquel_idempotency_keys',

    /*
     * @INFO: How long an in-progress idempotency record is protected. After
     *        it passes, a retry with the same payload takes the key over, and
     *        `adonis groquel:idempotency:reclaim` may delete the record.
     */
    reconciliationWaitMilliseconds: 50000
  },

  http: {
    /* @INFO: read by the GroquelIdempotency middleware. */
    header: 'Idempotency-Key',

    /* @NOTE: null = the default database connection. */
    connection: null
  },

  models: {
    /*
     * @INFO: where Groquel finds a Lucid model by name when it rebuilds a stored
     *        result in a fresh process ("App/Models/Post").
     */
    namespace: 'App/Models'
  }
}
