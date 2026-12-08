/**
 * Test helpers for the knowledge base plugin test suite.
 *
 * @module dsh-agentarts-knowledge-base/test/helpers
 */

import { createServer } from 'node:http'

/**
 * Start a local HTTP stub server that records requests and responds with
 * configurable status, body, and optional delay. The server always binds
 * to 127.0.0.1 on a random port so tests can run in parallel.
 *
 * @param {object} [options]
 * @param {number} [options.status=200] - HTTP status code to respond with.
 * @param {unknown} [options.body] - JSON-serializable body (will be JSON.stringify'd).
 * @param {string} [options.rawBody] - Raw response body string; when set, `body` is ignored.
 * @param {string} [options.contentType='application/json'] - Response content-type header.
 * @param {number} [options.delayMs] - Response delay in milliseconds.
 * @returns {Promise<{url: string, requests: Array<{method: string, url: string, authorization: string, contentType: string, body: unknown}>, close: () => Promise<void>}>}
 */
export async function startStub(options = {}) {
  const requests = []
  const status = options.status ?? 200
  const delayMs = options.delayMs
  const contentType = options.contentType ?? 'application/json'

  const server = createServer((req, res) => {
    let chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      let parsed = undefined
      if (raw) {
        try {
          parsed = JSON.parse(raw)
        } catch {
          parsed = raw
        }
      }
      requests.push({
        method: req.method,
        url: req.url,
        authorization: req.headers.authorization ?? '',
        contentType: req.headers['content-type'] ?? '',
        body: parsed,
      })

      const respond = () => {
        let responseBody
        if (options.rawBody !== undefined) {
          responseBody = options.rawBody
        } else if (options.body !== undefined) {
          responseBody = JSON.stringify(options.body)
        } else {
          responseBody = '{}'
        }
        res.writeHead(status, { 'content-type': contentType })
        res.end(responseBody)
      }

      if (delayMs) {
        setTimeout(respond, delayMs)
      } else {
        respond()
      }
    })
  })

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  const url = `http://127.0.0.1:${port}`

  return {
    url,
    requests,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  }
}

/**
 * Create a mock Cordis context that records registered tools, effects, and
 * system prompt sections. The mock is intentionally minimal: it captures
 * just enough to verify plugin registration behavior.
 *
 * @returns {{tools: {register: Function, registered: Array}, effect: Function, effects: Array, get: Function, systemPrompt: {section: Function, sections: Array}, logger: {info: Function, warn: Function, calls: Array}}}
 */
export function createMockCtx() {
  const ctx = {
    tools: {
      registered: [],
      register(definition) {
        ctx.tools.registered.push(definition)
        return () => {
          const idx = ctx.tools.registered.indexOf(definition)
          if (idx !== -1) ctx.tools.registered.splice(idx, 1)
        }
      },
    },
    effects: [],
    effect(fn, label) {
      const dispose = fn()
      ctx.effects.push({ label, dispose })
    },
    systemPrompt: {
      sections: [],
      section(config) {
        ctx.systemPrompt.sections.push(config)
        return () => {
          const idx = ctx.systemPrompt.sections.indexOf(config)
          if (idx !== -1) ctx.systemPrompt.sections.splice(idx, 1)
        }
      },
    },
    get(name) {
      if (name === 'systemPrompt') return ctx.systemPrompt
      return undefined
    },
    logger: {
      calls: [],
      info(message) {
        ctx.logger.calls.push({ level: 'info', message })
      },
      warn(message) {
        ctx.logger.calls.push({ level: 'warn', message })
      },
    },
  }
  return ctx
}

/**
 * A stand-in for the IAM credential capability.
 *
 * The gateway and tool tests inject this double so the request pipeline stays
 * testable while the IAM exchange is unimplemented.
 *
 * @param {object} [options]
 * @param {string} [options.token] - the token the double presents
 * @returns {{isConfigured: boolean, authorize: Function, describe: Function}}
 */
export function createFakeAuth(options = {}) {
  const token = options.token ?? 'fake-token'
  return {
    isConfigured: true,
    authorize(request) {
      return { ...(request.headers ?? {}), authorization: `Bearer ${token}` }
    },
    describe() {
      return 'IAM credential: test double'
    },
  }
}
