'use strict'

/**
 * adonis-groquel
 *
 * @license GPL-3.0-only
 * @copyright Ifeora Okechukwu <isocroft@gmail.com>
 */

/**
 * @INFO: Fixture Lucid models (booted the way the IoC container boots App/Models).
 */
const Model = require('@adonisjs/lucid/src/Lucid/Model')

class Post extends Model {
  static get table () {
    return 'posts'
  }

  comments () {
    return this.hasMany(Comment)
  }
}

class Comment extends Model {
  static get table () {
    return 'comments'
  }
}

Post._bootIfNotBooted()
Comment._bootIfNotBooted()

module.exports = { Post, Comment }
