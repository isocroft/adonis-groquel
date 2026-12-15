'use strict'

/**
 * adonis-groquel
 *
 * @license GPL-3.0-only
 * @copyright Ifeora Okechukwu <isocroft@gmail.com>
 */

const test = require('japa')
const { boot, migrate, teardown } = require('./support/bootstrap')
const { Post } = require('./support/models')
const { FakeRequest } = require('./support/http')
const LucidQueryBuilderTask = require('../src/QueryHandlerTasks/LucidQueryBuilderTask')
const DatabaseQueryTaskHandler = require('../src/QueryHandlers/DatabaseQueryTaskHandler')
const IdempotencyKeyStore = require('../src/Idempotency/IdempotencyKeyStore')
const ResultCodec = require('../src/Idempotency/ResultCodec')
const { sha256 } = require('../src/Support/helpers')

test.group('Query-level idempotency', (group) => {
  let app
  let request

  group.before(async () => {
    app = boot()
    await migrate(app.Database)
  })

  group.beforeEach(async () => {
    await app.Database.table('groquel_idempotency_keys').delete()
    await app.Database.table('posts').delete()
    await app.Groquel.store.flush()
    request = new FakeRequest({ url: '/api/v1/posts', body: { title: 'Hello' } })
  })

  group.after(async () => {
    await teardown(app.Database)
  })

  /**
   * Runs `task` in its own transaction, the way a repository batch does.
   */
  const inTransaction = (task) => app.Groquel.transaction((trx) => {
    task.useTransaction(trx)
    return app.Groquel.execute(task)
  })

  const insertTask = (title = 'Hello') => {
    const task = new LucidQueryBuilderTask(Post.query(), 'insert', [{ title, status: 'draft' }])
    task.setIdempotencyKey('create-post-1', request)
    return task
  }

  const store = () => IdempotencyKeyStore.forConnection(app.Database)

  const leaveInProgressRecord = async (task, offsetMs) => {
    await app.Database.table('groquel_idempotency_keys').insert({
      idempotency_key: 'create-post-1',
      scope: 'query:POST /api/v1/posts',
      request_hash: sha256(`${DatabaseQueryTaskHandler.fingerprint(request)}|${task.getQuerySqlHash()}`),
      reconcilation_wait_until: String(Date.now() + offsetMs).padStart(13, '0')
    })
  }

  test('a replayed write runs once and returns the same type, flagged as a replay', async (assert) => {
    const first = await inTransaction(insertTask())
    const retryTask = insertTask()
    const replayed = await inTransaction(retryTask)

    /*
     * @NOTE: the replay equals what the codec stores. On SQLite insert() gives
     *        [id]; on PostgreSQL it gives the driver's Result, which replays as a
     *        plain object with the same public data (command, rowCount, rows …).
     */
    assert.deepEqual(replayed, ResultCodec.decode(ResultCodec.encode(first)))
    assert.isTrue(retryTask.isIdempotentReplay())
    assert.isTrue(request[DatabaseQueryTaskHandler.REPLAY_PROPERTY])
    assert.equal(await Post.getCount(), 1)
  })

  test('a model returned by a callback write comes back as that model on replay', async (assert) => {
    const post = await Post.create({ title: 'Existing' })

    /* @NOTE: a callback receives the batch transaction as its last argument. */
    const write = () => {
      const task = new LucidQueryBuilderTask(async (trx) => {
        await trx.table('posts').where('id', post.id).increment('reads_count', 1)
        return Post.query().transacting(trx).where('id', post.id).first()
      }, 'touch')
      task.setQueryKey('posts.touch.v1')
      task.setIdempotencyKey('touch-1', request)
      return task
    }

    const first = await inTransaction(write())
    const replay = await inTransaction(write())

    assert.instanceOf(replay, Post)
    assert.isTrue(replay.$persisted)
    assert.equal(replay.id, first.id)
    assert.equal((await Post.find(post.id)).reads_count, 1, 'the increment ran once')
  })

  test('the same key for a different write in the same request is rejected', async (assert) => {
    await inTransaction(insertTask('One'))

    try {
      await inTransaction(insertTask('Two'))
      assert.fail('expected a payload mismatch')
    } catch (error) {
      assert.equal(error.status, 422)
      assert.equal(error.message, DatabaseQueryTaskHandler.PAYLOAD_MISMATCH_MESSAGE)
    }

    assert.equal(await Post.getCount(), 1)
  })

  test('idempotent writes must run inside a transaction', async (assert) => {
    try {
      await app.Groquel.execute(insertTask())
      assert.fail('expected an error')
    } catch (error) {
      assert.equal(error.code, 'E_GROQUEL_IDEMPOTENCY_NO_TRANSACTION')
    }
  })

  test('an in-progress key is refused until its deadline', async (assert) => {
    const task = insertTask()
    await leaveInProgressRecord(task, 60000)

    try {
      await inTransaction(task)
      assert.fail('expected 409')
    } catch (error) {
      assert.equal(error.status, 409)
      assert.equal(error.message, DatabaseQueryTaskHandler.IN_PROGRESS_MESSAGE)
    }

    assert.equal(await Post.getCount(), 0)
  })

  test('an abandoned key is reclaimed by a retry with the same payload', async (assert) => {
    const task = insertTask()
    await leaveInProgressRecord(task, -1000)

    await inTransaction(task)

    assert.equal(await Post.getCount(), 1)
    assert.isNotNull((await app.Database.table('groquel_idempotency_keys').first()).completed_at)
  })

  test('only one of two racing retries reclaims an abandoned key', async (assert) => {
    const task = insertTask()
    await leaveInProgressRecord(task, -1000)

    const record = await store().find('create-post-1', 'query:POST /api/v1/posts')

    assert.isTrue(await store().reclaim(record, record.request_hash))
    assert.isFalse(await store().reclaim(record, record.request_hash))
  })

  test('the middleware scope becomes the query scope, under "query:"', async (assert) => {
    request[DatabaseQueryTaskHandler.SCOPE_PROPERTY] = 'http:posts.create'
    await inTransaction(insertTask())

    assert.equal((await app.Database.table('groquel_idempotency_keys').first()).scope, 'query:posts.create')
  })

  test('If-Unmodified-Since rejects a stale write with 412 and allows a fresh one', async (assert) => {
    const post = await Post.create({ title: 'Hello' })
    await app.Database.table('posts').where('id', post.id).update({ updated_at: '2026-12-13 12:00:00' })

    const stale = new LucidQueryBuilderTask(Post.query().where('id', post.id), 'update', [{ title: 'Late' }])
    stale.storeUnmodifiedSince(new Date('2026-12-13T11:00:00').toUTCString())

    try {
      await app.Groquel.execute(stale)
      assert.fail('expected 412')
    } catch (error) {
      assert.equal(error.status, 412)
    }

    const fresh = new LucidQueryBuilderTask(Post.query().where('id', post.id), 'update', [{ title: 'On time' }])
    fresh.storeUnmodifiedSince(new Date('2026-12-13T13:00:00').toUTCString())
    assert.equal(await app.Groquel.execute(fresh), 1)
  })

  test('purgeAbandoned() and purgeCompletedBefore() resolve old records', async (assert) => {
    const now = Date.now()
    await app.Database.table('groquel_idempotency_keys').insert([
      { idempotency_key: 'abandoned', scope: 's', request_hash: 'a'.repeat(64), reconcilation_wait_until: String(now - 5000).padStart(13, '0') },
      { idempotency_key: 'running', scope: 's', request_hash: 'b'.repeat(64), reconcilation_wait_until: String(now + 60000).padStart(13, '0') }
    ])
    await app.Database.table('groquel_idempotency_keys').insert({
      idempotency_key: 'old',
      scope: 's',
      request_hash: 'c'.repeat(64),
      reconcilation_wait_until: '0000000000000',
      completed_at: new Date('2026-12-01T09:00:00Z')
    })

    assert.equal(await store().purgeAbandoned(60000), 0, 'inside the grace period')
    assert.equal(await store().purgeAbandoned(), 1)
    assert.equal(await store().purgeCompletedBefore(new Date('2026-12-10T00:00:00Z')), 1)
    assert.deepEqual((await app.Database.table('groquel_idempotency_keys').select('idempotency_key')).map((r) => r.idempotency_key), ['running'])
  })
})
