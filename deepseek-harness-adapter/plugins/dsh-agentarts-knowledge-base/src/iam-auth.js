/**
 * The IAM authentication capability for the AgentArts knowledge base OpenAPI.
 *
 * The platform delegates knowledge base access with `auth_type: "IAM"`. This
 * module owns the credential: one instance per plugin activation, the
 * credential read at call time, and one method that returns the headers to
 * send.
 *
 * The IAM exchange itself is not implemented yet, so `authorize()` refuses to
 * authenticate instead of sending an unauthenticated request. Implement the
 * exchange here; nothing else in the plugin changes.
 *
 * @module dsh-agentarts-knowledge-base/iam-auth
 */

import { randomUUID } from 'node:crypto'

/** The IAM exchange is not implemented yet. */
export class IamAuthError extends Error {
  constructor(message) {
    super(message)
    this.name = 'IamAuthError'
  }
}

/** The IAM credential for one plugin activation. */
export class IamAuth {
  #requestId
  #env
  #config

  /**
   * @param {object} [options]
   * @param {Record<string, string|undefined>} [options.env] - environment source
   * @param {object} [options.config] - the resolved configuration
   */
  constructor(options = {}) {
    this.#env = options.env ?? process.env
    this.#config = options.config ?? {}
    this.#requestId = randomUUID()
  }

  /** Whether a credential is available. */
  get isConfigured() {
    return false
  }

  /** The client request id this capability stamps on every request. */
  get requestId() {
    return this.#requestId
  }

  /**
   * Apply the IAM credential to one request and return the headers to send.
   *
   * @param {object} request - the request to authenticate
   * @param {string} request.method - HTTP method
   * @param {string} request.url - absolute request URL
   * @param {Record<string, string>} [request.headers] - the caller's headers
   * @param {string} [request.body] - the exact request body bytes
   * @returns {Record<string, string>} the headers to send
   * @throws {IamAuthError} when no credential can be presented
   */
  authorize(request) {
    throw new IamAuthError(
      'IAM authentication for the AgentArts knowledge base OpenAPI is not implemented yet; '
      + 'the request was not sent',
    )
  }

  /**
   * A redacted one-line summary for logs and diagnostics.
   *
   * @returns {string}
   */
  describe() {
    return 'IAM credential: not implemented yet'
  }
}
