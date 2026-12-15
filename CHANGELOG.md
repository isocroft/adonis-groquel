# Changelog

## 0.0.1

First release: a port of [laravel-groquel](https://github.com/isocroft/laravel-groquel) v0.0.1 to AdonisJS 4 (Lucid / knex, ioredis).

- Handler chain: `StorageQueryTaskHandler`, `StorageQueryTaskHandlersManager`, `CacheQueryTaskHandler`, `DatabaseQueryTaskHandler`.
- `LucidQueryBuilderTask` for Lucid query builders, knex query builders and callbacks; `setQueryKey(key, tables)`.
- Store-agnostic cache invalidation through per-table versions; memory and Redis (ioredis) stores.
- Cached results and idempotent replays keep their types (Lucid models, serializers, dates …) through `ResultCodec`.
- Idempotent writes with reclaiming of abandoned keys, `If-Unmodified-Since`, and the `groquel:idempotency:reclaim` command.
- `GroquelIdempotency` HTTP middleware that stores and replays responses (`X-Idempotent-Replay: true`).
- Rollback-safe caching through `TransactionCacheJournal`; `onTransactionRollback()` and the `groquel::transaction.rolledBack` event.
- `SQLDatabaseTableRepository` base class with batched execution in one transaction.
