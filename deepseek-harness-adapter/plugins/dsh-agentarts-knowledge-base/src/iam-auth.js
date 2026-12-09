/**
 * The IAM authentication capability for the AgentArts knowledge base OpenAPI.
 *
 * The control plane is IAM-protected. The deployment holds an IAM delegation — a
 * workload access token — and exchanges it at the identity service for
 * delegated credentials. This capability performs that exchange per request:
 *
 * - the delegated credential is created, used to sign one request and dropped;
 *   it never reaches the environment, a file or another process;
 * - the credential in use is always the current one, so an expired delegation
 *   cannot leave a session with stale access.
 *
 * Signing is delegated to the AgentArts SDK
 * (`@huaweicloud/agentarts-sdk/sdk/utils/signer`), so the produced signature is
 * the platform's own; nothing about the algorithm is reimplemented here.
 *
 * @module dsh-agentarts-knowledge-base/iam-auth
 */

import { randomUUID } from 'node:crypto'

/** The workload access token the platform delegates the deployment with. */
export const WAT_ENV = 'DSH_KNOWLEDGE_BASE_WORKLOAD_ACCESS_TOKEN'
/** The credential provider the delegation names. */
export const PROVIDER_ENV = 'DSH_KNOWLEDGE_BASE_CREDENTIAL_PROVIDER'
/** The IAM agency session to assume. */
export const AGENCY_SESSION_ENV = 'DSH_KNOWLEDGE_BASE_AGENCY_SESSION'

/** The delegation is missing or the identity service refused the exchange. */
export class IamAuthError extends Error {
  constructor(message) {
    super(message)
    this.name = 'IamAuthError'
  }
}

/**
 * Load the SDK modules lazily, so a missing SDK surfaces as a tool error
 * instead of a failed plugin activation.
 *
 * @returns {Promise<{IdentityClient: Function, getRegion: Function}>} the identity client
 */
async function loadIdentity() {
  const [identity, constants] = await Promise.all([
    import('@huaweicloud/agentarts-sdk/sdk/service/identity'),
    import('@huaweicloud/agentarts-sdk/sdk/utils/constant'),
  ]);
  return { IdentityClient: identity.IdentityClient, getRegion: constants.getRegion };
}

/**
 * Load the SDK signer lazily.
 *
 * @returns {Promise<{signRequest: Function}>} the SDK signer module
 */
async function loadSigner() {
  return import('@huaweicloud/agentarts-sdk/sdk/utils/signer');
}

function trimmed(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/** The IAM credential for one plugin activation. */
export class IamAuth {
  #env
  #requestId
  #loadIdentity
  #loadSigner

  /**
   * @param {object} [options]
   * @param {Record<string, string|undefined>} [options.env] - environment source
   * @param {string} [options.requestId] - fixed client request id, for reproducible signatures
   * @param {() => Promise<{IdentityClient: Function, getRegion: Function}>} [options.loadIdentity] - identity loader, for tests
   * @param {() => Promise<{signRequest: Function}>} [options.loadSigner] - signer loader, for tests
   */
  constructor(options = {}) {
    this.#env = options.env ?? process.env;
    this.#requestId = options.requestId ?? randomUUID();
    this.#loadIdentity = options.loadIdentity ?? loadIdentity;
    this.#loadSigner = options.loadSigner ?? loadSigner;
  }

  /** The workload access token the platform delegates the deployment with. */
  get workloadAccessToken() {
    return trimmed(this.#env[WAT_ENV]);
  }

  /** The credential provider the delegation names. */
  get providerName() {
    return trimmed(this.#env[PROVIDER_ENV]);
  }

  /** The IAM agency session to assume. */
  get agencySessionName() {
    return trimmed(this.#env[AGENCY_SESSION_ENV]);
  }

  /** Whether the delegation is complete enough to reach the identity service. */
  get isConfigured() {
    return this.workloadAccessToken !== '' && this.providerName !== '';
  }

  /** The client request id this capability stamps on every request. */
  get requestId() {
    return this.#requestId;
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
   * @throws {IamAuthError} when the delegation is missing or the exchange fails
   */
  async authorize(request) {
    const credentials = await this.exchange();
    const { signRequest } = await this.#loadSigner();
    // The SDK signer reads the key pair through getAk()/getSk() and the
    // delegation token from `securityToken`.
    const signing = {
      getAk: () => credentials.accessKeyId,
      getSk: () => credentials.secretAccessKey,
      securityToken: credentials.securityToken,
    };
    return await signRequest(
      request.method,
      request.url,
      { ...(request.headers ?? {}), 'X-Client-Request-ID': this.#requestId },
      request.body,
      [],
      signing,
    );
  }

  /**
   * Exchange the delegation for credentials at the identity service.
   *
   * The credentials live in the returned value only: the caller signs one
   * request with them and drops them.
   *
   * @returns {Promise<{accessKeyId: string, secretAccessKey: string, securityToken?: string}>} the delegated credentials
   * @throws {IamAuthError} when the delegation is incomplete or the exchange fails
   */
  async exchange() {
    if (!this.isConfigured) {
      throw new IamAuthError(
        `the IAM delegation is incomplete (export ${WAT_ENV} and ${PROVIDER_ENV})`,
      );
    }
    const { IdentityClient, getRegion } = await this.#loadIdentity();
    try {
      const client = new IdentityClient(getRegion(), null);
      const credentials = await client.getResourceStsToken({
        providerName: this.providerName,
        workloadAccessToken: this.workloadAccessToken,
        agencySessionName: this.agencySessionName,
      });
      if (typeof credentials?.accessKeyId !== 'string' || credentials.accessKeyId === '') {
        throw new IamAuthError('the identity service returned no delegated access key');
      }
      return credentials;
    } catch (cause) {
      if (cause instanceof IamAuthError) throw cause;
      throw new IamAuthError(
        `the identity service refused the delegation: ${cause instanceof Error ? cause.message : String(cause)}`,
      );
    }
  }

  /**
   * A redacted one-line summary for logs and diagnostics.
   *
   * @returns {string}
   */
  describe() {
    return this.isConfigured
      ? 'IAM credential: delegated (exchanged per request)'
      : 'IAM credential: not configured';
  }
}
