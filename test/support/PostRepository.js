'use strict'

/**
 * adonis-groquel
 *
 * @license GPL-3.0-only
 * @copyright Ifeora Okechukwu <isocroft@gmail.com>
 */

const SQLDatabaseTableRepository = require('../../src/QueryRepository/SQLDatabaseTableRepository')
const { Post } = require('./models')

/**
 * @INFO: Concrete repository fixture, shaped like the README example.
 */
class PostRepository extends SQLDatabaseTableRepository {
  getRootModel () {
    return Post
  }

  async publishedThenOthers () {
    const published = this.addWhereClause(this.getQueryBuilder(), ['status', '=', 'published'])
    this.executeGetOnQuery(published.orderBy('id')).setQueryKey('posts.published.v1')

    this.executeGetOnQuery((previousResults) => this.getQueryBuilder()
      .whereNotIn('id', previousResults['posts.published.v1'].rows.map((post) => post.id))
      .orderBy('id')
    ).setQueryKey('posts.others.v1', ['posts'])

    return this.executeAllAndReturnResults()
  }

  countWhere (where) {
    return this.executeCountOnQuery(this.addWhereClauses(this.getQueryBuilder(), where))
  }

  runAll () {
    return this.executeAllAndReturnResults()
  }
}

module.exports = PostRepository
