/**
 * IAM V11-HMAC-SHA256 signing for the AgentArts memory data plane.
 *
 * Project memory (`auth_type=iam`) is authenticated by signing requests with the
 * deployment credential chain, instead of carrying a data-plane API key. The
 * signing shape mirrors the SDK's own `BaseHTTPClient._signRequestV11`: the
 * canonical request uses `UNSIGNED-PAYLOAD` and an empty canonical query line.
 *
 * The credential chain and the V11 signer come from `@huaweicloud/agentarts-sdk`,
 * which the Adapter's profile already vendors for the knowledge-base and skill
 * bundles. They are imported lazily so this plugin still loads without the SDK
 * for local `api_key` runs.
 *
 * @module dsh-agentarts-memory/iam-auth
 */

/** No signing credentials are available, or the SDK could not be loaded. */
export class IamAuthError extends Error {
  constructor(message) {
    super(message)
    this.name = 'IamAuthError'
  }
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

const GUIDANCE = 'memory IAM signing requires agentarts-sdk credentials'

function credentialsMissing(detail) {
  return detail === '' ? GUIDANCE : `${GUIDANCE}: ${detail}`
}

/** Race an SDK operation that has no AbortSignal support without losing late rejections. */
async function cancellable(work, signal) {
  if (!signal) return work
  let abort
  const cancelled = new Promise((_, reject) => {
    abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
  })
  try {
    return await Promise.race([Promise.resolve(work), cancelled])
  } finally {
    signal.removeEventListener('abort', abort)
  }
}

const REGION_LABEL = /^[a-z]{2,4}(?:-[a-z0-9]+)+-\d+$/

/** Prefer the region of the host the request actually reaches over the deployment region. */
export function regionFromEndpoint(endpoint) {
  let host = ''
  try {
    host = new URL(endpoint).hostname
  } catch {
    host = String(endpoint).replace(/^https?:\/\//i, '').split(/[/:]/)[0]
  }
  return host.split('.').find(label => REGION_LABEL.test(label)) ?? ''
}

async function loadMetadataModule() {
  return import('@huaweicloud/agentarts-sdk/sdk/utils/metadata')
}

async function loadSignerModule() {
  return import('@huaweicloud/agentarts-sdk/sdk/utils/signer-v11')
}

/**
 * Resolve the signing credentials through the SDK credential chain.
 *
 * @param {object} [options]
 * @param {() => Promise<{ak?: string, sk?: string, securityToken?: string}>} [options.credentialFactory] - credential source; defaults to the SDK chain
 * @param {() => Promise<{createCredential: Function}>} [options.loadMetadataModule] - module loader, for tests
 * @param {AbortSignal} [options.signal] - cancellation to check before starting the lookup
 * @returns {Promise<object>} the SDK credentials, accepted as-is by the V11 signer
 * @throws {IamAuthError} when no credentials are available or the SDK cannot be loaded
 */
export async function resolveSigningCredentials(options = {}) {
  const { credentialFactory, signal } = options
  const loadModule = options.loadMetadataModule ?? loadMetadataModule
  signal?.throwIfAborted()
  let credentials
  try {
    const createCredential = credentialFactory ?? (await cancellable(loadModule(), signal)).createCredential
    signal?.throwIfAborted()
    credentials = await cancellable(createCredential(), signal)
  } catch (cause) {
    signal?.throwIfAborted()
    throw new IamAuthError(credentialsMissing(messageOf(cause)))
  }
  signal?.throwIfAborted()
  if (!credentials?.ak || !credentials?.sk) {
    throw new IamAuthError(credentialsMissing(''))
  }
  return credentials
}

/**
 * Sign one request with V11-HMAC-SHA256.
 */
export class IamAuth {
  #regionId
  #credentialFactory
  #loadMetadataModule
  #loadSignerModule

  /**
   * @param {string} regionId - region for the credential scope
   * @param {object} [options]
   * @param {() => Promise<{ak?: string, sk?: string, securityToken?: string}>} [options.credentialFactory] - credential source, for tests
   * @param {() => Promise<{createCredential: Function}>} [options.loadMetadataModule] - metadata module loader, for tests
   * @param {() => Promise<{createV11Signer: Function}>} [options.loadSignerModule] - signer module loader, for tests
   */
  constructor(regionId, options = {}) {
    this.#regionId = regionId
    this.#credentialFactory = options.credentialFactory
    this.#loadMetadataModule = options.loadMetadataModule
    this.#loadSignerModule = options.loadSignerModule
  }

  /**
   * Build the signed headers for one request.
   *
   * @param {string} method - HTTP method
   * @param {string} fullUrl - absolute request URL
   * @param {Record<string, string>} [requestHeaders] - the caller's headers
   * @param {AbortSignal} [signal] - cancellation for the credential and signing steps
   * @returns {Promise<Record<string, string>>} the headers to send
   * @throws {IamAuthError} when no credentials are available or the SDK cannot be loaded
   */
  async authorize(method, fullUrl, requestHeaders, signal) {
    const credentials = await resolveSigningCredentials({
      credentialFactory: this.#credentialFactory,
      loadMetadataModule: this.#loadMetadataModule,
      signal,
    })
    signal?.throwIfAborted()
    const loadSigner = this.#loadSignerModule ?? loadSignerModule
    const { createV11Signer } = await cancellable(loadSigner(), signal)
    signal?.throwIfAborted()

    const parsed = new URL(fullUrl)
    const region = regionFromEndpoint(parsed.hostname) || this.#regionId
    if (!region) throw new IamAuthError('memory IAM signing requires the region of the endpoint')
    const headers = { ...(requestHeaders ?? {}) }
    headers['host'] = parsed.host
    headers['x-sdk-content-sha256'] = 'UNSIGNED-PAYLOAD'
    const token = credentials.securityToken ?? credentials.security_token
    if (token) headers['X-Security-Token'] = token

    const signer = createV11Signer(credentials.ak, credentials.sk, region)
    return signer.sign(method, parsed.pathname || '/', undefined, headers)
  }
}
