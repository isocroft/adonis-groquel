'use strict'

/**
 * adonis-groquel
 *
 * @license GPL-3.0-only
 * @copyright Ifeora Okechukwu <isocroft@gmail.com>
 */

const IdempotencyKeyStore = require('../../Idempotency/IdempotencyKeyStore')
const DatabaseQueryTaskHandler = require('../../QueryHandlers/DatabaseQueryTaskHandler')
const { config, iocUse } = require('../../Support/helpers')

const REPLAY_HEADER = 'X-Idempotent-Replay'
const UNSAFE_METHODS = ['POST', 'PUT', 'PATCH', 'DELETE']

/**
 * Temporary situations: a retry must run again.
 */
const NOT_REPLAYED_STATUS_CODES = [408, 409, 425, 429]

/**
 * Headers never stored (per-response or sensitive).
 */
const SKIPPED_HEADERS = ['set-cookie', 'date', REPLAY_HEADER.toLowerCase(), 'content-length']

/**
 * HTTP-level idempotency: replays the first response to a retried request
 * (port of the PHP `EnforceIdempotency` middleware).
 *
 *   // start/kernel.js
 *   const namedMiddleware = { groquel: 'Adonis/Middleware/GroquelIdempotency' }
 *   // start/routes.js
 *   Route.post('payments', 'PaymentController.store').as('payments.create').middleware(['groquel'])
 *   Route.post('refunds', 'RefundController.store').middleware(['groquel:refunds.create'])
 *
 * @INFO: For a POST/PUT/PATCH/DELETE request with an `Idempotency-Key` header:
 *
 *  1. Reserve (key, "http:" + scope) in the idempotency table. The scope is
 *     the middleware argument, else the route name, else "METHOD /path".
 *  2. Completed with the same request → replay the stored status code,
 *     headers and body, with `X-Idempotent-Replay: true`; the controller
 *     doesn't run.
 *  3. Same key, different request → 422. Still running → 409 + Retry-After,
 *     unless its deadline has passed: then this request takes the key over.
 *  4. Run the request; store the response, or release the key when it's not
 *     worth replaying (5xx, 408/409/425/429, downloads/streams) or an error
 *     escaped.
 *
 * @NOTE: Query-level records (DatabaseQueryTaskHandler) use "query:" scopes,
 *        so both layers can be used on the same request. When the query level
 *        replays a write, this middleware still adds `X-Idempotent-Replay`.
 *
 * @class EnforceIdempotency
 */
class EnforceIdempotency {
  /**
   * @param {Object} [Database]  `use('Database')`
   */
  constructor (Database = null) {
    this.Database = Database
  }

  /**
   * @param {Object} ctx
   * @param {Function} next
   * @param {String[]} [properties]  [scope]
   * @return {Promise<void>}
   */
  async handle (ctx, next, properties = []) {
    const { request, response } = ctx
    const key = request.header(config('groquel.http.header', 'Idempotency-Key'))
    const method = String(request.method()).toUpperCase()

    if (!UNSAFE_METHODS.includes(method) || typeof key !== 'string' || key === '') {
      await next()
      this._markQueryLevelReplay(request, response)
      return
    }

    if (key.length > IdempotencyKeyStore.MAX_KEY_LENGTH) {
      response.status(400).json({ message: 'The idempotency key cannot exceed 255 characters.' })
      return
    }

    const routeName = ctx.route && typeof ctx.route.name === 'string' ? ctx.route.name : null
    const scope = `http:${(properties && properties[0]) || routeName || `${method} ${request.url()}`}`
    request[DatabaseQueryTaskHandler.SCOPE_PROPERTY] = scope

    const requestHash = DatabaseQueryTaskHandler.fingerprint(request)
    const store = this._store()

    if (!(await store.reserve(key, scope, requestHash))) {
      const record = await store.find(key, scope)

      if (record === null) {
        /* @NOTE: released between our insert and our read; one more try is enough. */
        if (!(await store.reserve(key, scope, requestHash))) {
          return this._inProgress(response, null)
        }
      } else if (String(record.request_hash) !== requestHash) {
        response.status(422).json({ message: DatabaseQueryTaskHandler.PAYLOAD_MISMATCH_MESSAGE })
        return
      } else if (record.completed_at !== null && record.completed_at !== undefined) {
        return this._replay(response, record)
      } else if (!(await store.reclaim(record, requestHash))) {
        return this._inProgress(response, record)
      }
    }

    try {
      await next()
    } catch (error) {
      await store.release(key, scope, requestHash)
      throw error
    }

    this._markQueryLevelReplay(request, response)

    const captured = this._capture(response)

    if (captured === null) {
      await store.release(key, scope, requestHash)
      return
    }

    await store.completeHttp(key, scope, requestHash, captured)
  }

  /**
   * @return {IdempotencyKeyStore}
   * @private
   */
  _store () {
    const Database = this.Database || iocUse('Adonis/Src/Database')
    return IdempotencyKeyStore.forConnection(Database, config('groquel.http.connection', null))
  }

  /**
   * The response as stored, or null when it must not be replayed.
   *
   * @param {Object} response  Adonis Response
   * @return {Object|null}  { statusCode, headers, kind, body }
   * @private
   */
  _capture (response) {
    const statusCode = Number(response.response.statusCode) || 200
    const lazyBody = response.lazyBody || {}
    const content = lazyBody.content

    if (statusCode >= 500 || NOT_REPLAYED_STATUS_CODES.includes(statusCode)) {
      return null
    }

    if (lazyBody.method && !['send', 'json', 'jsonp'].includes(lazyBody.method)) {
      return null
    }

    if (content !== null && typeof content === 'object' && typeof content.pipe === 'function') {
      return null
    }

    let kind = 'empty'
    let body = ''

    if (Buffer.isBuffer(content)) {
      kind = 'buffer'
      body = content.toString('base64')
    } else if (typeof content === 'string') {
      kind = 'text'
      body = content
    } else if (content !== null && content !== undefined) {
      kind = 'json'
      body = JSON.stringify(content)
    }

    const headers = {}
    const raw = response.response.getHeaders()

    for (const name of Object.keys(raw)) {
      if (!SKIPPED_HEADERS.includes(name.toLowerCase())) {
        headers[name] = raw[name]
      }
    }

    return { statusCode, headers, kind, body }
  }

  /**
   * Rebuilds the stored response.
   *
   * @param {Object} response
   * @param {Object} record
   * @return {void}
   * @private
   */
  _replay (response, record) {
    if (record.response_status_code === null || record.response_status_code === undefined) {
      /* @NOTE: completed by the query level only: there is no HTTP response to replay. */
      return this._inProgress(response, null)
    }

    const headers = JSON.parse(record.response_headers || '{}')

    response.status(Number(record.response_status_code))
    Object.keys(headers).forEach((name) => response.header(name, headers[name]))
    response.header(REPLAY_HEADER, 'true')

    switch (record.response_class) {
      case 'json':
        response.send(JSON.parse(record.response_body))
        break
      case 'buffer':
        response.send(Buffer.from(record.response_body, 'base64'))
        break
      case 'text':
        response.send(record.response_body)
        break
      default:
        response.send('')
    }
  }

  /**
   * @param {Object} response
   * @param {Object|null} record
   * @return {void}
   * @private
   */
  _inProgress (response, record) {
    if (record !== null) {
      const seconds = Math.ceil(IdempotencyKeyStore.millisecondsUntilReclaimable(record) / 1000)
      response.header('Retry-After', String(Math.max(1, seconds)))
    }

    response.status(409).json({ message: DatabaseQueryTaskHandler.IN_PROGRESS_MESSAGE })
  }

  /**
   * @param {Object} request
   * @param {Object} response
   * @return {void}
   * @private
   */
  _markQueryLevelReplay (request, response) {
    if (request[DatabaseQueryTaskHandler.REPLAY_PROPERTY] === true) {
      response.header(REPLAY_HEADER, 'true')
    }
  }
}

EnforceIdempotency.REPLAY_HEADER = REPLAY_HEADER

module.exports = EnforceIdempotency
