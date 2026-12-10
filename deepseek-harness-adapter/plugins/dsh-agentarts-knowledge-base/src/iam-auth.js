/**
 * The IAM authentication capability for the AgentArts knowledge base OpenAPI.
 *
 * The control plane is IAM-protected. The deployment holds an IAM delegation — a
 * workload access token — and exchanges it at the identity service for
 * delegated credentials. This capability performs that exchange per request, so
 * the delegated credential exists only for the request it signs and is never
 * the expired one.
 *
 * Signing is delegated to the AgentArts SDK
 * (`@huaweicloud/agentarts-sdk/sdk/utils/signer`), so the produced signature is
 * the platform's own; nothing about the algorithm is reimplemented here.
 *
 * @module dsh-agentarts-knowledge-base/iam-auth
 */

import { randomUUID } from 'node:crypto'

/**
 * The workload access token the platform delegates the deployment with.
 *
 * The delegation is a deployment-level capability: every component that reaches
 * an IAM-protected AgentArts control plane exchanges it for itself.
 */
export const WAT_ENV = 'DSH_AGENTARTS_WORKLOAD_ACCESS_TOKEN'
/** The credential provider the delegation names. */
export const PROVIDER_ENV = 'DSH_AGENTARTS_IAM_CREDENTIAL_PROVIDER'
/** The IAM agency session to assume. */
export const AGENCY_SESSION_ENV = 'DSH_AGENTARTS_IAM_AGENCY_SESSION'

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
 * The identity client is imported from its own module: the package's
 * `sdk/service/identity` entry point re-exports nothing.
 *
 * @returns {Promise<{IdentityClient: Function, getRegion: Function}>} the identity client
 */
export async function loadIdentity() {
  const [identity, constants] = await Promise.all([
    import('@huaweicloud/agentarts-sdk/sdk/service/identity/identity-client'),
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

/**
 * End the wait when the signal fires, even if the underlying call cannot be
 * cancelled.
 *
 * The identity service call does not take a signal, so the SDK request keeps
 * running in the background; the caller stops waiting for it.
 *
 * @param {Promise<any>} work - the call to wait for
 * @param {AbortSignal} signal - the cancellation signal
 * @returns {Promise<any>} the call's result
 */
function waitFor(work, signal) {
  if (signal.aborted) return Promise.reject(signal.reason)
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
  });
}

/** The IAM credential for one plugin activation. */
export class IamAuth {
  #env
  #newRequestId
  #loadIdentity
  #loadSigner
  #identityClient

  /**
   * @param {object} [options]
   * @param {Record<string, string|undefined>} [options.env] - environment source
   * @param {() => string} [options.newRequestId] - client request id factory, for reproducible signatures
   * @param {() => Promise<{IdentityClient: Function, getRegion: Function}>} [options.loadIdentity] - identity loader, for tests
   * @param {() => Promise<{signRequest: Function}>} [options.loadSigner] - signer loader, for tests
   */
  constructor(options = {}) {
    this.#env = options.env ?? process.env;
    this.#newRequestId = options.newRequestId ?? (() => randomUUID());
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

  /**
   * The identity service client.
   *
   * The client is built once: constructing it resolves the SDK credential chain
   * and opens the connection, which is too expensive to repeat per request.
   *
   * @returns {Promise<object>} the identity client
   */
  async #client() {
    this.#identityClient ??= (async () => {
      const { IdentityClient, getRegion } = await this.#loadIdentity();
      return new IdentityClient(getRegion(), null);
    })();
    return this.#identityClient;
  }

  /**
   * Sign one request and return the headers to send.
   *
   * @param {object} request - the request to authenticate
   * @param {string} request.method - HTTP method
   * @param {string} request.url - absolute request URL
   * @param {Record<string, string>} [request.headers] - the caller's headers
   * @param {string} [request.body] - the exact request body bytes
   * @param {AbortSignal} [signal] - the deadline and cancellation of the call
   * @returns {Promise<Record<string, string>>} the headers to send
   * @throws {IamAuthError} when the delegation is missing or the exchange fails
   */
  async authorize(request, signal) {
    const credentials = await this.exchange(signal);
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
      { ...(request.headers ?? {}), 'X-Client-Request-ID': this.#newRequestId() },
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
   * @param {AbortSignal} [signal] - the deadline and cancellation of the call
   * @returns {Promise<{accessKeyId: string, secretAccessKey: string, securityToken?: string}>} the delegated credentials
   * @throws {IamAuthError} when the delegation is incomplete or the exchange fails
   */
  async exchange(signal) {
    if (!this.isConfigured) {
      throw new IamAuthError(
        `the IAM delegation is incomplete (export ${WAT_ENV} and ${PROVIDER_ENV})`,
      );
    }
    const client = await this.#client();
    try {
      const call = client.getResourceStsToken({
        providerName: this.providerName,
        workloadAccessToken: this.workloadAccessToken,
        // The agency session is optional; an empty name is not a name.
        ...(this.agencySessionName === '' ? {} : { agencySessionName: this.agencySessionName }),
      });
      const credentials = signal === undefined ? await call : await waitFor(call, signal);
      if (typeof credentials?.accessKeyId !== 'string' || credentials.accessKeyId === '') {
        throw new IamAuthError('the identity service returned no delegated access key');
      }
      return credentials;
    } catch (cause) {
      if (cause instanceof IamAuthError) throw cause;
      // A cancelled or expired deadline is not an authentication failure.
      if (cause?.name === 'AbortError' || cause?.name === 'TimeoutError') throw cause;
      throw new IamAuthError(
        `the identity service refused the delegation: ${cause instanceof Error ? cause.message : String(cause)}.`
        + ' The deployment\'s workload access token may have expired — restart the session to obtain a new one.',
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
