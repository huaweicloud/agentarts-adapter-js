/**
 * The IAM authentication capability for the AgentArts knowledge base OpenAPI.
 *
 * The knowledge base control plane is IAM-protected: the deployment presents a
 * delegated credential — access key, secret key and delegation session token —
 * and signs every request with it. The Adapter performs the delegation
 * exchange and passes the credential in the environment; this capability signs
 * with it.
 *
 * Signing is delegated to the AgentArts SDK
 * (`@huaweicloud/agentarts-sdk/sdk/utils/signer`), so the produced signature is
 * the platform's own; nothing about the algorithm is reimplemented here.
 *
 * Only the delegated credential is accepted. Falling back to the deployment's
 * own AK/SK would bypass the scope the delegation grants.
 *
 * @module dsh-agentarts-knowledge-base/iam-auth
 */

import { randomUUID } from 'node:crypto'

/** Environment variables carrying the delegated credential. */
export const AK_ENV = 'DSH_KNOWLEDGE_BASE_AK'
export const SK_ENV = 'DSH_KNOWLEDGE_BASE_SK'
export const SECURITY_TOKEN_ENV = 'DSH_KNOWLEDGE_BASE_SECURITY_TOKEN'

/** The delegated credential is missing or unusable. */
export class IamAuthError extends Error {
  constructor(message) {
    super(message)
    this.name = 'IamAuthError'
  }
}

/**
 * Load the SDK signer lazily, so a missing SDK surfaces as a tool error
 * instead of a failed plugin activation.
 *
 * @returns {Promise<{signRequest: Function}>} the SDK signer module
 */
async function loadSigner() {
  return import('@huaweicloud/agentarts-sdk/sdk/utils/signer')
}

function trimmed(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** The IAM credential for one plugin activation. */
export class IamAuth {
  #env
  #requestId
  #loadSigner

  /**
   * @param {object} [options]
   * @param {Record<string, string|undefined>} [options.env] - environment source
   * @param {string} [options.requestId] - fixed client request id, for reproducible signatures
   * @param {() => Promise<{signRequest: Function}>} [options.loadSigner] - signer loader, for tests
   */
  constructor(options = {}) {
    this.#env = options.env ?? process.env
    this.#requestId = options.requestId ?? randomUUID()
    this.#loadSigner = options.loadSigner ?? loadSigner
  }

  /** The delegated access key. */
  get accessKey() {
    return trimmed(this.#env[AK_ENV])
  }

  /** The delegated secret key. */
  get secretKey() {
    return trimmed(this.#env[SK_ENV])
  }

  /** The delegation session token, empty when the delegation carries none. */
  get securityToken() {
    return trimmed(this.#env[SECURITY_TOKEN_ENV])
  }

  /** Whether a usable credential is available. */
  get isConfigured() {
    return this.accessKey !== '' && this.secretKey !== ''
  }

  /** The client request id this capability stamps on every request. */
  get requestId() {
    return this.#requestId
  }

  /**
   * Sign one request and return the headers to send.
   *
   * @param {object} request - the request to authenticate
   * @param {string} request.method - HTTP method
   * @param {string} request.url - absolute request URL
   * @param {Record<string, string>} [request.headers] - the caller's headers
   * @param {string} [request.body] - the exact request body bytes
   * @returns {Promise<Record<string, string>>} the headers to send
   * @throws {IamAuthError} when no credential is configured
   */
  async authorize(request) {
    if (!this.isConfigured) {
      throw new IamAuthError(
        `the delegated IAM credential is incomplete (export ${AK_ENV} and ${SK_ENV})`,
      )
    }
    const { signRequest } = await this.#loadSigner()
    // The SDK signer reads the key pair through getAk()/getSk() and the
    // delegation token from `securityToken`.
    const credentials = {
      getAk: () => this.accessKey,
      getSk: () => this.secretKey,
      securityToken: this.securityToken,
    };
    return await signRequest(
      request.method,
      request.url,
      { ...(request.headers ?? {}), 'X-Client-Request-ID': this.#requestId },
      request.body,
      [],
      credentials,
    )
  }

  /**
   * A redacted one-line summary for logs and diagnostics.
   *
   * @returns {string}
   */
  describe() {
    return this.isConfigured
      ? `IAM credential: delegated (${AK_ENV})`
      : 'IAM credential: not configured'
  }
}
