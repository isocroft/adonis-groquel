'use strict'

/**
 * adonis-groquel
 *
 * @license GPL-3.0-only
 * @copyright Ifeora Okechukwu <isocroft@gmail.com>
 */

const test = require('japa')
const { boot, migrate, teardown, ioc } = require('./support/bootstrap')
const { Post } = require('./support/models')
const { send } = require('./support/http')
const LucidQueryBuilderTask = require('../src/QueryHandlerTasks/LucidQueryBuilderTask')
const DatabaseQueryTaskHandler = require('../src/QueryHandlers/DatabaseQueryTaskHandler')
const IdempotencyKeyStore = require('../src/Idempotency/IdempotencyKeyStore')

test.group('EnforceIdempotency middleware (real Adonis Request/Response over HTTP)', (group) => {
  let app
  let middleware
  let runs

  group.before(async () => {
    app = boot()
    await migrate(app.Database)
    middleware = ioc.use('Adonis/Middleware/GroquelIdempotency')
  })

  group.beforeEach(async () => {
    await app.Database.table('groquel_idempotency_keys').delete()
    await app.Database.table('posts').delete()
    runs = 0
  })

  group.after(async () => {
    await teardown(app.Database)
  })

  const call = (options = {}) => send(Object.assign({
    Config: app.Config,
    middleware,
    headers: { 'Idempotency-Key': 'pay-123' },
    controller: ({ response }) => {
      runs++
      response.status(201).header('Location', '/payments/7')
      return { id: 7, run: runs }
    }
  }, options))

  test('a retry gets the stored response and X-Idempotent-Replay: true', async (assert) => {
    const first = await call()
    const retry = await call()

    assert.equal(runs, 1)
    assert.isUndefined(first.headers['x-idempotent-replay'])
    assert.equal(retry.status, 201)
    assert.equal(retry.body, first.body)
    assert.equal(retry.headers.location, '/payments/7')
    assert.equal(retry.headers['x-idempotent-replay'], 'true')
    assert.match(retry.headers['content-type'], /application\/json/)
  })

  test('the response metadata is stored', async (assert) => {
    await call({ routeName: 'payments.create' })
    const record = await app.Database.table('groquel_idempotency_keys').first()

    assert.equal(record.scope, 'http:payments.create')
    assert.equal(Number(record.response_status_code), 201)
    assert.equal(record.response_class, 'json')
    assert.equal(record.response_body, '{"id":7,"run":1}')
    assert.deepEqual(JSON.parse(record.response_headers).location, '/payments/7')
    assert.isNotNull(record.completed_at)
  })

  test('text responses are replayed as text', async (assert) => {
    const controller = () => 'created'
    await call({ controller })
    const retry = await call({ controller: () => assert.fail('controller must not run') })

    assert.equal(retry.body, 'created')
    assert.equal(retry.headers['x-idempotent-replay'], 'true')
  })

  test('the same key with a different body is rejected with 422', async (assert) => {
    await call({ body: { amount: 100 } })
    const retry = await call({ body: { amount: 999 } })

    assert.equal(retry.status, 422)
    assert.equal(runs, 1)
  })

  test('a request still in progress gets 409 with Retry-After', async (assert) => {
    const first = await call({
      controller: async () => {
        runs++
        return (await call()).json
      }
    })

    assert.equal(first.json.message, DatabaseQueryTaskHandler.IN_PROGRESS_MESSAGE)
  })

  test('the 409 carries Retry-After', async (assert) => {
    const store = IdempotencyKeyStore.forConnection(app.Database)
    const hash = 'x'.repeat(64)
    await store.reserve('pay-123', 'http:POST /payments', hash, 30000)
    await app.Database.table('groquel_idempotency_keys').update({ request_hash: await requestHash() })

    const response = await call()
    assert.equal(response.status, 409)
    assert.isAtLeast(Number(response.headers['retry-after']), 1)
  })

  test('an abandoned request is taken over after its deadline', async (assert) => {
    const store = IdempotencyKeyStore.forConnection(app.Database)
    await store.reserve('pay-123', 'http:POST /payments', await requestHash(), -1)

    const response = await call()
    assert.equal(response.status, 201)
    assert.equal(runs, 1)
  })

  test('server errors and thrown exceptions release the key', async (assert) => {
    await call({ controller: ({ response }) => { response.status(503); return { message: 'down' } } })
    await call({ controller: () => { throw new Error('boom') } })

    const response = await call()
    assert.equal(response.status, 201)
    assert.equal(runs, 1)
  })

  test('safe methods and requests without a key pass through', async (assert) => {
    await call({ headers: {} })
    await call({ headers: {} })
    await call({ method: 'GET' })

    assert.equal(runs, 3)
    assert.equal(Number((await app.Database.table('groquel_idempotency_keys').count({ n: '*' }))[0].n), 0)
  })

  test('an explicit scope is used', async (assert) => {
    await call({ properties: ['payments.create'] })
    assert.equal((await app.Database.table('groquel_idempotency_keys').first()).scope, 'http:payments.create')
  })

  test('the middleware and a query-level idempotent write work together', async (assert) => {
    const controller = async ({ request }) => {
      runs++
      const task = new LucidQueryBuilderTask(Post.query(), 'insert', [{ title: 'Paid' }])
      task.setIdempotencyKey(request.header('Idempotency-Key'), request)
      await app.Groquel.transaction((trx) => {
        task.useTransaction(trx)
        return app.Groquel.execute(task)
      })
      return { ok: true }
    }

    const first = await call({ controller })
    const retry = await call({ controller })

    assert.equal(first.status, 200, first.body)
    assert.equal(retry.headers['x-idempotent-replay'], 'true')
    assert.equal(runs, 1)
    assert.equal(await Post.getCount(), 1)

    /* @HINT: one record per layer; they must never share an (idempotency_key, scope) row. */
    const scopes = (await app.Database.table('groquel_idempotency_keys').select('scope')).map((r) => r.scope).sort()
    assert.deepEqual(scopes, ['http:POST /payments', 'query:POST /payments'])
  })

  /**
   * The fingerprint the middleware computes for the default test request.
   */
  async function requestHash () {
    let captured = null
    await send({
      Config: app.Config,
      middleware: { handle: async ({ request }, next) => { captured = DatabaseQueryTaskHandler.fingerprint(request); await next() } },
      headers: { 'Idempotency-Key': 'pay-123' },
      controller: () => ({})
    })
    return captured
  }
})
