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
const PostRepository = require('./support/PostRepository')
const LucidQueryBuilderTask = require('../src/QueryHandlerTasks/LucidQueryBuilderTask')
const QueryTransactionRolledBack = require('../src/Events/QueryTransactionRolledBack')

test.group('Rollback-safe caching', (group) => {
  let app
  let posts

  group.before(async () => {
    app = boot()
    await migrate(app.Database)
  })

  group.beforeEach(async () => {
    await app.Database.table('posts').delete()
    await app.Groquel.store.flush()
    app.events.length = 0
    await Post.create({ title: 'A', status: 'published' })
    posts = new PostRepository(app.Groquel.handlers())
  })

  group.after(async () => {
    await teardown(app.Database)
  })

  const publishedCount = async () => {
    posts.countWhere((query) => query.where('status', 'published')).setQueryKey('published.count')
    return (await posts.runAll())['published.count']
  }

  /**
   * Batch: publish every draft, count published posts (cached inside the
   * transaction, from uncommitted rows), then fail on a NOT NULL column.
   */
  const runFailingBatch = async () => {
    await Post.create({ title: 'B', status: 'draft' })

    posts.modify({ status: 'published' }, (query) => query.where('status', 'draft'))
    posts.countWhere((query) => query.where('status', 'published')).setQueryKey('published.count')
    posts.modify({ title: null }, (query) => query.where('title', 'A'))

    return posts.runAll()
  }

  test('a rolled-back batch forgets its cached reads, notifies, and still throws', async (assert) => {
    const events = []
    posts.onTransactionRollback((event) => events.push(event))

    let thrown = null
    try {
      await runFailingBatch()
    } catch (error) {
      thrown = error
    }

    assert.isNotNull(thrown, 'the caller gets the original error')
    assert.equal(await publishedCount(), 1, 'not the rolled-back 2')

    assert.lengthOf(events, 1)
    assert.instanceOf(events[0], QueryTransactionRolledBack)
    assert.lengthOf(events[0].invalidatedCacheKeys, 1)
    assert.include(events[0].queryKeys, 'published.count')
    assert.include(events[0].reason.message, thrown.message)

    assert.lengthOf(app.events, 1)
    assert.equal(app.events[0].name, QueryTransactionRolledBack.EVENT)
  })

  test('without the fix, the rolled-back count would have been served from cache', async (assert) => {
    try { await runFailingBatch() } catch (error) {}

    const keys = Array.from(app.Groquel.store.entries.keys()).filter((key) => key.includes('query:'))
    assert.lengthOf(keys, 0, 'nothing cached from the rolled-back transaction remains')
  })

  test('Groquel.transaction() rollbacks forget reads cached inside', async (assert) => {
    const count = (trx) => {
      const task = new LucidQueryBuilderTask(Post.query(), 'getCount')
      if (trx) task.useTransaction(trx)
      return app.Groquel.execute(task)
    }

    try {
      await app.Groquel.transaction(async (trx) => {
        const insert = new LucidQueryBuilderTask(Post.query(), 'insert', [{ title: 'Uncommitted' }])
        insert.useTransaction(trx)
        await app.Groquel.execute(insert)

        assert.equal(await count(trx), 2)
        assert.lengthOf(app.Groquel.journal.pendingKeys(trx.client), 1)
        throw new Error('roll back')
      })
    } catch (error) {
      assert.equal(error.message, 'roll back')
    }

    assert.equal(await count(), 1)
  })

  test('committed transactions keep their cached reads', async (assert) => {
    const count = (trx) => {
      const task = new LucidQueryBuilderTask(Post.query().where('status', 'published'), 'getCount')
      if (trx) task.useTransaction(trx)
      return app.Groquel.execute(task)
    }

    await app.Groquel.transaction((trx) => count(trx))
    await app.Database.table('posts').insert({ title: 'Behind Groquel', status: 'published' })

    assert.equal(await count(), 1, 'still served from cache')
  })

  test('a rolled-back nested transaction only forgets its own reads', async (assert) => {
    const read = (trx, where) => {
      const task = new LucidQueryBuilderTask(Post.query().where(where), 'fetch')
      task.useTransaction(trx)
      return app.Groquel.execute(task)
    }

    await app.Groquel.transaction(async (outer) => {
      await read(outer, { status: 'published' })

      const inner = await new Promise((resolve) => outer.transaction((trx) => resolve(trx)).catch(() => {}))
      app.Groquel.watch(inner, outer)
      await read(inner, { title: 'A' })
      await inner.rollback(new Error('inner'))
      await new Promise((resolve) => setImmediate(resolve))

      assert.lengthOf(app.Groquel.journal.pendingKeys(outer.client), 1)
    })

    const cached = Array.from(app.Groquel.store.entries.keys()).filter((key) => key.includes('query:'))
    assert.lengthOf(cached, 1, 'the outer read stays cached')
  })
})
