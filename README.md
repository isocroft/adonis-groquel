# adonis-groquel

A system of handlers used to make data access from I/O sources more efficient for AdonisJS v4.0+ apps.

Groquel sends each database query through a **chain of handlers**: a cache, a materialized view, a REST API, your SQL database. The first handler that can answer, does. Your controllers call a repository; they never decide where the data comes from.

This package is the AdonisJS 4 port of [laravel-groquel](https://github.com/isocroft/laravel-groquel), for apps on [Lucid](https://legacy.adonisjs.com/docs/4.1/lucid with [@adonisjs/redis](https://legacy.adonisjs.com/docs/4.1/redis).

- Read-through caching with store-agnostic invalidation: writes invalidate every cached read of the tables they touch.
- Cache hits and replays come back as **Lucid models and serializers**, not plain objects.
- Idempotent writes (`Idempotency-Key`), `If-Unmodified-Since`, and recovery of abandoned keys.
- An HTTP middleware that replays the first response to a retried request.
- Rollback-safe caching: reads cached from data that is later rolled back are forgotten.

> **Status:** 0.0.1. The API may still change in the future.

## Contents

- [Installation](#installation)
- [Configuration](#configuration)
- [The handler chain](#the-handler-chain)
- [Query tasks](#query-tasks)
- [Reads, writes and caching](#reads-writes-and-caching)
- [Cache dependencies](#cache-dependencies)
- [Write a repository](#write-a-repository)
- [Dependent queries](#dependent-queries)
- [Transactions and rollbacks](#transactions-and-rollbacks)
- [Idempotent writes](#idempotent-writes)
- [HTTP idempotency middleware](#http-idempotency-middleware)
- [Add your own handler](#add-your-own-handler)
- [Coming from laravel-groquel](#coming-from-laravel-groquel)
- [Caveats](#caveats)
- [Testing](#testing)

## Installation

Groquel needs AdonisJS 4.1 with `@adonisjs/lucid` 6.x, and `@adonisjs/redis` 2.x for the Redis cache driver.

```bash
adonis install adonisjs-groquel
```

`adonis install` runs `npm install`, then copies `config/groquel.js` and a migration for the idempotency table into your app. Then:

**1. Register the providers** in `start/app.js`:

```js
const providers = [
  '@adonisjs/lucid/providers/LucidProvider',
  '@adonisjs/redis/providers/RedisProvider', // for the redis cache driver
  'adonisjs-groquel/providers/GroquelProvider'
]

const aceProviders = [
  'adonisjs-groquel/providers/GroquelCommandsProvider'
]
```

**2. Register the middleware** (optional) in `start/kernel.js`:

```js
const namedMiddleware = {
  groquel: 'Adonis/Middleware/GroquelIdempotency'
}
```

**3. Run the migration:**

```bash
adonis migration:run
```

Installed with plain `npm install adonisjs-groquel`? Copy `config/groquel.js` and `templates/groquel_idempotency_keys_schema.js` (into `database/migrations`) from the package yourself.

## Configuration

```js
// config/groquel.js
module.exports = {
  handler: {
    cache: {
      driver: Env.get('GROQUEL_CACHE_DRIVER', 'redis'), // 'redis' | 'memory'
      ttl: 2300,                                         // seconds a cached read lives
      prefix: 'groquel:',
      redis: { connection: 'local' }                     // a connection from config/redis.js
    }
  },
  tasks: {
    idempotencyKeysTableName: 'groquel_idempotency_keys',
    reconciliationWaitMilliseconds: 50000
  },
  http: {
    header: 'Idempotency-Key', // read by the middleware
    connection: null           // database connection for the middleware and the command
  },
  models: {
    namespace: 'App/Models'    // where stored results find their Lucid model
  }
}
```

| Key | Default | What it controls |
|-----|---------|------------------|
| `handler.cache.driver` | `redis` | `redis` (ioredis through `@adonisjs/redis`) or `memory` (one process). Set `handler.cache.store` to any object with the [store contract](src/Cache/MemoryStore.js) to use something else. |
| `handler.cache.ttl` | `2300` | Lifetime of a cached read, in seconds. |
| `tasks.idempotencyKeysTableName` | `groquel_idempotency_keys` | Table for idempotency reservations and stored responses. |
| `tasks.reconciliationWaitMilliseconds` | `50000` | How long an in-progress key is protected. After that, a retry with the same payload takes it over. |
| `http.header` | `Idempotency-Key` | Request header the middleware reads. |
| `http.connection` | `null` | Connection that holds the idempotency table for the middleware and the command. |
| `models.namespace` | `App/Models` | Where a stored result finds its model by name after a restart. |

## The handler chain

A `StorageQueryTaskHandlersManager` links handlers in the order you give them and runs every task from the first one. Each handler goes through the same lifecycle:

1. `migrateQueryTask()` adapts the task, or skips it when the handler doesn't support that task type. A handler that skips here is bypassed completely.
2. `beginProcessing()` tries to answer. To pass, it calls `this.skipHandlerProcessing()`, and the next handler gets the task.
3. `finalizeProcessing()` runs with the result, even when a handler further down produced it. This is how the cache stores what the database returned.
4. On failure, `finalizeProcessingWithError()` runs. If this handler skipped and nobody after it could answer, `alternateProcessing()` gets a last try.

```js
const Groquel = use('Groquel')
const { StorageQueryTaskHandlersManager } = require('adonisjs-groquel')

const chain = new StorageQueryTaskHandlersManager([
  cacheHandler,     // asked first
  mongoViewHandler, // null entries are ignored, so this can be optional
  databaseHandler   // source of truth
])

const result = await chain.execute(task)
```

`Groquel.handlers()` returns fresh default handlers (`[cache, database]`), and `Groquel.execute(task)` runs a task through a fresh default chain. Handlers are linked by changing them, so **give each chain its own instances**: the `Adonis/Addons/Groquel/HandlersList` binding also returns new ones every time.

## Query tasks

A task wraps *what* to run without running it yet. `LucidQueryBuilderTask` holds a Lucid query builder, a knex query builder (`Database.table()`), or a callback, plus the method to call on it: the **trigger**.

```js
const { LucidQueryBuilderTask } = require('adonisjs-groquel')
const Post = use('App/Models/Post')
const Database = use('Database')

// Lucid builder + trigger
new LucidQueryBuilderTask(Post.query().where('status', 'published'), 'fetch')

// knex builder + trigger + trigger arguments
new LucidQueryBuilderTask(Database.table('posts').where('id', 1), 'update', [{ title: 'New' }])

// callback: give it a key (and the tables it reads) so it can be cached
const task = new LucidQueryBuilderTask((id) => Post.query().where('id', id), 'first')
task.setQueryKey('api.post-by-id.v1', ['posts'])
task.setCallbackArguments([10])
```

When a callback returns a builder, the trigger runs on that builder. When you change what a callback does, bump the version in its key (`v1` → `v2`) so old cache entries aren't reused. A knex builder on a non-default connection needs its name: `new LucidQueryBuilderTask(builder, 'select', [], { connection: 'pg' })`.

## Reads, writes and caching

The trigger decides whether a task reads or writes. It is never guessed from the SQL (`toSQL()` on a builder that is about to `update()` still compiles a `SELECT`).

| Kind | Triggers |
|------|----------|
| read | `fetch` `first` `firstOrFail` `last` `paginate` `ids` `pair` `pick` `pickInverse` `select` `pluck` `count` `countDistinct` `sum` `avg` `min` `max` `getCount` `getSum` `getAvg` `getMin` `getMax` (and the `Distinct` variants) `exists` `doesntExist` |
| write | `insert` `update` `delete` `del` `increment` `decrement` `truncate` `upsert` |
| anything else | treated as a write: never cached, and it invalidates its tables |

`exists` and `doesntExist` are Groquel's own triggers (ports of Eloquent's): they count the matching rows and return a boolean.

A read is **cacheable** unless it locks rows (`forUpdate()`, `forShare()`), its raw SQL doesn't compile to `SELECT`/`SHOW`/`EXPLAIN`, or it's a callback without an explicit query key. `null` results are not cached.

### How invalidation works

Every cached read's key carries a version number for its table, e.g. `query:<sha256>|posts@v3`. A write bumps `groquel:table-version:<connection>:posts`, so every cached read of `posts` is orphaned at once and expires by TTL. This works on every cache store, with no key scanning. Inside a transaction, the version is bumped again after commit.

Cached values go through `ResultCodec`, so a cache hit returns `Post` instances and the same `Serializer` `fetch()` returns, with `$persisted`, relations and sideloaded data.

> Writes made outside Groquel (raw `Database` calls, other services) don't bump the version. Those reads stay cached until their TTL runs out.

### Tip: round time-based bindings

A read's cache key is a hash of its SQL **and its bindings**. A query bound to `new Date()` gets a new binding every millisecond, so it never hits the cache. Round the time to the freshness you need:

```js
// never cached
Post.query().where('published_at', '<=', new Date())

// cached for up to a minute
const minute = new Date(Math.floor(Date.now() / 60000) * 60000)
Post.query().where('published_at', '<=', minute)
```

## Cache dependencies

A cached read is invalidated by writes to every table it depends on:

- **its own table**, for builder tasks;
- **tables it joins**, detected from the builder's join clauses (aliases are stripped);
- **tables you declare** with the optional second argument of `setQueryKey()`.

```js
this.executeGetOnQuery(() => this.monthlyReport()).setQueryKey('reports.monthly.v1', ['orders', 'users'])

// another connection: "connection:table"
task.setQueryKey('audit.recent.v1', ['audit:events'])
```

A **write** bumps its own table and the tables declared on it, not the tables it joins. Declaring tables on a write lets a callback that writes through raw SQL invalidate the right reads.

## Write a repository

Extend `SQLDatabaseTableRepository` once per model. Its helpers record tasks; nothing runs until `executeAllAndReturnResults()`, which runs every recorded task in one transaction on the model's connection.

```js
// app/Repositories/PostRepository.js
const { SQLDatabaseTableRepository } = require('adonisjs-groquel')

class PostRepository extends SQLDatabaseTableRepository {
  getRootModel () {
    return use('App/Models/Post')
  }

  async published () {
    const query = this.addWhereClauses(this.getQueryBuilder(), function () {
      this.where('status', 'published')
    })

    this.executeGetOnQuery(query.orderBy('id', 'desc')).setQueryKey('posts.published.v1')

    return (await this.executeAllAndReturnResults())['posts.published.v1']
  }

  async rename (id, title) {
    this.modify({ title }, (query) => query.where('id', id)).setQueryKey('posts.rename.v1')

    return (await this.executeAllAndReturnResults())['posts.rename.v1']
  }
}

module.exports = PostRepository;
```

Bind it with its own handlers, e.g. in `start/hooks.js` or a provider:

```js
const { ioc } = require('@adonisjs/fold')

ioc.singleton('App/Repositories/PostRepository', (app) => {
  const PostRepository = require('../app/Repositories/PostRepository')
  return new PostRepository(app.use('Adonis/Addons/Groquel/HandlersList'))
})
```

Results are keyed by the query key you set; a task without one is stored under its cache key.

| Method | Description |
|--------|-------------|
| `getRootModel()` | Abstract. The Lucid model class this repository serves. |
| `getQueryBuilder()` | A fresh `Model.query()`. |
| `addWhereClauses` / `addOrWhereClauses` | Apply a callback of conditions. |
| `addWhereClause(builder, [col, op, val])` | A single `where`. |
| `whereAll` / `whereAny` / `whereNone` | Same condition on several columns, ANDed / ORed / negated. |
| `withRelation(builder, relations)` | Eager-loads: `'comments'`, `['comments', 'author']` or `{ comments: (q) => … }`. |
| `executeGet/First/Count/Exists/DoesntExistOnQuery` | Record a read (builder or callback). |
| `executeInsert/Update/DeleteOnQuery` | Record a write. |
| `fetchAllWhereCallback`, `fetchFirst`, `modify`, `addWhereCallback` | Shortcuts that record a task. |
| `executeAllAndReturnResults()` | Runs every pending task in one transaction. |
| `setNewRootHandler(handler)` | Puts a handler in front of the chain. |
| `onTransactionRollback(listener)` | Called when a batch rolls back. |

## Dependent queries

A callback task receives the results of the tasks before it in the same batch, keyed by query key, then the batch transaction:

```js
this.executeGetOnQuery(this.getQueryBuilder().where('featured', true)).setQueryKey('posts.featured.v1')

this.executeGetOnQuery((previous, trx) => this.getQueryBuilder()
  .whereNotIn('id', previous['posts.featured.v1'].rows.map((post) => post.id))
  .orderBy('id', 'desc')
).setQueryKey('posts.rest.v1', ['posts'])

const results = await this.executeAllAndReturnResults()
```

A builder the callback returns joins the batch transaction automatically. A callback that runs queries itself should use `trx` (e.g. `trx.table('posts')`, `Post.query().transacting(trx)`). Earlier results are part of the callback's cache identity.

## Transactions and rollbacks

Inside a transaction, a read that follows a write sees uncommitted rows. If the transaction rolls back, those rows never existed, so Groquel must not keep serving them from the cache.

Laravel exposes an ambient transaction level and rollback events; knex does not. A query joins a transaction only through `.transacting(trx)`, and only the code holding `trx` sees how it ends. So Groquel's `TransactionCacheJournal` works per transaction:

- **Repository batches** and **`Groquel.transaction()`** are watched automatically. Reads cached inside them are forgotten if they roll back, and kept when they commit.
- **Your own transactions** can be watched with `Groquel.watch(trx)` (`Groquel.watch(inner, outer)` for a nested one).
- **Reads in a transaction Groquel can't watch are not cached at all.** Their outcome can't be observed, so not caching is the only safe choice.

```js
const Groquel = use('Groquel')

await Groquel.transaction(async (trx) => {
  const task = Groquel.task(Post.query().where('status', 'published'), 'fetch')
  task.useTransaction(trx)
  return Groquel.execute(task)
})
```

The caller still gets the original error. To react to a rollback of a repository batch, register a listener, or listen to the event:

```js
posts.onTransactionRollback((event) => {
  Logger.warning('Post batch rolled back', {
    connection: event.connectionName,
    queries: event.queryKeys,            // query keys of the batch
    forgotten: event.invalidatedCacheKeys, // cache entries built from rolled-back data
    reason: event.reason.message
  })
})

// app-wide (start/events.js)
Event.on('groquel::transaction.rolledBack', 'Groquel.onRollback')
```

## Idempotent writes

Attach the client's `Idempotency-Key` to a write task, with the request it belongs to. The database handler reserves the key, runs the write once, and stores the result. A retry with the same key and payload gets the stored result instead of a second write.

```js
async store ({ request, response }) {
  const task = this.posts.modify({ title: request.input('title') }, (q) => q.where('id', request.input('id')))

  const key = request.header('Idempotency-Key')
  if (key) task.setIdempotencyKey(key, request)

  const since = request.header('If-Unmodified-Since')
  if (since) task.storeUnmodifiedSince(since) // "Sun, 13 Dec 2026 10:00:00 GMT"

  try {
    const results = await this.posts.executeAllAndReturnResults()
    return response.header('X-Idempotent-Replay', task.isIdempotentReplay() ? 'true' : 'false').json(results)
  } catch (error) {
    if (error.name === 'IdempotencyError') {
      // `error.status`: 409, 412 or 422
      return response.status(error.status).json{         
        message: error.message
      });
    }
    throw error
  }
}
```

- Adonis 4 has no global `request()` helper, so the request is passed to `setIdempotencyKey(key, request)`. Pass the whole HTTP context (`setIdempotencyKey(key, ctx)`) to use the route name as the scope.
- Idempotent writes must run inside a transaction: repository batches and `Groquel.transaction()` provide one.
- The scope is `query:` plus the middleware's scope, or the route name, or `METHOD /path`. The request hash is the request's fingerprint (method, URL, body) plus the write's own query hash, so two different writes under one key are rejected rather than mixed up.
- `If-Unmodified-Since` is compared with the newest `updated_at` of the targeted rows, at one-second precision. It applies with or without an idempotency key.
- Supported databases: PostgreSQL and SQLite (3.35+, for `RETURNING`), both covered by the test suite. MySQL support (`INSERT IGNORE`) is written but not yet covered by tests.

| Error (`IdempotencyError`) | `status` | `code` |
|----------------------------|----------|--------|
| Another attempt holds the key and its deadline hasn't passed | 409 | `E_GROQUEL_IDEMPOTENCY_IN_PROGRESS` |
| The rows changed after `If-Unmodified-Since` | 412 | `E_GROQUEL_PRECONDITION_FAILED` |
| The key was already used for another payload | 422 | `E_GROQUEL_IDEMPOTENCY_PAYLOAD_MISMATCH` |
| No transaction | 500 | `E_GROQUEL_IDEMPOTENCY_NO_TRANSACTION` |

### Replays return the original type

| First call returned | Retry returns |
|---------------------|---------------|
| a Lucid model | the same model class, with attributes, `$persisted` and loaded relations |
| `fetch()` result | the model's `Serializer` (e.g. `VanillaSerializer`) of the same models |
| rows from `Database.table()` | the same plain objects |
| number, string, boolean, null, array, object | the same value |
| `Date`, moment, `Buffer`, `BigInt` | the same type |
| any other object | its JSON form, or its public data |

JavaScript classes can't be found by name, so models are resolved through a registry: every model encoded by this process is registered automatically. After a restart, Groquel tries `use('App/Models/<Name>')` (see `models.namespace`), or call `Groquel.registerModel(Model)`.

### Abandoned keys

Each reservation carries a deadline, `reconcilation_wait_until`, set to now plus `reconciliationWaitMilliseconds`. Before it, a retry gets 409. After it, a retry with the same payload takes the key over and runs the write; if two retries race, exactly one wins. Records nobody comes back for are cleaned up by an ace command; schedule it:

```bash
adonis groquel:idempotency:reclaim                           # abandoned in-progress records
adonis groquel:idempotency:reclaim --grace=60000              # wait one more minute past the deadline
adonis groquel:idempotency:reclaim --completed-older-than=48  # also completed records older than 48 h
```

## HTTP idempotency middleware

The `groquel` middleware stores the whole HTTP response and replays it for a retried request, without running your controller again.

```js
Route.post('payments', 'PaymentController.store').as('payments.create').middleware(['groquel'])
Route.post('refunds', 'RefundController.store').middleware(['groquel:refunds.create']) // explicit scope
```

For `POST`, `PUT`, `PATCH` and `DELETE` requests with an `Idempotency-Key` header:

| Situation | Response |
|-----------|----------|
| new key | your controller runs; the response is stored |
| same key, same request | the stored response, with `X-Idempotent-Replay: true` |
| same key, different request | 422 |
| same key, still running | 409 with `Retry-After` |
| same key, deadline passed | this request takes the key over and runs |
| key over 255 characters | 400 |

A request counts as "the same" when its method, full URL and body match. The response's status code, headers (without `Set-Cookie`, `Date` and `Content-Length`), body kind (`json`, `text`, `buffer`, `empty`, stored in `response_class`) and body are stored. The key is released, so the next retry runs again, for 5xx, 408, 409, 425 and 429 responses, downloads, streams, and when an error escapes the controller.

The middleware uses `http:` scopes and query-level writes use `query:` scopes, so both can be used on the same request. If a query-level write replays during a request, the middleware still adds `X-Idempotent-Replay: true`.

## Add your own handler

Extend `StorageQueryTaskHandler` and implement four hooks. Here a REST API answers one read and passes everything else on:

```js
const { StorageQueryTaskHandler } = require('adonisjs-groquel')
const axios = require('axios')

class RestApiQueryTaskHandler extends StorageQueryTaskHandler {
  async beginProcessing (task) {
    if (!task.isRead() || task.getQueryKey() !== 'banks.list.v1') {
      this.skipHandlerProcessing()
    }

    return (await axios.get('https://api.example.com/banks')).data.data
  }

  async finalizeProcessing (task, result) {}

  async finalizeProcessingWithError (task, error) {
    use('Logger').error(error.message)
  }

  async alternateProcessing (task) {
    return [] // last resort when nobody else could answer
  }
}
```

### The handler contract

| Hook | Your handler must… |
|------|--------------------|
| `beginProcessing()` | return a result, or call `skipHandlerProcessing()` to pass the task on. Throwing is a real failure. |
| `finalizeProcessing()` | do side effects only (store, log). If it throws, the result is lost unless `this.keepResultOnFinalizeError = true`. |
| `finalizeProcessingWithError()` | **observe, don't throw**: log, record metrics, clean up. Groquel re-throws the original error, or runs `alternateProcessing()`, after it returns. |
| `alternateProcessing()` | return a fallback, or throw. It runs only when this handler skipped and nothing after it could answer. |

> **Throwing from `finalizeProcessingWithError()` skips `alternateProcessing()`** and replaces the original error. Only throw there to stop the fallback, and keep the original as `cause`.

To put a handler in front of a repository's chain at runtime: `repository.setNewRootHandler(new InMemoryQueryTaskHandler())`.

## Coming from laravel-groquel

| laravel-groquel | adonis-groquel |
|-----------------|----------------|
| `EloquentQueryBuilderTask` | `LucidQueryBuilderTask` (Lucid builders, knex builders, callbacks) |
| `getRootModelFullClassName(): string` | `getRootModel()` returns the model class |
| `setIdempotencyKey($key)` reads `request()` | `setIdempotencyKey(key, request)`: no global request in Adonis 4 |
| connection-wide `DB::transaction()` | `.transacting(trx)`; batches and `Groquel.transaction()` pass it for you |
| `TransactionRolledBack` events | `TransactionCacheJournal.watch(trx)`; unwatched transactional reads aren't cached |
| `Cache` facade | a cache store: Redis (ioredis) or memory |
| skip signal matched by message | `StorageQueryTaskSkipSignal`, matched by the handler that raised it |
| response class (`JsonResponse`) | body kind (`json`, `text`, `buffer`, `empty`) in `response_class` |

The idempotency table schema is identical, so both packages can share one database.

## Caveats

- **Eager loads in batches.** Lucid 4 runs `with()` queries on the plain connection; it can't pass them a transaction. Inside a repository batch they read committed data. On a single-connection pool (SQLite) they would deadlock, so Groquel refuses them there with a clear error. Run such reads with `Groquel.execute(task)` instead.
- **Async callbacks can't return a Lucid builder.** Resolving a promise touches the builder's `then`, which Lucid makes throw. Return builders from plain functions.
- **`insert()` on PostgreSQL** without `returning()` resolves to the driver's `Result`; a replay returns its public data (`command`, `rowCount`, `rows` …) as a plain object.
- **Lucid timestamps** are written in the server's local time, and `If-Unmodified-Since` reads them that way.

## Testing

```bash
npm test                               # lint + suite on SQLite (in memory)
GROQUEL_TEST_DB=pg npm test            # same suite on PostgreSQL
```

The suite uses the real Lucid, knex and Adonis HTTP `Request`/`Response`. PostgreSQL settings come from `PG_HOST`, `PG_PORT`, `PG_USER`, `PG_PASSWORD` and `PG_DATABASE` (default `127.0.0.1:54329`, `postgres`, `groquel_test`). The Redis store tests need Redis on `REDIS_PORT` (default `63799`).

## License

GPL-3.0. See [LICENSE](LICENSE).
