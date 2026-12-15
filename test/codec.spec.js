'use strict'

/**
 * adonis-groquel
 *
 * @license GPL-3.0-only
 * @copyright Ifeora Okechukwu <isocroft@gmail.com>
 */

const test = require('japa')
const moment = require('moment')
const { boot, migrate, teardown, ioc } = require('./support/bootstrap')
const { Post } = require('./support/models')
const ResultCodec = require('../src/Idempotency/ResultCodec')

test.group('ResultCodec', (group) => {
  let app

  group.before(async () => {
    app = boot()
    await migrate(app.Database)
  })

  group.after(async () => {
    await teardown(app.Database)
  })

  const roundTrip = (value) => ResultCodec.decode(ResultCodec.encode(value))

  test('scalars, arrays, plain objects, dates, buffers, bigints and moments keep their types', (assert) => {
    assert.strictEqual(roundTrip(3), 3)
    assert.strictEqual(roundTrip('3'), '3')
    assert.strictEqual(roundTrip(2.5), 2.5)
    assert.isTrue(roundTrip(true))
    assert.isNull(roundTrip(null))
    assert.deepEqual(roundTrip({ b: [1, { c: 'x' }], a: null }), { b: [1, { c: 'x' }], a: null })
    assert.equal(roundTrip(new Date('2026-12-15T10:00:00Z')).toISOString(), '2026-12-15T10:00:00.000Z')
    assert.isTrue(Buffer.isBuffer(roundTrip(Buffer.from('hi'))))
    assert.strictEqual(roundTrip(10n), 10n)
    assert.isTrue(moment.isMoment(roundTrip(moment('2026-12-15T10:00:00Z'))))
  })

  test('a model comes back as the same persisted model, with its relations', async (assert) => {
    const post = await Post.create({ title: 'Hello' })
    await post.comments().create({ body: 'First!' })
    await post.load('comments')

    const replayed = roundTrip(post)

    assert.instanceOf(replayed, Post)
    assert.isTrue(replayed.$persisted)
    assert.deepEqual(replayed.$attributes, post.$attributes)
    assert.equal(replayed.getRelated('comments').rows[0].body, 'First!')
    assert.deepEqual(replayed.toJSON(), post.toJSON())
  })

  test('a fetch() result comes back as the model Serializer', async (assert) => {
    const result = await Post.query().fetch()
    const replayed = roundTrip(result)

    assert.equal(replayed.constructor.name, result.constructor.name)
    assert.instanceOf(replayed.rows[0], Post)
    assert.deepEqual(replayed.toJSON(), result.toJSON())
  })

  test('an unregistered model is resolved through the IoC container, or fails clearly', (assert) => {
    const stored = ResultCodec.encode(new Post())
    ResultCodec.flushRegistry()

    assert.throws(() => ResultCodec.decode(stored), /not registered/)

    ioc.bind('App/Models/Post', () => Post)
    assert.instanceOf(ResultCodec.decode(stored), Post)
  })

  test('other class instances keep their public data; cycles are refused', (assert) => {
    class DriverResult {
      constructor () {
        this.command = 'INSERT'
        this.rowCount = 1
        this._parsers = [() => 1]
        this.parse = () => 1
      }
    }

    assert.deepEqual(roundTrip(new DriverResult()), { command: 'INSERT', rowCount: 1 })

    const shared = { x: 1 }
    assert.deepEqual(roundTrip({ a: shared, b: shared }), { a: { x: 1 }, b: { x: 1 } }, 'shared is not circular')

    const circular = { name: 'loop' }
    circular.self = circular
    assert.throws(() => ResultCodec.encode(circular), /circular/)
  })

  test('functions and non-finite numbers are refused; plain JSON still decodes', (assert) => {
    assert.throws(() => ResultCodec.encode({ fn: () => 1 }), /cannot be stored/)
    assert.throws(() => ResultCodec.encode(NaN), /NaN/)
    assert.deepEqual(ResultCodec.decode('{"legacy":true}'), { legacy: true })
  })
})
