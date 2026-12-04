/**
 * A dependency-free A2A 1.0 JSON-RPC client.
 *
 * The plugin deliberately mirrors what the adapter's own `createA2aService`
 * exposes (the AgentArts A2A 1.0 profile): agent-card discovery,
 * `SendMessage`, `GetTask` and `CancelTask` over JSON-RPC. It does not speak
 * gRPC or the 0.3 text profile; those are rejected with a clear error rather
 * than guessed at.
 *
 * The wire format is proto-JSON, so enums are `ROLE_USER` / `TASK_STATE_*` and
 * a oneof result arrives as `{ task }` or `{ message }`.
 *
 * @module dsh-agentarts-coordinator/client
 */

import { randomUUID } from 'node:crypto'

import { validateUrl } from './config.js'

/** A failure that is already phrased for the model or the operator. */
export class A2AError extends Error {
  /**
   * @param {string} message - human-readable reason
   * @param {{code?: string|number, status?: number, cause?: unknown}} [options]
   */
  constructor(message, options = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'A2AError'
    if (options.code !== undefined) this.code = options.code
    if (options.status !== undefined) this.status = options.status
  }
}

/** The JSON-RPC envelope id only needs to be unique per process. */
let nextId = 1

function abortError() {
  const error = new Error('the A2A call was cancelled')
  error.name = 'AbortError'
  return error
}

/**
 * Compose a caller signal with a per-request deadline.
 *
 * @param {AbortSignal|undefined} signal - parent signal (`exec.signal`)
 * @param {number} ms - deadline in milliseconds; `0` disables it
 * @returns {{signal: AbortSignal|undefined, dispose: () => void}}
 */
function deadline(signal, ms) {
  if (!(ms > 0)) return { signal, dispose() {} }
  const controller = new AbortController()
  const onAbort = () => controller.abort(signal?.reason)
  const timer = setTimeout(() => controller.abort(Object.assign(new Error('timeout'), { name: 'TimeoutError' })), ms)
  if (signal !== undefined) {
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
  }
  return {
    signal: controller.signal,
    dispose() {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    },
  }
}

/**
 * A2A client for configured agents.
 */
export class A2AClient {
  /**
   * @param {{fetchImpl?: typeof fetch, requestTimeoutMs?: number, cardCacheMs?: number,
   *   env?: Record<string, string|undefined>, now?: () => number}} [options]
   */
  constructor(options = {}) {
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30000
    this.cardCacheMs = options.cardCacheMs ?? 300000
    this.env = options.env ?? process.env
    this.now = options.now ?? (() => Date.now())
    /** @type {Map<string, {at: number, card: object}>} */
    this.cards = new Map()
  }

  /**
   * Resolve the bearer token for one agent.
   *
   * `tokenEnv` is resolved on every call, so rotating the environment value
   * does not need a plugin reload.
   *
   * @param {object} agent - normalized agent
   * @returns {string|undefined}
   */
  token(agent) {
    if (agent.tokenEnv !== undefined) {
      const value = this.env[agent.tokenEnv]
      if (typeof value !== 'string' || value.trim() === '') {
        throw new A2AError(
          `A2A agent "${agent.name}" needs the environment variable ${agent.tokenEnv}, which is not set`,
          { code: 'MISSING_TOKEN' },
        )
      }
      return value.trim()
    }
    return agent.token
  }

  /**
   * Fetch (and cache) an agent card.
   *
   * @param {object} agent - normalized agent
   * @param {{refresh?: boolean, signal?: AbortSignal}} [options]
   * @returns {Promise<object>}
   */
  async card(agent, options = {}) {
    const cached = this.cards.get(agent.cardUrl)
    if (options.refresh !== true && cached !== undefined && this.now() - cached.at < this.cardCacheMs) {
      return cached.card
    }

    const token = this.token(agent)
    const limit = deadline(options.signal, this.requestTimeoutMs)
    try {
      const response = await this.fetchImpl(agent.cardUrl, {
        method: 'GET',
        headers: {
          accept: 'application/json',
          'a2a-version': '1.0',
          ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
        },
        signal: limit.signal,
      })
      if (!response.ok) {
        throw new A2AError(
          `agent card for "${agent.name}" answered ${response.status}; ` +
            'the card may require authentication (configure tokenEnv)',
          { status: response.status },
        )
      }
      const card = await response.json().catch(() => undefined)
      if (card === null || typeof card !== 'object' || Array.isArray(card)) {
        throw new A2AError(`agent card for "${agent.name}" is not a JSON object`)
      }
      this.cards.set(agent.cardUrl, { at: this.now(), card })
      return card
    } catch (error) {
      throw this.describeFailure(agent, 'agent card', error, options.signal)
    } finally {
      limit.dispose()
    }
  }

  /**
   * Resolve the JSON-RPC endpoint for an agent.
   *
   * An explicit `endpoint` wins and skips discovery; otherwise the card's
   * `supportedInterfaces` entry with `protocolBinding: JSONRPC` is used.
   *
   * @param {object} agent - normalized agent
   * @param {{signal?: AbortSignal, refresh?: boolean}} [options]
   * @returns {Promise<string>}
   */
  async endpoint(agent, options = {}) {
    if (agent.endpoint !== undefined) return agent.endpoint
    const card = await this.card(agent, options)
    const interfaces = Array.isArray(card.supportedInterfaces) ? card.supportedInterfaces : []
    const match = interfaces.find(
      (entry) => String(entry?.protocolBinding ?? '').toUpperCase() === 'JSONRPC',
    )
    if (match === undefined) {
      const advertised = interfaces
        .map((entry) => String(entry?.protocolBinding ?? ''))
        .filter((value) => value !== '')
      throw new A2AError(
        `A2A agent "${agent.name}" does not advertise a JSONRPC interface` +
          (advertised.length === 0 ? '' : ` (advertised: ${advertised.join(', ')})`),
        { code: 'UNSUPPORTED_BINDING' },
      )
    }
    const url = validateUrl(match.url)
    if (url.error !== undefined) {
      throw new A2AError(`A2A agent "${agent.name}" advertises an invalid interface URL: ${url.error}`)
    }
    return url.url
  }

  /**
   * Send one text message.
   *
   * @param {object} agent - normalized agent
   * @param {{text: string, contextId?: string, taskId?: string, returnImmediately?: boolean}} message
   * @param {{signal?: AbortSignal}} [options]
   * @returns {Promise<{task?: object, message?: object}>}
   */
  async sendMessage(agent, message, options = {}) {
    const params = {
      message: {
        messageId: randomUUID(),
        role: 'ROLE_USER',
        parts: [{ text: message.text }],
        ...(message.contextId === undefined ? {} : { contextId: message.contextId }),
        ...(message.taskId === undefined ? {} : { taskId: message.taskId }),
      },
      configuration: { returnImmediately: message.returnImmediately !== false },
    }
    return this.rpc(agent, 'SendMessage', params, options)
  }

  /**
   * @param {object} agent - normalized agent
   * @param {string} taskId - task id
   * @param {{signal?: AbortSignal}} [options]
   * @returns {Promise<object>} task
   */
  async getTask(agent, taskId, options = {}) {
    return this.rpc(agent, 'GetTask', { id: taskId }, options)
  }

  /**
   * @param {object} agent - normalized agent
   * @param {string} taskId - task id
   * @param {{signal?: AbortSignal}} [options]
   * @returns {Promise<object>} task
   */
  async cancelTask(agent, taskId, options = {}) {
    return this.rpc(agent, 'CancelTask', { id: taskId }, options)
  }

  /**
   * Perform one JSON-RPC call.
   *
   * @param {object} agent - normalized agent
   * @param {string} method - `SendMessage` | `GetTask` | `CancelTask`
   * @param {object} params - method parameters
   * @param {{signal?: AbortSignal}} [options]
   * @returns {Promise<any>} the `result` member
   */
  async rpc(agent, method, params, options = {}) {
    const url = await this.endpoint(agent, { signal: options.signal })
    const token = this.token(agent)
    const limit = deadline(options.signal, this.requestTimeoutMs)
    try {
      const response = await this.fetchImpl(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          'a2a-version': '1.0',
          ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: nextId++, method, params }),
        signal: limit.signal,
      })
      const body = await response.text().catch(() => '')
      if (!response.ok) {
        const detail = body.trim() === '' ? '' : `: ${body.trim().slice(0, 300)}`
        throw new A2AError(
          `A2A agent "${agent.name}" answered HTTP ${response.status}${detail}`,
          { status: response.status },
        )
      }
      let payload
      try {
        payload = JSON.parse(body)
      } catch {
        throw new A2AError(`A2A agent "${agent.name}" returned a non-JSON response for ${method}`)
      }
      if (payload === null || typeof payload !== 'object') {
        throw new A2AError(`A2A agent "${agent.name}" returned an invalid JSON-RPC response`)
      }
      if (payload.error !== undefined && payload.error !== null) {
        const code = payload.error.code
        const message = String(payload.error.message ?? 'unknown error').slice(0, 300)
        throw new A2AError(
          `A2A agent "${agent.name}" rejected ${method} (${String(code ?? 'error')}): ${message}`,
          { code },
        )
      }
      if (!Object.hasOwn(payload, 'result')) {
        throw new A2AError(`A2A agent "${agent.name}" returned no result for ${method}`)
      }
      return payload.result
    } catch (error) {
      throw this.describeFailure(agent, method, error, options.signal)
    } finally {
      limit.dispose()
    }
  }

  /**
   * Turn a low-level failure into one clear sentence, without losing the
   * distinction between "the caller cancelled" and "the agent timed out".
   *
   * @param {object} agent - normalized agent
   * @param {string} what - card or method name
   * @param {unknown} error - thrown value
   * @param {AbortSignal|undefined} signal - parent signal
   * @returns {Error}
   */
  describeFailure(agent, what, error, signal) {
    if (error instanceof A2AError) return error
    const cancelled = signal !== undefined && signal.aborted
    if (error !== null && typeof error === 'object' && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
      if (cancelled) return abortError()
      return new A2AError(
        `A2A agent "${agent.name}" did not answer ${what} within ${this.requestTimeoutMs}ms`,
        { code: 'TIMEOUT' },
      )
    }
    const detail = error instanceof Error ? error.message : String(error)
    return new A2AError(`cannot reach A2A agent "${agent.name}" for ${what}: ${detail}`, {
      cause: error,
    })
  }
}
