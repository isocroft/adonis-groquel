'use strict'

/**
 * adonis-groquel
 *
 * @license GPL-3.0-only
 * @copyright Ifeora Okechukwu <isocroft@gmail.com>
 */

const test = require('japa')
const { boot, migrate, teardown, DIALECT } = require('./support/bootstrap')
const LucidQueryBuilderTask = require('../src/QueryHandlerTasks/LucidQueryBuilderTask')
const { Post, Comment } = require('./support/models')
const PostRepository = require('./support/PostRepository')
const SQLDatabaseTableRepository = require('../src/QueryRepository/SQLDatabaseTableRepository')

test.group('SQLDatabaseTableRepository', (group) => {
  let app
  let posts

  group.before(async () => {
    app = boot()
    await migrate(app.Database)
  })

  group.beforeEach(async () => {
    await app.Database.table('posts').delete()
    await app.Groquel.store.flush()
    await Post.createMany([
      { title: 'A', status: 'published' },
      { title: 'B', status: 'draft' },
      { title: 'C', status: 'published' }
    ])
    posts = new PostRepository(app.Groquel.handlers())
  })

  group.after(async () => {
    await teardown(app.Database)
  })

  test('results are keyed by query key, and callbacks see earlier results', async (assert) => {
    const results = await posts.publishedThenOthers()

    assert.deepEqual(Object.keys(results), ['posts.published.v1', 'posts.others.v1'])
    assert.deepEqual(results['posts.published.v1'].rows.map((post) => post.title), ['A', 'C'])
    assert.deepEqual(results['posts.others.v1'].rows.map((post) => post.title), ['B'])
  })

  test('modify() updates the rows matched by the where callback', async (assert) => {
    posts.modify({ status: 'archived' }, (query) => query.where('status', 'draft'))
    await posts.runAll()

    assert.deepEqual((await Post.query().where('status', 'archived').fetch()).rows.map((post) => post.title), ['B'])
  })

  test('modify() refuses an empty update', (assert) => {
    assert.throws(() => posts.modify({}), /No rows to update/)
  })

  test('cached counts are invalidated by repository writes', async (assert) => {
    const count = async () => {
      posts.countWhere((query) => query.where('status', 'published')).setQueryKey('published.count')
      return (await posts.runAll())['published.count']
    }

    assert.equal(await count(), 2)
    posts.modify({ status: 'published' }, (query) => query.where('title', 'B'))
    await posts.runAll()
    assert.equal(await count(), 3)
  })

  test('the last executed SQL is available', async (assert) => {
    posts.fetchFirst()
    await posts.runAll()

    assert.match(posts.getLastExecutedSQLQueryAsString(), /select \* from [`"]posts[`"]/)
  })

  test('whereAll / whereAny / whereNone group their columns', (assert) => {
    /* @NOTE: SQLite quotes identifiers with backticks, PostgreSQL with double quotes. */
    const sql = (builder) => builder.query.toSQL().sql.replace(/`/g, '"')

    assert.match(sql(posts.whereAll(posts.getQueryBuilder(), ['title', 'status'], '=', 'x')), /where \("title" = \? and "status" = \?\)/)
    assert.match(sql(posts.whereAny(posts.getQueryBuilder(), ['title', 'status'], '=', 'x')), /where \("title" = \? or "status" = \?\)/)
    assert.match(sql(posts.whereNone(posts.getQueryBuilder(), ['title', 'status'], '=', 'x')), /where not \("title" = \? or "status" = \?\)/)
  })

  test('exists / doesntExist return booleans in a batch', async (assert) => {
    posts.executeExistsOnQuery(posts.getQueryBuilder().where('status', 'draft')).setQueryKey('exists')
    posts.executeDoesntExistOnQuery(posts.getQueryBuilder().where('status', 'gone')).setQueryKey('none')
    const results = await posts.runAll()

    assert.isTrue(results.exists)
    assert.isTrue(results.none)
  })

  test('withRelation() eager-loads (outside a batch, and in one where the pool allows it)', async (assert) => {
    const first = await Post.query().where('title', 'A').first()
    await Comment.create({ post_id: first.id, body: 'Hi' })

    const direct = await app.Groquel.execute(new LucidQueryBuilderTask(
      posts.withRelation(posts.getQueryBuilder().where('title', 'A'), 'comments'), 'fetch'
    ))
    assert.equal(direct.rows[0].getRelated('comments').rows[0].body, 'Hi')

    posts.executeGetOnQuery(posts.withRelation(posts.getQueryBuilder().where('title', 'A'), 'comments')).setQueryKey('with')

    if (DIALECT === 'sqlite') {
      /* @HINT: single-connection pool: fail fast instead of deadlocking. */
      try {
        await posts.runAll()
        assert.fail('expected the eager-load error')
      } catch (error) {
        assert.match(error.message, /eager-loads \(comments\) inside a repository batch on a single-connection pool/)
      }
    } else {
      const results = await posts.runAll()
      assert.equal(results.with.rows[0].getRelated('comments').rows[0].body, 'Hi')
    }
  }).timeout(5000)

  test('the root model must match getRootModel()', (assert) => {
    class Other extends require('@adonisjs/lucid/src/Lucid/Model') {}
    assert.throws(() => new PostRepository(app.Groquel.handlers(), Other), /not \(a subclass of\) Post/)
    assert.throws(() => new SQLDatabaseTableRepository([]), /abstract/)
  })

  test('two repositories built from the provider list do not share handlers', (assert) => {
    const { ioc } = require('@adonisjs/fold')
    const one = ioc.use('Adonis/Addons/Groquel/HandlersList')
    const two = ioc.use('Adonis/Addons/Groquel/HandlersList')

    assert.notStrictEqual(one[0], two[0])
    assert.notStrictEqual(one[1], two[1])
  })
})
