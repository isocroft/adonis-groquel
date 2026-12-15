'use strict'

/**
 * adonis-groquel
 *
 * @license GPL-3.0-only
 * @copyright Ifeora Okechukwu <isocroft@gmail.com>
 */

const crypto = require('crypto')

/**
 * Small shared helpers (no runtime dependencies).
 */

/**
 * @param {String} value
 * @return {String} hex sha256
 */
function sha256 (value) {
  return crypto.createHash('sha256').update(value).digest('hex')
}

/**
 * Resolves a binding from the Adonis IoC container, or `fallback` when the
 * container (or the binding) is not available.
 *
 * @param {String} namespace
 * @param {*} [fallback]
 * @return {*}
 */
function iocUse (namespace, fallback = null) {
  try {
    const { ioc } = require('@adonisjs/fold')
    return ioc.use(namespace)
  } catch (error) {
    return fallback
  }
}

/**
 * Reads a config value through `Adonis/Src/Config`, with a default.
 *
 * @param {String} key
 * @param {*} defaultValue
 * @return {*}
 */
function config (key, defaultValue) {
  const Config = iocUse('Adonis/Src/Config')

  if (!Config || typeof Config.get !== 'function') {
    return defaultValue
  }

  const value = Config.get(key)
  return value === undefined || value === null ? defaultValue : value
}

/**
 * Whether `value` is a Lucid query builder (has a Model and a knex `query`).
 *
 * @param {*} value
 * @return {Boolean}
 */
function isLucidQueryBuilder (value) {
  return value !== null &&
    typeof value === 'object' &&
    typeof value.Model === 'function' &&
    isKnexQueryBuilder(value.query)
}

/**
 * Whether `value` is a knex query builder.
 *
 * @param {*} value
 * @return {Boolean}
 */
function isKnexQueryBuilder (value) {
  return value !== null &&
    (typeof value === 'object' || typeof value === 'function') &&
    typeof value.toSQL === 'function' &&
    Array.isArray(value._statements) &&
    value._single !== null &&
    typeof value._single === 'object'
}

/**
 * Whether `value` is a knex Raw expression.
 *
 * @param {*} value
 * @return {Boolean}
 */
function isRaw (value) {
  return value !== null &&
    typeof value === 'object' &&
    (value.isRawInstance === true || (typeof value.toSQL === 'function' && typeof value.sql === 'string'))
}

/**
 * Whether `value` is a moment.js instance (Lucid formats dates with moment).
 *
 * @param {*} value
 * @return {Boolean}
 */
function isMoment (value) {
  return value !== null &&
    typeof value === 'object' &&
    (value._isAMomentObject === true || typeof value.isValid === 'function') &&
    typeof value.toISOString === 'function' &&
    typeof value.format === 'function'
}

/**
 * "posts as p" → "posts"
 *
 * @param {String} table
 * @return {String}
 */
function stripTableAlias (table) {
  return String(table).trim().split(/\s+as\s+/i)[0].trim()
}

/**
 * Parses an RFC 7231 HTTP-date ("Sun, 13 Dec 2026 10:00:00 GMT").
 *
 * @param {String} value
 * @return {Date|null}
 */
function parseHttpDate (value) {
  const match = /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun), (\d{2}) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT$/
    .exec(String(value).trim())

  if (!match) {
    return null
  }

  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
  const date = new Date(Date.UTC(
    Number(match[4]), months.indexOf(match[3]), Number(match[2]),
    Number(match[5]), Number(match[6]), Number(match[7])
  ))

  return Number.isNaN(date.getTime()) ? null : date
}

module.exports = {
  sha256,
  iocUse,
  config,
  isLucidQueryBuilder,
  isKnexQueryBuilder,
  isRaw,
  isMoment,
  stripTableAlias,
  parseHttpDate
}
