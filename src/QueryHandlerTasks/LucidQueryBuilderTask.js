'use strict'

/**
 * adonis-groquel
 *
 * @license GPL-3.0-only
 * @copyright Ifeora Okechukwu <isocroft@gmail.com>
 */

const {
  sha256,
  config,
  isLucidQueryBuilder,
  isKnexQueryBuilder,
  isRaw,
  isMoment,
  stripTableAlias,
  parseHttpDate
} = require('../Support/helpers')

/**
 * Supported read operations (Lucid query builder + knex query builder).
 *
 * @HINT: Read/write classification is decided by the trigger, never by the SQL:
 *        `toSQL()` on a builder that is about to `update()` still compiles a
 *        SELECT, because the trigger has not run yet.
 */
const READ_METHODS = [
  'fetch', 'first', 'firstorfail', 'last', 'paginate', 'ids', 'pair', 'pick', 'pickinverse',
  'select', 'pluck', 'count', 'countdistinct', 'sum', 'sumdistinct', 'avg', 'avgdistinct',
  'min', 'max', 'getcount', 'getcountdistinct', 'getsum', 'getsumdistinct', 'getavg',
  'getavgdistinct', 'getmin', 'getmax', 'exists', 'doesntexist'
]

/**
 * Triggers Groquel runs itself (neither Lucid nor knex has them).
 *
 * @INFO: Ports of Eloquent's exists() / doesntExist(): they count the matching
 *        rows and return a boolean.
 */
const VIRTUAL_TRIGGERS = ['exists', 'doesntexist']

/**
 * Supported write (mutation) operations.
 *
 * @HINT: A trigger in neither list is treated as a write: the safe default
 *        (never cached, always invalidates).
 */
const WRITE_METHODS = [
  'insert', 'update', 'delete', 'del', 'increment', 'decrement', 'truncate', 'upsert'
]

/**
 * Raw SQL that may be cached: it must compile to a read statement.
 */
const RAW_READ_PATTERN = /^\s*(select|show|explain|with\s+[\s\S]+?\s+select)\b/i

/**
 * Default name of a query task without an explicit key.
 */
const ANONYMOUS_QUERY_KEY = 'anonymous.v0'

const TABLE_NAME_PATTERN = /^(?:[A-Za-z0-9_-]+:)?[A-Za-z_][A-Za-z0-9_.]*$/

/**
 * Thrown when the trigger is not a method of the builder.
 *
 * @class BadMethodCallError
 */
class BadMethodCallError extends TypeError {
  constructor (message) {
    super(message)
    this.name = 'BadMethodCallError'
  }
}

/**
 * A query to run later: a Lucid query builder, a knex query builder or a
 * callback, plus the method to call on it (the trigger).
 *
 * @INFO: Port of the PHP `EloquentQueryBuilderTask`.
 *
 *   // Lucid builder + trigger + trigger arguments
 *   new LucidQueryBuilderTask(Post.query().where('status', 'published'), 'fetch')
 *   // knex builder (Database.table())
 *   new LucidQueryBuilderTask(Database.table('posts').where('id', 1), 'update', [{ title: 'x' }])
 *   // callback: give it a key (and its tables) so it can be cached
 *   const task = new LucidQueryBuilderTask((id) => Post.query().where('id', id), 'first')
 *   task.setQueryKey('api.post-by-id.v1', ['posts'])
 *
 * If you change a callback's behaviour so its query changes in form or
 * bindings, change v1 to v2 in its query key.
 *
 * @class LucidQueryBuilderTask
 */
class LucidQueryBuilderTask {
  /**
   * @param {Object|Function} queryBuilder  Lucid query builder, knex query builder or callback
   * @param {String} [trigger]  method to call, e.g. 'fetch', 'first', 'update'
   * @param {Array} [methodArguments]  arguments for the trigger
   * @param {Object} [options]
   * @param {String} [options.connection]  connection name for a knex builder on a non-default connection
   */
  constructor (queryBuilder, trigger = '', methodArguments = [], options = {}) {
    if (
      typeof queryBuilder !== 'function' &&
      !isLucidQueryBuilder(queryBuilder) &&
      !isKnexQueryBuilder(queryBuilder)
    ) {
      throw new TypeError('A query task needs a Lucid query builder, a knex query builder or a callback')
    }

    if (typeof trigger !== 'string') {
      throw new TypeError('The trigger must be a string (a query builder method name)')
    }

    if (!Array.isArray(methodArguments)) {
      throw new TypeError('The trigger arguments must be an array')
    }

    this.queryBuilder = queryBuilder
    this.trigger = trigger
    this.methodArguments = methodArguments
    this.connectionName = typeof options.connection === 'string' ? options.connection : null

    this.queryTaskName = ANONYMOUS_QUERY_KEY
    this.declaredTables = []
    this.callbackArguments = []
    this.previousResults = null

    this.idempotencyKey = null
    this.idempotencyRequest = null
    this.idempotencyRouteName = null
    this.transaction = null
    this.ifUnmodifiedSince = null
    this.idempotentReplay = false

    this.executed = false
  }

  /* ---------------- identity ---------------- */

  /**
   * @return {String}
   */
  getQueryKey () {
    return this.queryTaskName
  }

  /**
   * Names the task and, optionally, the tables its result depends on.
   *
   * @INFO: Writes bump a per-table version that is part of every cached read's
   *        key. A builder task already depends on its own table and the tables
   *        it joins; a callback has no table, so without `tables` it can only
   *        expire by TTL. Entries are "table", "schema.table" or "connection:table".
   *
   * @param {String} newQueryTaskName
   * @param {String[]} [tables]
   * @return {void}
   */
  setQueryKey (newQueryTaskName, tables = []) {
    if (typeof newQueryTaskName !== 'string' || newQueryTaskName.length === 0) {
      throw new TypeError('query key cannot be empty')
    }

    if (!Array.isArray(tables)) {
      throw new TypeError('tables must be an array of table names')
    }

    for (const table of tables) {
      if (typeof table !== 'string' || !TABLE_NAME_PATTERN.test(table)) {
        throw new TypeError("tables must be names like 'posts', 'public.posts' or 'connection:posts'")
      }
    }

    this.queryTaskName = newQueryTaskName
    this.declaredTables = Array.from(new Set(tables))
  }

  /**
   * @return {Boolean}
   */
  hasExplicitQueryKey () {
    return this.queryTaskName !== '' && this.queryTaskName !== ANONYMOUS_QUERY_KEY
  }

  /**
   * @return {Boolean}
   */
  isCallback () {
    return typeof this.queryBuilder === 'function'
  }

  /**
   * The underlying knex builder (null for callbacks).
   *
   * @return {Object|null}
   */
  getKnexBuilder () {
    if (this.isCallback()) {
      return null
    }

    return isLucidQueryBuilder(this.queryBuilder) ? this.queryBuilder.query : this.queryBuilder
  }

  /**
   * @return {Object|Function}
   */
  getQueryBuilder () {
    return this.queryBuilder
  }

  /**
   * The Lucid model class, when the task wraps a Lucid query builder.
   *
   * @return {Function|null}
   */
  getModel () {
    return isLucidQueryBuilder(this.queryBuilder) ? this.queryBuilder.Model : null
  }

  /**
   * Connection name; '' means the default connection.
   *
   * @return {String}
   */
  getQueryBuilderConnectionName () {
    if (this.connectionName !== null) {
      return this.connectionName
    }

    const Model = this.getModel()

    if (Model) {
      return this.queryBuilder.connectionString || Model.connection || ''
    }

    return ''
  }

  /**
   * Table name ('' for callbacks or raw/sub-query sources).
   *
   * @return {String}
   */
  getQueryBuilderTableName () {
    const Model = this.getModel()

    if (Model) {
      return Model.prefix ? `${Model.prefix}${Model.table}` : String(Model.table)
    }

    const knexBuilder = this.getKnexBuilder()
    const table = knexBuilder ? knexBuilder._single.table : null

    return typeof table === 'string' ? stripTableAlias(table) : ''
  }

  /**
   * Whether the builder is bound to a knex transaction (`.transacting(trx)`).
   *
   * @return {Boolean}
   */
  isTransacting () {
    if (this.transaction !== null) {
      return true
    }

    const knexBuilder = this.getKnexBuilder()
    return Boolean(knexBuilder && knexBuilder.client && knexBuilder.client.transacting)
  }

  /**
   * The knex client the builder runs on (a transaction client when transacting).
   *
   * @return {Object|null}
   */
  getKnexClient () {
    if (this.transaction !== null) {
      return this.transaction.client
    }

    const knexBuilder = this.getKnexBuilder()
    return knexBuilder ? knexBuilder.client : null
  }

  /* ---------------- classification ---------------- */

  /**
   * @return {Boolean}
   */
  isRead () {
    const trigger = this.trigger.toLowerCase()

    if (WRITE_METHODS.includes(trigger)) {
      return false
    }

    return READ_METHODS.includes(trigger)
  }

  /**
   * @return {Boolean}
   */
  isWrite () {
    return !this.isRead()
  }

  /**
   * Whether the result may be stored in a cache.
   *
   * - writes are never cacheable;
   * - locking reads (`forUpdate()`, `forShare()`, …) are never cacheable;
   * - reads whose raw SQL doesn't compile to SELECT/SHOW/EXPLAIN are not;
   * - callbacks are cacheable only with an explicit query key.
   *
   * @return {Boolean}
   */
  isCacheable () {
    if (!this.isRead()) {
      return false
    }

    if (this.isCallback()) {
      return this.hasExplicitQueryKey()
    }

    const knexBuilder = this.getKnexBuilder()

    if (knexBuilder._single.lock) {
      return false
    }

    if (this._hasRawExpressions(knexBuilder)) {
      return RAW_READ_PATTERN.test(knexBuilder.toSQL().sql)
    }

    return true
  }

  /**
   * @param {Object} knexBuilder
   * @return {Boolean}
   *
   * @private
   */
  _hasRawExpressions (knexBuilder) {
    if (isRaw(knexBuilder._single.table)) {
      return true
    }

    return knexBuilder._statements.some((statement) => {
      if (/Raw$/.test(String(statement.type || ''))) {
        return true
      }

      const values = [].concat(statement.value === undefined ? [] : statement.value)
      return values.some((value) => isRaw(value))
    })
  }

  /* ---------------- cache identity ---------------- */

  /**
   * Tables whose writes must invalidate this task's cached result.
   *
   * @param {Boolean} [includeJoins]
   * @return {Array<{connection: String, table: String}>}  sorted, unique
   */
  getDependentTables (includeJoins = true) {
    const ownConnection = this.getQueryBuilderConnectionName()
    const dependencies = []

    const ownTable = this.getQueryBuilderTableName()
    if (ownTable !== '') {
      dependencies.push({ connection: ownConnection, table: ownTable })
    }

    const knexBuilder = this.getKnexBuilder()

    if (includeJoins && knexBuilder) {
      for (const statement of knexBuilder._statements) {
        if (statement.joinType && typeof statement.table === 'string') {
          dependencies.push({ connection: ownConnection, table: stripTableAlias(statement.table) })
        }
      }
    }

    for (const declared of this.declaredTables) {
      const separator = declared.indexOf(':')
      dependencies.push(separator === -1
        ? { connection: ownConnection, table: declared }
        : { connection: declared.slice(0, separator), table: declared.slice(separator + 1) })
    }

    const unique = new Map()
    for (const dependency of dependencies) {
      unique.set(`${dependency.connection}:${dependency.table}`, dependency)
    }

    return Array.from(unique.keys()).sort().map((key) => unique.get(key))
  }

  /**
   * SHA-256 of everything that decides this task's result.
   *
   * @throws {Error} for a callback without an explicit query key
   * @return {String}
   */
  getQuerySqlHash () {
    if (this.isCallback()) {
      if (!this.hasExplicitQueryKey()) {
        throw new Error('A callback query task needs an explicit query key (setQueryKey()) to be hashed')
      }

      return sha256(stableStringify({
        type: 'callback',
        query_key: this.queryTaskName,
        trigger: this.trigger,
        callback_arguments: normalizeCacheValue(this.callbackArguments),
        previous_results: normalizeCacheValue(this.previousResults || {})
      }))
    }

    const knexBuilder = this.getKnexBuilder()
    const compiled = knexBuilder.toSQL()
    const identity = {
      type: 'query',
      sql: compiled.sql,
      bindings: normalizeCacheValue(compiled.bindings),
      trigger: this.trigger,
      method_arguments: normalizeCacheValue(this.methodArguments),
      connection: this.getQueryBuilderConnectionName(),
      table: this.getQueryBuilderTableName(),
      driver: knexBuilder.client && knexBuilder.client.config ? String(knexBuilder.client.config.client) : ''
    }

    /*
     * @HINT: Lucid eager loads (`with('comments')`), sideloads and ignored
     *        scopes change the result without changing the SQL.
     */
    if (isLucidQueryBuilder(this.queryBuilder)) {
      identity.model = this.queryBuilder.Model.name
      identity.eager_loads = Object.keys(this.queryBuilder._eagerLoads || {}).sort().map((relation) => {
        const callback = this.queryBuilder._eagerLoads[relation]
        return [relation, typeof callback === 'function' ? callback.toString() : null]
      })
      identity.side_loaded = this.queryBuilder._sideLoaded || []
      identity.ignored_scopes = this.queryBuilder._ignoreScopes || []
    }

    return sha256(stableStringify(identity))
  }

  /**
   * "query:<sha256>|<table>"
   *
   * @return {String}
   */
  getQueryCacheKey () {
    return `query:${this.getQuerySqlHash()}|${this.getQueryBuilderTableName()}`
  }

  /**
   * SQL for logging (the query key for callbacks).
   *
   * @return {String}
   */
  getQueryBuilderSqlString () {
    if (this.isCallback()) {
      return this.getQueryKey()
    }

    return this.getKnexBuilder().toString()
  }

  /* ---------------- callbacks ---------------- */

  /**
   * @param {Array} newCallbackArguments  positional arguments
   * @return {void}
   */
  setCallbackArguments (newCallbackArguments) {
    if (!Array.isArray(newCallbackArguments)) {
      throw new TypeError('callback arguments must be an array')
    }

    this.callbackArguments = newCallbackArguments.slice()
  }

  /**
   * Results of earlier tasks in the batch, keyed by query key; passed to a
   * callback as its last argument.
   *
   * @param {Object} previousResults
   * @return {void}
   */
  setPreviousResults (previousResults) {
    this.previousResults = previousResults
  }

  /* ---------------- idempotency ---------------- */

  /**
   * Makes this write idempotent for the HTTP request being handled.
   *
   * @INFO: Adonis v4 has no global `request()` helper (the PHP package reads the
   *        current request implicitly), so the request is passed in. The scope
   *        and the request fingerprint come from it; see DatabaseQueryTaskHandler.
   *
   * @param {String} idempotencyKey  e.g. request.header('Idempotency-Key')
   * @param {Object} request  the Adonis Request (or the HTTP context `{ request }`)
   * @return {void}
   */
  setIdempotencyKey (idempotencyKey, request) {
    if (typeof idempotencyKey !== 'string' || idempotencyKey.trim() === '') {
      throw new TypeError('Idempotency key cannot be empty')
    }

    if (idempotencyKey.length > 255) {
      throw new TypeError('Idempotency key cannot exceed 255 characters')
    }

    const adonisRequest = request && request.request && typeof request.request.method === 'function'
      ? request.request
      : request

    if (!adonisRequest || typeof adonisRequest.method !== 'function') {
      throw new TypeError('setIdempotencyKey() needs the Adonis request (or HTTP context) as its second argument')
    }

    if (!this.getIdempotencyTableName()) {
      throw new Error("The idempotency table has not been configured ('groquel.tasks.idempotencyKeysTableName')")
    }

    this.idempotencyKey = idempotencyKey
    this.idempotencyRequest = adonisRequest

    /* @HINT: given the HTTP context, the matched route's name becomes the scope base. */
    this.idempotencyRouteName = request && request.route && typeof request.route.name === 'string'
      ? request.route.name
      : null
  }

  /**
   * @return {String|null}
   */
  getIdempotencyRouteName () {
    return this.idempotencyRouteName
  }

  /**
   * @return {String|null}
   */
  getIdempotencyKey () {
    return this.idempotencyKey
  }

  /**
   * @return {Object|null}
   */
  getIdempotencyRequest () {
    return this.idempotencyRequest
  }

  /**
   * @return {String|null}
   */
  getIdempotencyTableName () {
    return config('groquel.tasks.idempotencyKeysTableName', 'groquel_idempotency_keys') || null
  }

  /**
   * @return {void}
   */
  markAsIdempotentReplay () {
    this.idempotentReplay = true
  }

  /**
   * Whether the result came from a stored idempotent response (the write did not run again).
   *
   * @return {Boolean}
   */
  isIdempotentReplay () {
    return this.idempotentReplay
  }

  /* ---------------- If-Unmodified-Since ---------------- */

  /**
   * @param {String} ifUnmodifiedSince  an HTTP-date, e.g. "Sun, 13 Dec 2026 10:00:00 GMT"
   * @return {void}
   */
  storeUnmodifiedSince (ifUnmodifiedSince) {
    if (typeof ifUnmodifiedSince !== 'string' || ifUnmodifiedSince.length === 0) {
      throw new TypeError('unmodified since cannot be empty')
    }

    if (parseHttpDate(ifUnmodifiedSince) === null) {
      throw new TypeError("unmodified since must be an HTTP-date, e.g. 'Sun, 13 Dec 2026 10:00:00 GMT'")
    }

    this.ifUnmodifiedSince = ifUnmodifiedSince
  }

  /**
   * @return {String|null}
   */
  getUnmodifiedSince () {
    return this.ifUnmodifiedSince
  }

  /**
   * @return {Date|null}
   */
  getUnmodifiedSinceDate () {
    return this.ifUnmodifiedSince === null ? null : parseHttpDate(this.ifUnmodifiedSince)
  }

  /**
   * Newest `updated_at` among the rows a Lucid task targets.
   *
   * @NOTE: Lucid writes timestamps in the server's local time (moment), so a
   *        string value is read as local time.
   *
   * @return {Promise<Date|null>}  null when unknown (callback, knex builder, no timestamps, no rows)
   */
  async getLatestUpdatedAt () {
    const Model = this.getModel()

    if (!Model || !Model.updatedAtColumn) {
      return null
    }

    const column = `${this.getQueryBuilderTableName()}.${Model.updatedAtColumn}`
    const row = await this.getKnexBuilder().clone().clearSelect().clearOrder().max({ latest: column }).first()
    const latest = row ? row.latest : null

    if (latest === null || latest === undefined) {
      return null
    }

    const date = latest instanceof Date ? latest : new Date(String(latest).replace(' ', 'T'))
    return Number.isNaN(date.getTime()) ? null : date
  }

  /* ---------------- transactions ---------------- */

  /**
   * Runs this task inside `trx` (`.transacting(trx)` on the builder; a builder
   * returned by a callback gets it too, and the callback receives `trx` as its
   * last argument).
   *
   * @param {Object} trx  knex transaction
   * @return {void}
   */
  useTransaction (trx) {
    if (!trx || !trx.client || !trx.client.transacting) {
      throw new TypeError('useTransaction() expects a knex transaction')
    }

    this.transaction = trx

    if (!this.isCallback()) {
      this.getKnexBuilder().transacting(trx)
    }
  }

  /**
   * @return {Object|null}
   */
  getTransaction () {
    return this.transaction
  }

  /* ---------------- execution ---------------- */

  /**
   * @return {Boolean}
   */
  isExecuted () {
    return this.executed
  }

  /**
   * @return {void}
   */
  setAsCompletelyExecuted () {
    this.executed = true
  }

  /**
   * Runs the task.
   *
   * @return {Promise<*>}
   */
  async getQueryTaskResult () {
    if (this.isCallback()) {
      const args = this.callbackArguments.slice()

      if (this.previousResults !== null) {
        args.push(this.previousResults)
      }

      if (this.transaction !== null) {
        args.push(this.transaction)
      }

      /*
       * @HINT: Never `await` a returned builder: awaiting a Lucid query builder
       *        throws ("Make sure to call fetch"), and awaiting a knex builder
       *        runs it without the trigger. Only a plain promise is awaited.
       * @NOTE: For the same reason an `async` callback can't return a Lucid
       *        builder (resolving the promise touches `then`); return it from a
       *        plain function.
       */
      let returned = this.queryBuilder(...args)

      if (!isLucidQueryBuilder(returned) && !isKnexQueryBuilder(returned) && returned && typeof returned.then === 'function') {
        returned = await returned
      }

      if (this.transaction !== null && (isLucidQueryBuilder(returned) || isKnexQueryBuilder(returned))) {
        returned.transacting(this.transaction)
      }

      /*
       * @HINT: A callback may return a builder; the trigger runs on it.
       */
      if (this.trigger !== '' && (isLucidQueryBuilder(returned) || isKnexQueryBuilder(returned))) {
        return this._callTrigger(returned)
      }

      return returned
    }

    if (this.trigger === '') {
      return null
    }

    return this._callTrigger(this.queryBuilder)
  }

  /**
   * @param {Object} builder
   * @return {Promise<*>}
   *
   * @private
   */
  async _callTrigger (builder) {
    const trigger = this.trigger.toLowerCase()

    if (VIRTUAL_TRIGGERS.includes(trigger)) {
      const count = isLucidQueryBuilder(builder)
        ? Number(await builder.getCount())
        : Number(((await builder.clone().clearSelect().clearOrder().count({ count: '*' }).first()) || {}).count)

      return trigger === 'exists' ? count > 0 : count === 0
    }

    const method = builder[this.trigger]

    if (typeof method !== 'function') {
      throw new BadMethodCallError(`Call to undefined query builder method "${this.trigger}"`)
    }

    return method.apply(builder, this.methodArguments)
  }
}

/**
 * Turns a value into something stable to hash.
 *
 * @param {*} value
 * @return {*}
 */
function normalizeCacheValue (value) {
  if (value === null || value === undefined) {
    return null
  }

  if (typeof value === 'bigint') {
    return { __type: 'bigint', value: value.toString() }
  }

  if (typeof value === 'function') {
    throw new TypeError('Functions cannot be part of a cached query identity')
  }

  if (typeof value !== 'object') {
    return value
  }

  if (value instanceof Date) {
    return { __type: 'date', value: value.toISOString() }
  }

  if (isMoment(value)) {
    return { __type: 'date', value: value.toISOString() }
  }

  if (Buffer.isBuffer(value)) {
    return { __type: 'buffer', value: value.toString('base64') }
  }

  if (isRaw(value)) {
    const compiled = value.toSQL()
    return { __type: 'raw', sql: compiled.sql, bindings: normalizeCacheValue(compiled.bindings) }
  }

  if (Array.isArray(value)) {
    return value.map(normalizeCacheValue)
  }

  /*
   * @HINT: Lucid models / serializers (earlier results passed to callbacks)
   *        are hashed by their JSON form.
   */
  if (typeof value.toJSON === 'function') {
    return { __type: 'json', class: value.constructor ? value.constructor.name : 'Object', value: normalizeCacheValue(value.toJSON()) }
  }

  const normalized = {}
  for (const key of Object.keys(value).sort()) {
    normalized[key] = normalizeCacheValue(value[key])
  }
  return normalized
}

/**
 * JSON.stringify with sorted object keys.
 *
 * @param {*} value
 * @return {String}
 */
function stableStringify (value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value)
  }

  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(',')}]`
  }

  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`
}

LucidQueryBuilderTask.READ_METHODS = READ_METHODS
LucidQueryBuilderTask.WRITE_METHODS = WRITE_METHODS
LucidQueryBuilderTask.ANONYMOUS_QUERY_KEY = ANONYMOUS_QUERY_KEY
LucidQueryBuilderTask.BadMethodCallError = BadMethodCallError

module.exports = LucidQueryBuilderTask
