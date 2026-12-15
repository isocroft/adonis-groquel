'use strict'

/**
 * adonis-groquel
 *
 * @license GPL-3.0-only
 * @copyright Ifeora Okechukwu <isocroft@gmail.com>
 */

const path = require('path')

/**
 * Run by `adonis install adonis-groquel`.
 *
 * @param {Object} cli
 * @return {Promise<void>}
 */
module.exports = async function (cli) {
  try {
    await cli.makeConfig('groquel.js', path.join(__dirname, './config/groquel.js'))
    cli.command.completed('create', 'config/groquel.js')
  } catch (error) {
    // @NOTE: ignore if config/groquel.js already exists
  }

  try {
    const name = `${Date.now()}_groquel_idempotency_keys_schema.js`
    await cli.copy(
      path.join(__dirname, './templates/groquel_idempotency_keys_schema.js'),
      path.join(cli.helpers.migrationsPath(), name)
    )
    cli.command.completed('create', `database/migrations/${name}`)
  } catch (error) {
    // @NOTE: ignore if the migration can't be copied; it can be copied by hand from templates/
  }
}
