'use strict'

/**
 * adonis-groquel
 *
 * @license GPL-3.0-only
 * @copyright Ifeora Okechukwu <isocroft@gmail.com>
 */

const { config } = require('../Support/helpers')

const MAX_KEY_LENGTH = 255
const TABLE_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)?$/

/**
 * Reads and writes the `groquel_idempotency_keys` table (port of the PHP
 * `IdempotencyKeyStore`).
 *
 * @INFO: Works over a knex client: a transaction client (`trx.client`, used by
 *        DatabaseQueryTaskHandler so every statement joins the write's
 *        transaction) or a connection's client (`Database.connection().knex.client`,
 *        used by the middleware and the reclaim command).
 *
 * Lifecycle of a record:
 *
 *   reserve()  → in progress (completed_at IS NULL, a deadline is set)
 *   complete() / completeHttp()  → completed
 *   reclaim()  → an in-progress record past its deadline is taken over
 *   release()  → an in-progress record is deleted
 *   purgeAbandoned() / purgeCompletedBefore()  → housekeeping
 *
 * @NOTE: Same schema as laravel-groquel; `reconcilation_wait_until` keeps its
 *        spelling and holds a 13-digit Unix timestamp in milliseconds.
 * @NOTE: SQLite needs 3.35+ (RETURNING); the sqlite3 package ships 3.44.
 *
 * @class IdempotencyKeyStore
 */
class IdempotencyKeyStore {
  /**
   * @param {Object} client  knex client (`trx.client` or `knex.client`)
   * @param {String} tableName
   */
  constructor (client, tableName) {
    if (!client || typeof client.queryBuilder !== 'function' || typeof client.raw !== 'function') {
      throw new TypeError('IdempotencyKeyStore needs a knex client (trx.client or Database.connection().knex.client)')
    }

    if (typeof tableName !== 'string' || !TABLE_NAME_PATTERN.test(tableName)) {
      throw new TypeError('The configured idempotency table name is invalid')
    }

    this.client = client
    this.table = tableName
    this.dialect = IdempotencyKeyStore.dialectOf(client)
  }

  /**
   * Store for an Adonis Database connection (outside any transaction).
   *
   * @param {Object} Database  `use('Database')`
   * @param {String} [connection]
   * @param {String} [tableName]
   * @return {IdempotencyKeyStore}
   */
  static forConnection (Database, connection = null, tableName = null) {
    const db = connection ? Database.connection(connection) : Database.connection()

    return new IdempotencyKeyStore(
      db.knex.client,
      tableName || config('groquel.tasks.idempotencyKeysTableName', 'groquel_idempotency_keys')
    )
  }

  /**
   * @param {Object} client
   * @return {String} 'pg' | 'mysql' | 'sqlite'
   */
  static dialectOf (client) {
    const name = String((client.config && client.config.client) || client.dialect || '').toLowerCase()

    if (name === 'pg' || name === 'postgres' || name === 'postgresql') return 'pg'
    if (name === 'mysql' || name === 'mysql2' || name === 'mariadb') return 'mysql'
    if (name === 'sqlite3' || name === 'sqlite') return 'sqlite'

    throw new Error(`Unsupported database driver for idempotency: ${name || 'unknown'}`)
  }

  /**
   * @return {Number} Unix time in milliseconds
   */
  static nowInMilliseconds () {
    return Date.now()
  }

  /**
   * @return {Number}
   */
  static reconciliationWaitMilliseconds () {
    const wait = Number(config('groquel.tasks.reconciliationWaitMilliseconds', 50000))

    if (!Number.isFinite(wait) || wait < 0) {
      throw new TypeError('The reconciliation wait duration cannot be negative')
    }

    return wait
  }

  /**
   * @param {Number} waitMilliseconds
   * @return {String}
   * @private
   */
  _waitUntil (waitMilliseconds) {
    return String(Math.max(0, IdempotencyKeyStore.nowInMilliseconds() + waitMilliseconds)).padStart(13, '0')
  }

  /**
   * @return {Object} knex query builder on the table
   * @private
   */
  _query () {
    return this.client.queryBuilder().table(this.table)
  }

  /**
   * @param {String} identifier
   * @return {String}
   * @private
   */
  _quote (identifier) {
    const quote = this.dialect === 'mysql' ? '`' : '"'
    return identifier.split('.').map((part) => `${quote}${part}${quote}`).join('.')
  }

  /**
   * Inserts an in-progress record unless one exists.
   *
   * @param {String} key
   * @param {String} scope
   * @param {String} requestHash
   * @param {Number} [waitMilliseconds]
   * @return {Promise<Boolean>}  true when this call created the record
   */
  async reserve (key, scope, requestHash, waitMilliseconds = null) {
    const wait = waitMilliseconds === null ? IdempotencyKeyStore.reconciliationWaitMilliseconds() : waitMilliseconds
    const table = this._quote(this.table)
    const columns = 'idempotency_key, request_hash, reconcilation_wait_until, scope, created_at'
    const values = '?, ?, ?, ?, CURRENT_TIMESTAMP'
    const bindings = [key, requestHash, this._waitUntil(wait), scope]

    if (this.dialect === 'mysql') {
      /* @NOTE: INSERT IGNORE: affectedRows is 0 when the key exists. */
      const result = await this.client.raw(`INSERT IGNORE INTO ${table} (${columns}) VALUES (${values})`, bindings)
      const header = Array.isArray(result) ? result[0] : result
      return Number(header && header.affectedRows) === 1
    }

    const result = await this.client.raw(
      `INSERT INTO ${table} (${columns}) VALUES (${values}) ON CONFLICT (idempotency_key, scope) DO NOTHING RETURNING idempotency_key`,
      bindings
    )
    const rows = this.dialect === 'pg' ? result.rows : result

    return Array.isArray(rows) && rows.length === 1
  }

  /**
   * Fetches a record, optionally locking it (`FOR UPDATE`, not on SQLite).
   *
   * @param {String} key
   * @param {String} scope
   * @param {Boolean} [lock]
   * @return {Promise<Object|null>}
   */
  async find (key, scope, lock = false) {
    let query = this._query().where({ idempotency_key: key, scope }).first()

    if (lock && this.dialect !== 'sqlite') {
      query = query.forUpdate()
    }

    const record = await query
    return record || null
  }

  /**
   * @param {Object} record
   * @return {Boolean}
   */
  static isAbandoned (record) {
    return (record.completed_at === null || record.completed_at === undefined) &&
      Number(record.reconcilation_wait_until) < IdempotencyKeyStore.nowInMilliseconds()
  }

  /**
   * @param {Object} record
   * @return {Number}
   */
  static millisecondsUntilReclaimable (record) {
    return Math.max(0, Number(record.reconcilation_wait_until) - IdempotencyKeyStore.nowInMilliseconds())
  }

  /**
   * Takes over an abandoned in-progress record with the same payload.
   *
   * @HINT: Compare-and-swap on the old deadline: when two retries race for the
   *        same abandoned record, exactly one UPDATE matches and wins.
   *
   * @param {Object} record  as returned by find()
   * @param {String} requestHash
   * @param {Number} [waitMilliseconds]
   * @return {Promise<Boolean>}  true when this call now owns the record
   */
  async reclaim (record, requestHash, waitMilliseconds = null) {
    if (!IdempotencyKeyStore.isAbandoned(record) || String(record.request_hash) !== requestHash) {
      return false
    }

    const wait = waitMilliseconds === null ? IdempotencyKeyStore.reconciliationWaitMilliseconds() : waitMilliseconds
    const updated = await this._query()
      .where({
        idempotency_key: record.idempotency_key,
        scope: record.scope,
        request_hash: requestHash,
        reconcilation_wait_until: record.reconcilation_wait_until
      })
      .whereNull('completed_at')
      .update({
        reconcilation_wait_until: this._waitUntil(wait),
        created_at: this.client.raw('CURRENT_TIMESTAMP')
      })

    return Number(updated) === 1
  }

  /**
   * Stores a query result (typed, see ResultCodec) and completes the record.
   *
   * @param {String} key
   * @param {String} scope
   * @param {String} requestHash
   * @param {String} encodedResult  ResultCodec.encode(result)
   * @return {Promise<void>}
   */
  async complete (key, scope, requestHash, encodedResult) {
    await this._completeWith(key, scope, requestHash, { response: encodedResult })
  }

  /**
   * Stores an HTTP response's metadata and body, and completes the record.
   *
   * @param {String} key
   * @param {String} scope
   * @param {String} requestHash
   * @param {Object} response  { statusCode, headers, kind, body }
   * @return {Promise<void>}
   */
  async completeHttp (key, scope, requestHash, response) {
    await this._completeWith(key, scope, requestHash, {
      response_status_code: response.statusCode,
      response_headers: JSON.stringify(response.headers || {}),
      response_class: response.kind,
      response_body: response.body
    })
  }

  /**
   * @private
   */
  async _completeWith (key, scope, requestHash, columns) {
    const updated = await this._query()
      .where({ idempotency_key: key, scope, request_hash: requestHash })
      .whereNull('completed_at')
      .update(Object.assign({}, columns, { completed_at: this.client.raw('CURRENT_TIMESTAMP') }))

    if (Number(updated) !== 1) {
      throw new Error('Unable to persist the completed idempotency record.')
    }
  }

  /**
   * Deletes an in-progress record so the key can be used again.
   *
   * @param {String} key
   * @param {String} scope
   * @param {String} requestHash
   * @return {Promise<void>}
   */
  async release (key, scope, requestHash) {
    await this._query()
      .where({ idempotency_key: key, scope, request_hash: requestHash })
      .whereNull('completed_at')
      .delete()
  }

  /**
   * Deletes in-progress records whose deadline passed more than `graceMilliseconds` ago.
   *
   * @param {Number} [graceMilliseconds]
   * @return {Promise<Number>}
   */
  async purgeAbandoned (graceMilliseconds = 0) {
    const cutoff = String(Math.max(0, IdempotencyKeyStore.nowInMilliseconds() - Math.max(0, graceMilliseconds))).padStart(13, '0')

    return Number(await this._query()
      .whereNull('completed_at')
      .where('reconcilation_wait_until', '<', cutoff)
      .delete())
  }

  /**
   * Deletes completed records older than `before`.
   *
   * @param {Date} before
   * @return {Promise<Number>}
   */
  async purgeCompletedBefore (before) {
    /*
     * @HINT: SQLite stores CURRENT_TIMESTAMP as UTC text and sqlite3 binds a
     *        Date as epoch milliseconds, so compare against UTC text there.
     */
    const cutoff = this.dialect === 'sqlite'
      ? before.toISOString().slice(0, 19).replace('T', ' ')
      : before

    return Number(await this._query()
      .whereNotNull('completed_at')
      .where('completed_at', '<', cutoff)
      .delete())
  }
}

IdempotencyKeyStore.MAX_KEY_LENGTH = MAX_KEY_LENGTH

module.exports = IdempotencyKeyStore
