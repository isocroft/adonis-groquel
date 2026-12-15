'use strict'

/**
 * adonis-groquel
 *
 * @license GPL-3.0-only
 * @copyright Ifeora Okechukwu <isocroft@gmail.com>
 */

const test = require('japa')
const { boot, migrate, teardown } = require('./support/bootstrap')
const { Post, Comment } = require('./support/models')
const LucidQueryBuilderTask = require('../src/QueryHandlerTasks/LucidQueryBuilderTask')

test.group('Cache → Database chain', (group) => {
  let app

  group.before(async () => {
    app = boot()
    await migrate(app.Database)
  })

  group.beforeEach(async () => {
    await app.Database.table('comments').delete()
    await app.Database.table('posts').delete()
    await app.Groquel.store.flush()
    await Post.create({ title: 'Hello', status: 'published' })
  })

  group.after(async () => {
    await teardown(app.Database)
  })

  const titles = () => app.Groquel.execute(new LucidQueryBuilderTask(Post.query().where('status', 'published').orderBy('id'), 'fetch'))

  test('a read is cached and comes back as Lucid models', async (assert) => {
    assert.deepEqual((await titles()).rows.map((post) => post.title), ['Hello'])

    /* @HINT: bypass Groquel; a cache hit must not see this row. */
    await app.Database.table('posts').insert({ title: 'Sneaky', status: 'published' })

    const cached = await titles()
    assert.deepEqual(cached.rows.map((post) => post.title), ['Hello'])
    assert.instanceOf(cached.rows[0], Post)
    assert.isTrue(cached.rows[0].$persisted)
  })

  test('a write through the chain invalidates cached reads of that table', async (assert) => {
    await titles()

    const update = new LucidQueryBuilderTask(Post.query().where('title', 'Hello'), 'update', [{ title: 'Hello, again' }])
    assert.equal(await app.Groquel.execute(update), 1)

    assert.deepEqual((await titles()).rows.map((post) => post.title), ['Hello, again'])
  })

  test('locking reads always hit the database', async (assert) => {
    const locked = () => app.Groquel.execute(new LucidQueryBuilderTask(Post.query().forUpdate(), 'getCount'))

    assert.equal(await locked(), 1)
    await app.Database.table('posts').insert({ title: 'Another' })
    assert.equal(await locked(), 2)
  })

  test('a callback with declared tables is invalidated by writes to them; without, it waits for TTL', async (assert) => {
    const count = (tables) => {
      const task = new LucidQueryBuilderTask(() => Post.query(), 'getCount')
      task.setQueryKey(`posts.count.${tables.length}.v1`, tables)
      return app.Groquel.execute(task)
    }

    assert.equal(await count([]), 1)
    assert.equal(await count(['posts']), 1)

    await app.Groquel.execute(new LucidQueryBuilderTask(app.Database.table('posts'), 'insert', [{ title: 'Second' }]))

    assert.equal(await count(['posts']), 2)
    assert.equal(await count([]), 1, 'still the cached value')
  })

  test('reads with a join are invalidated by writes to the joined table', async (assert) => {
    const read = () => app.Groquel.execute(new LucidQueryBuilderTask(
      Post.query().innerJoin('comments', 'comments.post_id', 'posts.id'), 'getCount'
    ))
    const post = await Post.first()

    assert.equal(await read(), 0)
    await app.Groquel.execute(new LucidQueryBuilderTask(Comment.query(), 'insert', [{ post_id: post.id, body: 'Hi' }]))
    assert.equal(await read(), 1)
  })

  test('the table version counter lives in the cache store', async (assert) => {
    await app.Groquel.execute(new LucidQueryBuilderTask(Post.query(), 'insert', [{ title: 'New' }]))

    const connection = app.Config.get('database.connection')
    assert.equal(await app.Groquel.store.get(`groquel:table-version:${connection}:posts`), '1')
  })

  test('reads inside a transaction Groquel cannot watch are not cached', async (assert) => {
    const trx = await app.Database.beginTransaction()

    try {
      await app.Groquel.execute(new LucidQueryBuilderTask(Post.query().transacting(trx), 'getCount'))
      assert.lengthOf(Array.from(app.Groquel.store.entries.keys()).filter((key) => key.includes('query:')), 0)
    } finally {
      await trx.rollback()
    }
  })

  test('a failed cache write does not lose the database result', async (assert) => {
    const original = app.Groquel.store.put
    app.Groquel.store.put = async () => { throw new Error('cache down') }

    const warnings = []
    const onWarning = (warning) => warnings.push(warning.message)
    process.on('warning', onWarning)

    try {
      assert.lengthOf((await titles()).rows, 1)
      await new Promise((resolve) => setImmediate(resolve))
      assert.isTrue(warnings.some((message) => message.includes('cache down')))
    } finally {
      process.removeListener('warning', onWarning)
      app.Groquel.store.put = original
    }
  })
})
