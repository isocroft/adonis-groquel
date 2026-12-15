'use strict'

/**
 * adonis-groquel
 *
 * @license GPL-3.0-only
 * @copyright Ifeora Okechukwu <isocroft@gmail.com>
 */

const { config, iocUse, isMoment } = require('../Support/helpers')

const ENVELOPE_VERSION = 1

/**
 * Model classes seen by this process, by name.
 *
 * @type {Map<String, Function>}
 */
const registry = new Map()

/**
 * Serializes query results so a replay (or a cache hit) returns the same
 * JavaScript types as the first execution.
 *
 * @INFO: The stored JSON is an envelope, `{"__groquel": 1, "value": <node>}`.
 *        Every node records its type (`t`):
 *
 *        | t          | Rebuilt as                                            |
 *        |------------|-------------------------------------------------------|
 *        | scalar     | string / number / boolean / null                      |
 *        | bigint     | BigInt                                                |
 *        | array      | Array                                                 |
 *        | object     | plain object (e.g. rows from `Database.table()`)      |
 *        | date       | Date                                                  |
 *        | moment     | moment instance                                       |
 *        | buffer     | Buffer                                                |
 *        | model      | the Lucid model: attributes, `$persisted`, relations  |
 *        | serializer | the model's Serializer (what `fetch()` returns)       |
 *        | json       | the JSON form of any other object with toJSON()       |
 *
 * @NOTE: JavaScript classes can't be found by name, so models are resolved
 *        through a registry: every model this process encodes is registered
 *        automatically, others with ResultCodec.registerModel(Model), and the
 *        IoC container is tried last (`<groquel.models.namespace>/<Name>`,
 *        default "App/Models/Post").
 *
 * @class ResultCodec
 */
class ResultCodec {
  /**
   * @param {*} result
   * @return {String}
   */
  static encode (result) {
    return JSON.stringify({ __groquel: ENVELOPE_VERSION, value: encodeNode(result) })
  }

  /**
   * @param {String|null} stored
   * @return {*}
   */
  static decode (stored) {
    if (stored === null || stored === undefined) {
      return null
    }

    let payload

    try {
      payload = JSON.parse(stored)
    } catch (error) {
      const invalid = new Error('The stored Groquel value contains invalid JSON')
      invalid.cause = error
      throw invalid
    }

    if (payload === null || typeof payload !== 'object' || payload.__groquel !== ENVELOPE_VERSION) {
      return payload
    }

    return decodeNode(payload.value)
  }

  /**
   * Makes a model class resolvable when decoding.
   *
   * @param {Function} Model
   * @return {void}
   */
  static registerModel (Model) {
    if (typeof Model !== 'function' || !Model.name) {
      throw new TypeError('registerModel() expects a Lucid model class')
    }

    registry.set(Model.name, Model)
  }

  /**
   * Clears the model registry (tests).
   *
   * @return {void}
   */
  static flushRegistry () {
    registry.clear()
  }
}

/**
 * @param {*} value
 * @return {Boolean}
 */
function isLucidModel (value) {
  return value !== null &&
    typeof value === 'object' &&
    value.$attributes !== undefined &&
    typeof value.$persisted === 'boolean' &&
    typeof value.constructor === 'function' &&
    typeof value.constructor.query === 'function'
}

/**
 * @param {*} value
 * @return {Boolean}
 */
function isLucidSerializer (value) {
  return value !== null &&
    typeof value === 'object' &&
    Array.isArray(value.rows) &&
    typeof value.toJSON === 'function' &&
    typeof value.isOne === 'boolean'
}

/**
 * @param {Object} items
 * @param {Array} path  ancestors of `items`
 * @return {Array}
 */
function encodePairs (items, path) {
  return Object.keys(items).map((key) => [key, encodeNode(items[key], path)])
}

/**
 * @param {*} value
 * @param {Array} [path]  ancestor objects, to detect circular references
 * @return {Object}
 */
function encodeNode (value, path = []) {
  if (value === undefined || value === null) {
    return { t: 'scalar', v: null }
  }

  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new TypeError('NaN and Infinity cannot be stored by Groquel')
    }
    return { t: 'scalar', v: value }
  }

  if (typeof value === 'string' || typeof value === 'boolean') {
    return { t: 'scalar', v: value }
  }

  if (typeof value === 'bigint') {
    return { t: 'bigint', v: value.toString() }
  }

  if (typeof value === 'function' || typeof value === 'symbol') {
    throw new TypeError(`A ${typeof value} cannot be stored by Groquel`)
  }

  if (path.includes(value)) {
    throw new TypeError('A value with a circular reference cannot be stored by Groquel')
  }

  const inner = path.concat([value])

  if (Array.isArray(value)) {
    return { t: 'array', v: value.map((item) => encodeNode(item, inner)) }
  }

  if (value instanceof Date) {
    return { t: 'date', v: value.toISOString() }
  }

  if (isMoment(value)) {
    return { t: 'moment', v: value.toISOString() }
  }

  if (Buffer.isBuffer(value)) {
    return { t: 'buffer', v: value.toString('base64') }
  }

  if (isLucidModel(value)) {
    ResultCodec.registerModel(value.constructor)

    return {
      t: 'model',
      c: value.constructor.name,
      p: value.$persisted,
      a: encodePairs(value.$attributes, inner),
      r: encodePairs(value.$relations || {}, inner),
      s: encodePairs(value.$sideLoaded || {}, inner)
    }
  }

  if (isLucidSerializer(value)) {
    return {
      t: 'serializer',
      rows: value.rows.map((row) => encodeNode(row, inner)),
      pages: value.pages === undefined ? null : encodeNode(value.pages, inner),
      one: value.isOne
    }
  }

  const prototype = Object.getPrototypeOf(value)

  if (prototype === Object.prototype || prototype === null) {
    return { t: 'object', v: encodePairs(value, inner) }
  }

  /*
   * @HINT: Any other class instance (e.g. the pg driver's `Result`, which is
   *        what knex `insert()` resolves to on PostgreSQL without returning())
   *        is stored by its JSON form, or by its public data: own enumerable
   *        fields, skipping functions and "_private" ones.
   */
  const jsonForm = typeof value.toJSON === 'function' ? value.toJSON() : publicData(value)
  return { t: 'json', c: value.constructor ? value.constructor.name : 'Object', v: encodeNode(jsonForm, inner) }
}

/**
 * @param {Object} value
 * @return {Object}
 */
function publicData (value) {
  const data = {}

  for (const key of Object.keys(value)) {
    const item = value[key]

    if (key.startsWith('_') || typeof item === 'function' || typeof item === 'symbol') {
      continue
    }

    data[key] = item
  }

  return data
}

/**
 * @param {Array} pairs
 * @return {Object}
 */
function decodePairs (pairs) {
  const items = {}

  for (const [key, node] of pairs) {
    items[key] = decodeNode(node)
  }

  return items
}

/**
 * @param {String} name
 * @return {Function}
 */
function resolveModel (name) {
  if (registry.has(name)) {
    return registry.get(name)
  }

  const namespace = config('groquel.models.namespace', 'App/Models')
  const Model = iocUse(`${namespace}/${name}`)

  if (typeof Model === 'function' && typeof Model.query === 'function') {
    registry.set(name, Model)
    return Model
  }

  throw new Error(
    `The stored Groquel value references model "${name}", which is not registered. ` +
    'Call ResultCodec.registerModel() for it, or set groquel.models.namespace.'
  )
}

/**
 * @param {Object} node
 * @return {*}
 */
function decodeNode (node) {
  switch (node && node.t) {
    case 'scalar':
      return node.v

    case 'bigint':
      return BigInt(node.v)

    case 'array':
      return node.v.map(decodeNode)

    case 'object':
      return decodePairs(node.v)

    case 'date':
      return new Date(node.v)

    case 'moment': {
      const moment = require('moment')
      return moment(node.v)
    }

    case 'buffer':
      return Buffer.from(node.v, 'base64')

    case 'model': {
      const Model = resolveModel(node.c)
      const model = new Model()

      model.newUp(decodePairs(node.a))
      model.$persisted = node.p === true

      const relations = decodePairs(node.r)
      for (const relation of Object.keys(relations)) {
        model.$relations[relation] = relations[relation]
      }

      model.$sideLoaded = decodePairs(node.s)

      return model
    }

    case 'serializer': {
      const rows = node.rows.map(decodeNode)
      const first = rows.find((row) => row && row.constructor && row.constructor.Serializer)
      const Serializer = first ? first.constructor.Serializer : require('@adonisjs/lucid/src/Lucid/Serializers/Vanilla')
      const pages = node.pages === null ? undefined : decodeNode(node.pages)

      return new Serializer(rows, pages, node.one)
    }

    case 'json':
      return decodeNode(node.v)
  }

  throw new Error('The stored Groquel value has an unknown value type')
}

ResultCodec.ENVELOPE_VERSION = ENVELOPE_VERSION

module.exports = ResultCodec
