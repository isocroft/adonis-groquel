'use strict'

/**
 * adonis-groquel
 *
 * @license GPL-3.0-only
 * @copyright Ifeora Okechukwu <isocroft@gmail.com>
 */

const StorageQueryTaskHandlersManager = require('../QueryHandlerSupport/StorageQueryTaskHandlersManager')
const FluentSQLQueryBuilderExecutor = require('./FluentSQLQueryBuilderExecutor')
const { iocUse } = require('../Support/helpers')

/**
 * Base class for one repository per Lucid model (port of the PHP
 * `SQLDatabaseTableRepository`).
 *
 * Protected-by-convention helpers record tasks; nothing runs until
 * executeAllAndReturnResults(), which runs every recorded task in one
 * transaction on the model's connection.
 *
 *   class PostRepository extends SQLDatabaseTableRepository {
 *     getRootModel () { return use('App/Models/Post') }
 *
 *     async published () {
 *       const query = this.addWhereClause(this.getQueryBuilder(), ['status', '=', 'published'])
 *       this.executeGetOnQuery(query.orderBy('id', 'desc')).setQueryKey('posts.published.v1')
 *       return (await this.executeAllAndReturnResults())['posts.published.v1']
 *     }
 *   }
 *
 * @class SQLDatabaseTableRepository
 */
class SQLDatabaseTableRepository {
  /**
   * @param {Array} storageQueryHandlers  e.g. `use('Groquel').handlers()`
   * @param {Function} [Model]  must be (a subclass of) getRootModel()
   * @param {Object} [options]
   * @param {Object} [options.Database]
   * @param {Object} [options.journal]  TransactionCacheJournal (defaults to Groquel's)
   */
  constructor (storageQueryHandlers = [], Model = null, options = {}) {
    if (new.target === SQLDatabaseTableRepository) {
      throw new TypeError('SQLDatabaseTableRepository is abstract; extend it')
    }

    const RootModel = this.getRootModel()

    if (typeof RootModel !== 'function' || typeof RootModel.query !== 'function') {
      throw new TypeError(`${this.constructor.name}.getRootModel() must return a Lucid model class`)
    }

    if (Model !== null && Model !== RootModel && !(Model.prototype instanceof RootModel)) {
      throw new TypeError(`RootModel is not (a subclass of) ${RootModel.name}`)
    }

    this.Model = Model || RootModel

    const groquel = iocUse('Adonis/Addons/Groquel')
    const journal = options.journal || (groquel ? groquel.journal : null)

    this.executor = new FluentSQLQueryBuilderExecutor(
      new StorageQueryTaskHandlersManager(storageQueryHandlers),
      { Database: options.Database, connection: this.Model.connection || '', journal }
    )
  }

  /**
   * The Lucid model class this repository serves.
   *
   * @abstract
   * @return {Function}
   */
  getRootModel () {
    throw new Error(`${this.constructor.name} must implement getRootModel()`)
  }

  /**
   * @return {String}
   */
  getTableName () {
    return this.Model.prefix ? `${this.Model.prefix}${this.Model.table}` : this.Model.table
  }

  /**
   * A fresh Lucid query builder for the model.
   *
   * @return {Object}
   */
  getQueryBuilder () {
    return this.Model.query()
  }

  /**
   * @return {String}
   */
  getLastExecutedSQLQueryAsString () {
    return this.executor.getLastExecutedSQLQueryAsString()
  }

  /**
   * Puts a handler in front of the chain (and drops tasks not yet run).
   *
   * @param {Object} newRootHandler
   * @return {void}
   */
  setNewRootHandler (newRootHandler) {
    this.executor.setNewRootHandler(newRootHandler)
  }

  /**
   * Runs `listener` whenever a batch from this repository rolls back.
   *
   * @param {Function} listener  receives a QueryTransactionRolledBack
   * @return {void}
   */
  onTransactionRollback (listener) {
    this.executor.addRollbackListener(listener)
  }

  /* ---------------- where helpers ---------------- */

  /**
   * Every column matches: `(a op v AND b op v …)`.
   *
   * @param {Object} queryBuilder
   * @param {String[]} columns
   * @param {String} operator
   * @param {*} value
   * @return {Object}
   */
  whereAll (queryBuilder, columns, operator, value) {
    return queryBuilder.where(function () {
      columns.forEach((column) => this.where(column, operator, value))
    })
  }

  /**
   * Any column matches: `(a op v OR b op v …)`.
   *
   * @return {Object}
   */
  whereAny (queryBuilder, columns, operator, value) {
    return queryBuilder.where(function () {
      columns.forEach((column) => this.orWhere(column, operator, value))
    })
  }

  /**
   * No column matches: `NOT (a op v OR b op v …)`.
   *
   * @return {Object}
   */
  whereNone (queryBuilder, columns, operator, value) {
    return queryBuilder.whereNot(function () {
      columns.forEach((column) => this.orWhere(column, operator, value))
    })
  }

  /**
   * Applies a callback of conditions. knex calls it with the nested builder
   * as `this` and as its argument.
   *
   * @param {Object} queryBuilder
   * @param {Function} [whereClausesCallback]
   * @return {Object}
   */
  addWhereClauses (queryBuilder, whereClausesCallback = null) {
    return typeof whereClausesCallback === 'function'
      ? queryBuilder.where(whereClausesCallback)
      : queryBuilder
  }

  /**
   * @param {Object} queryBuilder
   * @param {Function} [whereClausesCallback]
   * @return {Object}
   */
  addOrWhereClauses (queryBuilder, whereClausesCallback = null) {
    return typeof whereClausesCallback === 'function'
      ? queryBuilder.orWhere(whereClausesCallback)
      : queryBuilder
  }

  /**
   * A single `where`, e.g. `['status', '=', 'published']`.
   *
   * @param {Object} queryBuilder
   * @param {Array} [whereClauseDetails]
   * @return {Object}
   */
  addWhereClause (queryBuilder, whereClauseDetails = []) {
    return Array.isArray(whereClauseDetails) && whereClauseDetails.length > 0
      ? queryBuilder.where(...whereClauseDetails)
      : queryBuilder
  }

  /**
   * Eager-loads relations: `'comments'`, `['comments', 'author']` or
   * `{ comments: (builder) => builder.orderBy('id') }`.
   *
   * @param {Object} queryBuilder  Lucid query builder
   * @param {String|String[]|Object} [relations]
   * @return {Object}
   */
  withRelation (queryBuilder, relations = []) {
    if (typeof relations === 'string') {
      return queryBuilder.with(relations)
    }

    if (Array.isArray(relations)) {
      relations.forEach((relation) => queryBuilder.with(relation))
      return queryBuilder
    }

    Object.keys(relations || {}).forEach((relation) => queryBuilder.with(relation, relations[relation]))
    return queryBuilder
  }

  /* ---------------- task recorders ---------------- */

  /**
   * @param {Object|Function} queryBuilder
   * @return {LucidQueryBuilderTask}
   */
  executeGetOnQuery (queryBuilder) {
    return this.executor.recordExecutorBuilderTask(queryBuilder, 'fetch')
  }

  executeFirstOnQuery (queryBuilder) {
    return this.executor.recordExecutorBuilderTask(queryBuilder, 'first')
  }

  executeCountOnQuery (queryBuilder) {
    return this.executor.recordExecutorBuilderTask(queryBuilder, 'getCount')
  }

  executeExistsOnQuery (queryBuilder) {
    return this.executor.recordExecutorBuilderTask(queryBuilder, 'exists')
  }

  executeDoesntExistOnQuery (queryBuilder) {
    return this.executor.recordExecutorBuilderTask(queryBuilder, 'doesntExist')
  }

  /**
   * @param {Object} queryBuilder
   * @param {Object|Object[]} values
   * @return {LucidQueryBuilderTask}
   */
  executeInsertOnQuery (queryBuilder, values) {
    return this.executor.recordExecutorBuilderTask(queryBuilder, 'insert', [values])
  }

  executeUpdateOnQuery (queryBuilder, values) {
    return this.executor.recordExecutorBuilderTask(queryBuilder, 'update', [values])
  }

  executeDeleteOnQuery (queryBuilder) {
    return this.executor.recordExecutorBuilderTask(queryBuilder, 'delete')
  }

  /* ---------------- shortcuts ---------------- */

  /**
   * @param {String[]} [columnsToFetch]
   * @param {Function} [whereClausesCallback]
   * @return {LucidQueryBuilderTask}
   */
  fetchAllWhereCallback (columnsToFetch = ['*'], whereClausesCallback = null) {
    const columns = Array.isArray(columnsToFetch) && columnsToFetch.length > 0 ? columnsToFetch : ['*']
    const queryBuilder = this.addWhereClauses(this.getQueryBuilder(), whereClausesCallback).select(columns)

    return this.executeGetOnQuery(queryBuilder)
  }

  /**
   * @param {Object} rowsToUpdate
   * @param {Function} [whereClausesCallback]
   * @return {LucidQueryBuilderTask}
   */
  modify (rowsToUpdate = {}, whereClausesCallback = null) {
    if (!rowsToUpdate || Object.keys(rowsToUpdate).length === 0) {
      throw new Error('Cannot proceed with sql query; No rows to update found')
    }

    return this.executeUpdateOnQuery(
      this.addWhereClauses(this.getQueryBuilder(), whereClausesCallback),
      rowsToUpdate
    )
  }

  /**
   * @return {LucidQueryBuilderTask}
   */
  fetchFirst () {
    return this.executeFirstOnQuery(this.getQueryBuilder())
  }

  /**
   * @param {Function} [whereClausesCallback]
   * @return {LucidQueryBuilderTask}
   */
  addWhereCallback (whereClausesCallback = null) {
    return this.executeGetOnQuery(this.addWhereClauses(this.getQueryBuilder(), whereClausesCallback))
  }

  /**
   * Runs every recorded task in one transaction.
   *
   * @return {Promise<Object>}
   */
  executeAllAndReturnResults () {
    return this.executor.extractExecutorResults()
  }
}

module.exports = SQLDatabaseTableRepository
