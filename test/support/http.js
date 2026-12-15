'use strict'

/**
 * adonis-groquel
 *
 * @license GPL-3.0-only
 * @copyright Ifeora Okechukwu <isocroft@gmail.com>
 */

const http = require('http')
const Request = require('@adonisjs/framework/src/Request')
const Response = require('@adonisjs/framework/src/Response')

/**
 * @INFO: A request object with the parts of Adonis' Request that Groquel uses,
 *        for handler-level tests that don't need a real HTTP server.
 */
class FakeRequest {
  constructor ({ method = 'POST', url = '/api/v1/posts', body = {}, headers = {} } = {}) {
    this._method = method
    this._url = url
    this._body = body
    this._headers = Object.assign({}, headers)
  }

  method () { return this._method }
  url () { return this._url.split('?')[0] }
  originalUrl () { return this._url }
  protocol () { return 'https' }
  hostname () { return 'example.com' }
  raw () { return JSON.stringify(this._body) }
  post () { return this._body }
  header (name) { return this._headers[name.toLowerCase()] }
}

/**
 * Sends one HTTP request through `middleware.handle()` and a controller, using
 * Adonis' real Request/Response classes on a real Node server.
 *
 * @param {Object} options
 * @param {Object} options.Config
 * @param {Object} options.middleware
 * @param {Function} options.controller  ({ request, response }) => value (sent as body)
 * @param {String} [options.method]
 * @param {String} [options.url]
 * @param {Object|String} [options.body]
 * @param {Object} [options.headers]
 * @param {Array} [options.properties]  middleware arguments
 * @param {String} [options.routeName]
 * @return {Promise<{status: Number, headers: Object, body: String, json: *}>}
 */
function send (options) {
  const body = options.body === undefined ? { amount: 100 } : options.body
  const payload = typeof body === 'string' ? body : JSON.stringify(body)

  return new Promise((resolve, reject) => {
    const server = http.createServer(async (req, res) => {
      const request = new Request(req, res, options.Config)
      request._raw = payload
      request.body = typeof body === 'string' ? {} : body

      const response = new Response(request, options.Config)
      const ctx = { request, response, route: options.routeName ? { name: options.routeName } : null }

      try {
        await options.middleware.handle(ctx, async () => {
          const returned = await options.controller(ctx)
          if (returned !== undefined) {
            response.send(returned)
          }
        }, options.properties || [])
        response.end()
      } catch (error) {
        res.statusCode = 500
        res.end(JSON.stringify({ thrown: error.message }))
      }
    })

    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      const client = http.request({
        host: '127.0.0.1',
        port,
        method: options.method || 'POST',
        path: options.url || '/payments',
        headers: Object.assign({ 'content-type': 'application/json' }, options.headers || {})
      }, (res) => {
        let text = ''
        res.on('data', (chunk) => { text += chunk })
        res.on('end', () => {
          server.close()
          let json = null
          try { json = JSON.parse(text) } catch (error) {}
          resolve({ status: res.statusCode, headers: res.headers, body: text, json })
        })
      })

      client.on('error', (error) => { server.close(); reject(error) })
      client.end(payload)
    })
  })
}

module.exports = { FakeRequest, send }
