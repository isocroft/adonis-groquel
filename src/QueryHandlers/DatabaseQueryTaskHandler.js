'use strict'

/**
 * adonis-groquel
 *
 * @license GPL-3.0-only
 * @copyright Ifeora Okechukwu <isocroft@gmail.com>
 */

const StorageQueryTaskHandler = require('./StorageQueryTaskHandler')
const LucidQueryBuilderTask = require('../QueryHandlerTasks/LucidQueryBuilderTask')
const IdempotencyKeyStore = require('../Idempotency/IdempotencyKeyStore')
const ResultCodec = require('../Idempotency/ResultCodec')
const { sha256 } = require('../Support/helpers')

const IN_PROGRESS_MESSAGE = 'An operation with this idempotency key is already in progress or requires reconciliation.'
const PRECONDITION_FAILED_MESSAGE = 'Idempotency check has entered failure state as resource is newer than expected.'
const PAYLOAD_MISMATCH_MESSAGE = 'The idempotency key has already been used with a different request payload.'
const NO_TRANSACTION_MESSAGE = 'Idempotent writes must execute inside an externally managed database transaction (.transacting(trx)).'

/**
 * Request properties shared with the EnforceIdempotency middleware.
 */
const SCOPE_PROPERTY = Symbol.for('groquel.idempotency.scope')
const REPLAY_PROPERTY = Symbol.for('groquel.idempotency.replay')

/**
 * Error with an HTTP status for Adonis' exception handler.
 *
 * @class IdempotencyError
 */
class IdempotencyError extends Error {
  /**
   * @param {String} message
   * @param {Number} status
   * @param {String} code
   */
  constructor (message, status, code) {
    super(message)
    this.name = 'IdempotencyError'
    this.status = status
    this.code = code
  }
}

/**
 * Runs query tasks on the database (port of the PHP `DatabaseQueryTaskHandler`).
 *
 * Writes with an idempotency key (`task.setIdempotencyKey(key, request)`) go
 * through the idempotency table: reserve the key, run the write once, store
 * its typed result; a retry gets the stored result. An `If-Unmodified-Since`
 * date is checked before any write.
 *
 * @class DatabaseQueryTaskHandler
 */
class DatabaseQueryTaskHandler extends StorageQueryTaskHandler {
  /**
   * @param {String} [skipHandlerErrorMessage]
   */
  constructor (skipHandlerErrorMessage = 'database: skip') {
    super(skipHandlerErrorMessage)
  }

  /**
   * @param {Object} queryTask
   * @return {Object}
   */
  migrateQueryTask (queryTask) {
    if (queryTask instanceof LucidQueryBuilderTask) {
      return queryTask
    }

    this.skipHandlerProcessing()
  }

  /**
   * @param {LucidQueryBuilderTask} queryTask
   * @return {Promise<*>}
   */
  async beginProcessing (queryTask) {
    if (queryTask.isRead()) {
      return queryTask.getQueryTaskResult()
    }

    if (queryTask.getIdempotencyKey() === null || queryTask.getIdempotencyRequest() === null) {
      /* @HINT: `If-Unmodified-Since` is a precondition on the write itself, idempotency key or not. */
      await this._assertResourceUnmodifiedSince(queryTask)
      return queryTask.getQueryTaskResult()
    }

    return this._processIdempotentWrite(queryTask)
  }

  /**
   * Scope of query-level records: "query:" + the middleware's scope, or
   * the route name, or "METHOD /path".
   *
   * @HINT: Query-level records live in their own "query:" namespace. The
   *        middleware reserves (key, "http:…") for the same request and only
   *        completes it after the controller returns, so sharing its scope
   *        would make every idempotent write behind the middleware fail.
   *
   * @param {LucidQueryBuilderTask} queryTask
   * @return {String}
   * @private
   */
  _idempotencyScope (queryTask) {
    const request = queryTask.getIdempotencyRequest()
    let scope = request[SCOPE_PROPERTY]

    if (typeof scope === 'string' && scope.startsWith('http:')) {
      scope = scope.slice('http:'.length)
    }

    return `query:${scope || queryTask.getIdempotencyRouteName() || `${request.method()} ${request.url()}`}`
  }

  /**
   * Method + full URL + body: a retry must send exactly the same request.
   *
   * @param {Object} request  Adonis Request
   * @return {String}
   */
  static fingerprint (request) {
    let origin = ''

    try {
      origin = `${request.protocol()}://${request.hostname()}`
    } catch (error) {
      origin = ''
    }

    const raw = typeof request.raw === 'function' ? request.raw() : null
    const body = typeof raw === 'string'
      ? raw
      : JSON.stringify(typeof request.post === 'function' ? request.post() : {})

    return sha256(`${request.method()} ${origin}${request.originalUrl()}\n${sha256(body || '')}`)
  }

  /**
   * @param {LucidQueryBuilderTask} queryTask
   * @return {Promise<*>}
   * @private
   */
  async _processIdempotentWrite (queryTask) {
    if (!queryTask.isTransacting()) {
      throw new IdempotencyError(NO_TRANSACTION_MESSAGE, 500, 'E_GROQUEL_IDEMPOTENCY_NO_TRANSACTION')
    }

    const key = queryTask.getIdempotencyKey()
    const scope = this._idempotencyScope(queryTask)
    const request = queryTask.getIdempotencyRequest()

    /*
     * @HINT: The request fingerprint alone is the same for every write made
     *        while handling one request; the task's own query hash keeps two
     *        different writes under one key apart.
     */
    const requestHash = sha256(`${DatabaseQueryTaskHandler.fingerprint(request)}|${queryTask.getQuerySqlHash()}`)

    /* @INFO: every statement runs on the write's transaction client. */
    const store = new IdempotencyKeyStore(queryTask.getKnexClient(), queryTask.getIdempotencyTableName())

    const reservedByThisCall = await store.reserve(key, scope, requestHash)
    const record = await store.find(key, scope, true)

    if (record === null) {
      throw new Error('Unable to retrieve the idempotency record after reservation.')
    }

    if (String(record.request_hash) !== requestHash) {
      throw new IdempotencyError(PAYLOAD_MISMATCH_MESSAGE, 422, 'E_GROQUEL_IDEMPOTENCY_PAYLOAD_MISMATCH')
    }

    /*
     * @HINT: ResultCodec rebuilds the original type (Lucid model, serializer,
     *        rows, number …), so a retry sees the same type as the first call.
     */
    if (record.completed_at !== null && record.completed_at !== undefined) {
      queryTask.markAsIdempotentReplay()
      request[REPLAY_PROPERTY] = true
      return ResultCodec.decode(record.response)
    }

    /*
     * @HINT: An incomplete record belongs to another attempt. Once its
     *        deadline (`reconcilation_wait_until`) has passed, a retry with the
     *        same payload takes it over; before that it is "in progress" (409).
     */
    if (!reservedByThisCall && !(await store.reclaim(record, requestHash))) {
      throw new IdempotencyError(IN_PROGRESS_MESSAGE, 409, 'E_GROQUEL_IDEMPOTENCY_IN_PROGRESS')
    }

    await this._assertResourceUnmodifiedSince(queryTask)

    const result = await queryTask.getQueryTaskResult()

    await store.complete(key, scope, requestHash, ResultCodec.encode(result))

    return result
  }

  /**
   * Enforces `If-Unmodified-Since` (RFC 9110 §13.1.4) for a write.
   *
   * @param {LucidQueryBuilderTask} queryTask
   * @return {Promise<void>}
   * @private
   */
  async _assertResourceUnmodifiedSince (queryTask) {
    const unmodifiedSince = queryTask.getUnmodifiedSinceDate()

    if (unmodifiedSince === null) {
      return
    }

    const latestUpdate = await queryTask.getLatestUpdatedAt()

    /* @NOTE: HTTP dates have one-second precision, so compare whole seconds. */
    if (latestUpdate !== null && Math.floor(latestUpdate.getTime() / 1000) > Math.floor(unmodifiedSince.getTime() / 1000)) {
      throw new IdempotencyError(PRECONDITION_FAILED_MESSAGE, 412, 'E_GROQUEL_PRECONDITION_FAILED')
    }
  }

  /**
   * @param {LucidQueryBuilderTask} queryTask
   * @return {Promise<void>}
   */
  async finalizeProcessing (queryTask) {
    queryTask.setAsCompletelyExecuted()
  }

  /**
   * Re-throws idempotency errors as they are (so callers can map their status)
   * and wraps anything else with the query key, keeping the cause.
   *
   * @param {Object} queryTask
   * @param {Error} error
   * @return {Promise<void>}
   */
  async finalizeProcessingWithError (queryTask, error) {
    if (error instanceof IdempotencyError) {
      throw error
    }

    if (this.isOwnSkipSignal(error)) {
      return
    }

    const wrapped = new Error(`Database query task='${queryTask.getQueryKey()}' failed; reason: ('${error.message}')`)
    wrapped.cause = error
    throw wrapped
  }

  /**
   * @param {Object} queryTask
   * @return {Promise<*>}
   */
  async alternateProcessing (queryTask) {
    throw new Error(`Database query task='${queryTask.getQueryKey()}' could not be processed`)
  }
}

DatabaseQueryTaskHandler.IN_PROGRESS_MESSAGE = IN_PROGRESS_MESSAGE
DatabaseQueryTaskHandler.PRECONDITION_FAILED_MESSAGE = PRECONDITION_FAILED_MESSAGE
DatabaseQueryTaskHandler.PAYLOAD_MISMATCH_MESSAGE = PAYLOAD_MISMATCH_MESSAGE
DatabaseQueryTaskHandler.SCOPE_PROPERTY = SCOPE_PROPERTY
DatabaseQueryTaskHandler.REPLAY_PROPERTY = REPLAY_PROPERTY
DatabaseQueryTaskHandler.IdempotencyError = IdempotencyError

module.exports = DatabaseQueryTaskHandler
