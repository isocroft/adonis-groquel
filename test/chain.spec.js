'use strict'

/**
 * adonis-groquel
 *
 * @license GPL-3.0-only
 * @copyright Ifeora Okechukwu <isocroft@gmail.com>
 */

const test = require('japa')
const StorageQueryTaskHandlersManager = require('../src/QueryHandlerSupport/StorageQueryTaskHandlersManager')
const StorageQueryTaskAggregateError = require('../src/QueryHandlers/StorageQueryTaskAggregateError')
const LucidQueryBuilderTask = require('../src/QueryHandlerTasks/LucidQueryBuilderTask')
const RecordingQueryTaskHandler = require('./support/RecordingQueryTaskHandler')

const { SKIP } = RecordingQueryTaskHandler

test.group('Handler chain (manager + base handler)', (group) => {
  let journal

  group.beforeEach(() => {
    journal = []
  })

  const task = () => new LucidQueryBuilderTask(() => 'unused')
  const handler = (name, answer = SKIP, options = {}) => new RecordingQueryTaskHandler(name, journal, answer, options)

  test('a manager terminates the chain and runs a task', async (assert) => {
    const manager = new StorageQueryTaskHandlersManager([handler('only', 'value')])
    assert.equal(await manager.execute(task()), 'value')
  })

  test('a skipped handler delegates, then finalizes with the downstream result', async (assert) => {
    const manager = new StorageQueryTaskHandlersManager([handler('cache'), handler('view'), handler('database', { id: 7 })])

    assert.deepEqual(await manager.execute(task()), { id: 7 })
    assert.deepEqual(journal, [
      'cache:begin', 'view:begin', 'database:begin',
      'database:finalize({"id":7})', 'view:finalize({"id":7})', 'cache:finalize({"id":7})'
    ])
  })

  test('null entries are ignored', async (assert) => {
    assert.equal(await new StorageQueryTaskHandlersManager([null, handler('database', 1), undefined]).execute(task()), 1)
  })

  test('the last handler falls back to alternateProcessing()', async (assert) => {
    const manager = new StorageQueryTaskHandlersManager([handler('cache'), handler('database', SKIP, { alternate: () => 'fallback' })])

    assert.equal(await manager.execute(task()), 'fallback')
    assert.include(journal, 'database:alternate')
    assert.notInclude(journal, 'cache:alternate')
  })

  test('a failing alternate keeps both errors', async (assert) => {
    try {
      await new StorageQueryTaskHandlersManager([handler('database')]).execute(task())
      assert.fail('expected an aggregate error')
    } catch (error) {
      assert.instanceOf(error, StorageQueryTaskAggregateError)
      assert.equal(error.cause.message, 'database: skip')
      assert.equal(error.getErrors()[0].message, 'database has no alternative')
      assert.lengthOf(error.getErrors(), 2)
    }
  })

  test('a real downstream error propagates unchanged', async (assert) => {
    const boom = new Error('connection refused')

    try {
      await new StorageQueryTaskHandlersManager([handler('cache'), handler('database', boom)]).execute(task())
      assert.fail('expected the database error')
    } catch (error) {
      assert.strictEqual(error, boom)
    }

    assert.include(journal, 'cache:error(connection refused)')
  })

  test('an error that merely shares the skip message is not treated as a skip', async (assert) => {
    const lookalike = new Error('database: skip')

    try {
      await new StorageQueryTaskHandlersManager([handler('database', lookalike, { alternate: () => 'nope' })]).execute(task())
      assert.fail('expected the error')
    } catch (error) {
      assert.strictEqual(error, lookalike)
    }

    assert.notInclude(journal, 'database:alternate')
  })

  test('a handler that refuses migration is bypassed', async (assert) => {
    const manager = new StorageQueryTaskHandlersManager([handler('picky', 'never', { refuseMigration: true }), handler('database', 'ok')])

    assert.equal(await manager.execute(task()), 'ok')
    assert.deepEqual(journal, ['picky:refuse', 'database:begin', 'database:finalize("ok")'])
  })

  test('swapRootHandler() prepends; a handler already in the chain is refused', async (assert) => {
    const database = handler('database', 'db')
    const manager = new StorageQueryTaskHandlersManager([database])

    manager.swapRootHandler(handler('cache', 'cached'))
    assert.equal(await manager.execute(task()), 'cached')
    assert.throws(() => manager.swapRootHandler(database), /already in the chain/)
  })

  test('invalid handler lists are rejected', (assert) => {
    const database = handler('database', 1)

    assert.throws(() => new StorageQueryTaskHandlersManager([]), /No storage query task handlers found/)
    assert.throws(() => new StorageQueryTaskHandlersManager([{}]), /is not a handler/)
    assert.throws(() => new StorageQueryTaskHandlersManager([database, database]), /more than once/)
    assert.throws(() => database.setNextHandler(database), /its own next handler/)
  })

  test('the base handler is abstract and checks the task contract', async (assert) => {
    const StorageQueryTaskHandler = require('../src/QueryHandlers/StorageQueryTaskHandler')
    assert.throws(() => new StorageQueryTaskHandler(), /abstract/)

    try {
      await handler('x', 1).handle({ not: 'a task' })
      assert.fail('expected a TypeError')
    } catch (error) {
      assert.match(error.message, /StorageQueryTask contract/)
    }
  })
})
