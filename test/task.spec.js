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
const LucidQueryBuilderTask = require('../src/QueryHandlerTasks/LucidQueryBuilderTask')

test.group('LucidQueryBuilderTask', (group) => {
  let app

  group.before(async () => {
    app = boot()
    await migrate(app.Database)
  })

  group.beforeEach(async () => {
    await app.Database.table('posts').delete()
    await Post.createMany([
      { title: 'First', status: 'published' },
      { title: 'Second', status: 'draft' },
      { title: 'Third', status: 'published' }
    ])
  })

  group.after(async () => {
    await teardown(app.Database)
  })

  /* ---------- execution ---------- */

  test('a Lucid builder with the fetch trigger returns models', async (assert) => {
    const task = new LucidQueryBuilderTask(Post.query().where('status', 'published').orderBy('id'), 'fetch')
    const result = await task.getQueryTaskResult()

    assert.deepEqual(result.rows.map((post) => post.title), ['First', 'Third'])
    assert.instanceOf(result.rows[0], Post)
  })

  test('first and getCount work on Lucid builders', async (assert) => {
    assert.equal((await new LucidQueryBuilderTask(Post.query().orderBy('id'), 'first').getQueryTaskResult()).title, 'First')
    assert.equal(await new LucidQueryBuilderTask(Post.query(), 'getCount').getQueryTaskResult(), 3)
  })

  test('a knex builder from Database.table() works too', async (assert) => {
    const rows = await new LucidQueryBuilderTask(app.Database.table('posts').where('status', 'draft'), 'select').getQueryTaskResult()

    assert.deepEqual(rows.map((row) => row.title), ['Second'])
  })

  test('exists and doesntExist return booleans', async (assert) => {
    assert.isTrue(await new LucidQueryBuilderTask(Post.query().where('status', 'draft'), 'exists').getQueryTaskResult())
    assert.isTrue(await new LucidQueryBuilderTask(Post.query().where('status', 'gone'), 'doesntExist').getQueryTaskResult())
    assert.isFalse(await new LucidQueryBuilderTask(app.Database.table('posts'), 'doesntExist').getQueryTaskResult())
  })

  test('a callback gets its arguments, and a returned builder gets the trigger', async (assert) => {
    const plain = new LucidQueryBuilderTask((a, b) => [a, b])
    plain.setCallbackArguments([10, 'ten'])
    assert.deepEqual(await plain.getQueryTaskResult(), [10, 'ten'])

    const builder = new LucidQueryBuilderTask(() => Post.query().where('status', 'draft'), 'getCount')
    assert.equal(await builder.getQueryTaskResult(), 1)
  })

  test('an empty trigger returns null; an unknown one throws BadMethodCallError', async (assert) => {
    assert.isNull(await new LucidQueryBuilderTask(Post.query()).getQueryTaskResult())

    try {
      await new LucidQueryBuilderTask(Post.query(), 'definitelyNotAMethod').getQueryTaskResult()
      assert.fail('expected an error')
    } catch (error) {
      assert.instanceOf(error, LucidQueryBuilderTask.BadMethodCallError)
    }
  })

  /* ---------- cache identity ---------- */

  test('identical queries hash the same; different bindings do not', (assert) => {
    const one = new LucidQueryBuilderTask(Post.query().where('id', 1), 'fetch')
    const same = new LucidQueryBuilderTask(Post.query().where('id', 1), 'fetch')
    const other = new LucidQueryBuilderTask(Post.query().where('id', 2), 'fetch')

    assert.equal(one.getQueryCacheKey(), same.getQueryCacheKey())
    assert.notEqual(one.getQuerySqlHash(), other.getQuerySqlHash())
  })

  test('eager loads change the hash even though the SQL is the same', (assert) => {
    const plain = new LucidQueryBuilderTask(Post.query().where('id', 1), 'fetch')
    const withComments = new LucidQueryBuilderTask(Post.query().where('id', 1).with('comments'), 'fetch')

    assert.equal(plain.getKnexBuilder().toSQL().sql, withComments.getKnexBuilder().toSQL().sql)
    assert.notEqual(plain.getQuerySqlHash(), withComments.getQuerySqlHash())
  })

  test('an anonymous callback cannot be hashed; a keyed one hashes by key and arguments', (assert) => {
    assert.throws(() => new LucidQueryBuilderTask(() => []).getQuerySqlHash(), /explicit query key/)

    const one = new LucidQueryBuilderTask((id) => id, 'first')
    one.setQueryKey('api.post-by-id.v1')
    one.setCallbackArguments([1])
    const two = new LucidQueryBuilderTask((id) => id, 'first')
    two.setQueryKey('api.post-by-id.v1')
    two.setCallbackArguments([2])

    assert.equal(one.getQueryKey(), 'api.post-by-id.v1')
    assert.notEqual(one.getQueryCacheKey(), two.getQueryCacheKey())
  })

  /* ---------- classification ---------- */

  test('classification goes by trigger, even with where-bindings', (assert) => {
    const cases = {
      fetch: true,
      first: true,
      getCount: true,
      exists: true,
      doesntExist: true,
      pluck: true,
      update: false,
      delete: false,
      insert: false,
      increment: false,
      somethingElse: false,
      '': false
    }

    for (const trigger of Object.keys(cases)) {
      const task = new LucidQueryBuilderTask(Post.query().where('id', 1), trigger)
      assert.equal(task.isRead(), cases[trigger], `trigger "${trigger}"`)
      assert.equal(task.isWrite(), !cases[trigger])
    }
  })

  test('locking reads are reads but never cacheable', (assert) => {
    assert.isTrue(new LucidQueryBuilderTask(Post.query().where('id', 1), 'fetch').isCacheable())

    const locked = new LucidQueryBuilderTask(Post.query().where('id', 1).forUpdate(), 'fetch')
    assert.isTrue(locked.isRead())
    assert.isFalse(locked.isCacheable())
  })

  test('raw expressions are cacheable only when they compile to a read', (assert) => {
    const raw = app.Database.raw('count(*) as total')
    assert.isTrue(new LucidQueryBuilderTask(app.Database.table('posts').select(raw), 'select').isCacheable())
  })

  /* ---------- dependencies ---------- */

  test('dependent tables: own, joined (alias stripped) and declared, sorted and unique', (assert) => {
    const task = new LucidQueryBuilderTask(Post.query().innerJoin('comments as c', 'c.post_id', 'posts.id'), 'fetch')
    task.setQueryKey('posts.with-comments.v1', ['users', 'posts', 'audit:events'])

    /* @NOTE: sorted by "connection:table"; '' (the default connection) sorts first. */
    assert.deepEqual(task.getDependentTables(), [
      { connection: '', table: 'comments' },
      { connection: '', table: 'posts' },
      { connection: '', table: 'users' },
      { connection: 'audit', table: 'events' }
    ])

    assert.deepEqual(task.getDependentTables(false).map((d) => d.table), ['posts', 'users', 'events'])
  })

  test('table names are validated', (assert) => {
    assert.throws(() => new LucidQueryBuilderTask(() => 1).setQueryKey('bad.v1', ['posts; drop table posts']), /tables must be names/)
  })

  /* ---------- If-Unmodified-Since ---------- */

  test('If-Unmodified-Since must be an HTTP-date', (assert) => {
    const task = new LucidQueryBuilderTask(Post.query(), 'update')
    assert.isNull(task.getUnmodifiedSinceDate())

    task.storeUnmodifiedSince('Sun, 13 Dec 2026 10:00:00 GMT')
    assert.equal(task.getUnmodifiedSinceDate().toISOString(), '2026-12-13T10:00:00.000Z')

    assert.throws(() => task.storeUnmodifiedSince('yesterday-ish'), /HTTP-date/)
  })
})
