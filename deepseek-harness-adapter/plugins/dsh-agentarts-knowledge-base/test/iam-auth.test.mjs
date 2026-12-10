/**
 * Unit tests for the IAM authentication capability.
 *
 * The capability exchanges the IAM delegation at the identity service per
 * request: the delegated credential never leaves the request that used it.
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import {
  IamAuth,
  IamAuthError,
  loadIdentity,
  WAT_ENV,
  PROVIDER_ENV,
  AGENCY_SESSION_ENV,
} from '../src/iam-auth.js'

const REQUEST = {
  method: 'POST',
  url: 'https://agentarts.cn-north-4.myhuaweicloud.com/v1/core/knowledge-bases/123/search',
  headers: { 'content-type': 'application/json' },
  body: '{"query":"q"}',
}

const DELEGATION = {
  [WAT_ENV]: 'workload-token',
  [PROVIDER_ENV]: 'kb-provider',
  [AGENCY_SESSION_ENV]: 'agency-1',
}

/** An identity double that records the exchanges it served. */
function createIdentityDouble(credentials = {
  accessKeyId: 'AKIDEXAMPLE',
  secretAccessKey: 'SECRETEXAMPLE',
  securityToken: 'STSTOKEN',
}) {
  const exchanges = []
  class IdentityClient {
    constructor(region) {
      this.region = region
    }

    async getResourceStsToken(options) {
      exchanges.push({ region: this.region, options })
      return credentials
    }
  }
  return {
    exchanges,
    loadIdentity: async () => ({ IdentityClient, getRegion: () => 'cn-north-4' }),
  }
}

// ── SDK modules ──

test('the SDK modules the capability imports expose what it uses', async () => {
  const { IdentityClient, getRegion } = await loadIdentity()

  assert.equal(typeof IdentityClient, 'function')
  assert.equal(typeof getRegion, 'function')
  assert.equal(typeof getRegion(), 'string')
})

// ── Delegation resolution ──

test('the delegation is read from the environment', () => {
  const auth = new IamAuth({ env: DELEGATION })

  assert.equal(auth.workloadAccessToken, 'workload-token')
  assert.equal(auth.providerName, 'kb-provider')
  assert.equal(auth.agencySessionName, 'agency-1')
  assert.equal(auth.isConfigured, true)
})

test('a delegation without a provider name is not usable', () => {
  const auth = new IamAuth({ env: { [WAT_ENV]: 'workload-token' } })

  assert.equal(auth.isConfigured, false)
})

test('describe reports the delegation without revealing it', () => {
  const auth = new IamAuth({ env: DELEGATION })

  const summary = auth.describe()
  assert.match(summary, /delegated/)
  assert.equal(summary.includes('workload-token'), false)
  assert.match(new IamAuth({ env: {} }).describe(), /not configured/)
})

// ── Exchange ──

test('the exchange omits an agency session the deployment does not name', async () => {
  const identity = createIdentityDouble();
  const auth = new IamAuth({
    env: { [WAT_ENV]: 'workload-token', [PROVIDER_ENV]: 'kb-provider' },
    loadIdentity: identity.loadIdentity,
  });

  await auth.exchange()

  assert.equal('agencySessionName' in identity.exchanges[0].options, false)
})

test('the identity client is built once and reused', async () => {
  let built = 0
  const auth = new IamAuth({
    env: DELEGATION,
    loadIdentity: async () => ({
      IdentityClient: class {
        constructor() {
          built += 1
        }

        async getResourceStsToken() {
          return { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'SECRETEXAMPLE' }
        }
      },
      getRegion: () => 'cn-north-4',
    }),
  })

  await auth.exchange()
  await auth.exchange()
  await auth.exchange()

  // Building the client resolves the SDK credential chain and opens the
  // connection, which must not happen per request.
  assert.equal(built, 1)
})

test('every request carries its own client request id', async () => {
  const identity = createIdentityDouble()
  const seen = []
  const auth = new IamAuth({
    env: DELEGATION,
    loadIdentity: identity.loadIdentity,
    loadSigner: async () => ({
      signRequest: async (_method, _url, headers) => {
        seen.push(headers['X-Client-Request-ID'])
        return headers
      },
    }),
  })

  await auth.authorize(REQUEST)
  await auth.authorize(REQUEST)

  assert.equal(seen.length, 2)
  assert.notEqual(seen[0], seen[1])
  assert.match(seen[0], /[0-9a-f-]{36}/)
})

test('the exchange asks the identity service for the delegated credentials', async () => {
  const identity = createIdentityDouble();
  const auth = new IamAuth({ env: DELEGATION, loadIdentity: identity.loadIdentity })

  const credentials = await auth.exchange()

  assert.equal(credentials.accessKeyId, 'AKIDEXAMPLE')
  assert.equal(identity.exchanges.length, 1)
  assert.deepEqual(identity.exchanges[0], {
    region: 'cn-north-4',
    options: {
      providerName: 'kb-provider',
      workloadAccessToken: 'workload-token',
      agencySessionName: 'agency-1',
    },
  })
})

test('every request exchanges the delegation again', async () => {
  const identity = createIdentityDouble();
  const auth = new IamAuth({
    env: DELEGATION,
    newRequestId: () => 'req-1',
    loadIdentity: identity.loadIdentity,
    loadSigner: async () => ({ signRequest: async (_m, _u, headers) => ({ ...headers, signed: true }) }),
  })

  await auth.authorize(REQUEST)
  await auth.authorize(REQUEST)

  assert.equal(identity.exchanges.length, 2)
})

test('an incomplete delegation fails before the identity service is called', async () => {
  const identity = createIdentityDouble();
  const auth = new IamAuth({ env: {}, loadIdentity: identity.loadIdentity })

  await assert.rejects(() => auth.exchange(), IamAuthError)
  await assert.rejects(() => auth.exchange(), /DSH_AGENTARTS_WORKLOAD_ACCESS_TOKEN/)
  assert.equal(identity.exchanges.length, 0)
})

test('a refused exchange is reported as an authentication failure', async () => {
  const auth = new IamAuth({
    env: DELEGATION,
    loadIdentity: async () => ({
      IdentityClient: class {
        async getResourceStsToken() {
          throw new Error('identity service unavailable')
        }
      },
      getRegion: () => 'cn-north-4',
    }),
  });

  await assert.rejects(() => auth.exchange(), IamAuthError)
  await assert.rejects(() => auth.exchange(), /identity service unavailable/)
})

// ── Signature ──

test('the signed request matches the AgentArts SDK signer byte for byte', async () => {
  // A fixed date makes the signature reproducible; the expected value is the
  // one the SDK itself produces for the same request.
  const identity = createIdentityDouble();
  const auth = new IamAuth({
    env: DELEGATION,
    newRequestId: () => 'req-1',
    loadIdentity: identity.loadIdentity,
  });

  const headers = await auth.authorize({
    ...REQUEST,
    headers: { ...REQUEST.headers, 'X-Sdk-Date': '20261208T120000Z' },
  });

  assert.equal(
    headers.Authorization,
    'SDK-HMAC-SHA256 Access=AKIDEXAMPLE, SignedHeaders=content-type;host;x-client-request-id;'
    + 'x-sdk-content-sha256;x-sdk-date, Signature=d7203a051d40e36249d6a88acbe58b32507feedaae0e4e772f9891591bd65b9b',
  );
  assert.equal(headers['X-Sdk-Content-Sha256'], 'cf11c31927352aeaa5b9ef86ce8f95a954bcd8e6a415f8cd3922101d92dba903');
  assert.equal(headers['X-Security-Token'], 'STSTOKEN');
})

test('the signer is loaded lazily, so a missing SDK is a tool error', async () => {
  const identity = createIdentityDouble();
  const auth = new IamAuth({
    env: DELEGATION,
    loadIdentity: identity.loadIdentity,
    loadSigner: async () => {
      throw new Error('SDK not found')
    },
  });

  await assert.rejects(() => auth.authorize(REQUEST), /SDK not found/)
})

// ── Deadline and cancellation ──

test('the exchange stops waiting when the deadline fires', async () => {
  const auth = new IamAuth({
    env: DELEGATION,
    loadIdentity: async () => ({
      IdentityClient: class {
        async getResourceStsToken() {
          // The identity service never answers.
          return new Promise(() => {})
        }
      },
      getRegion: () => 'cn-north-4',
    }),
  });

  await assert.rejects(
    () => auth.exchange(AbortSignal.timeout(20)),
    (error) => error.name === 'TimeoutError',
  )
})

test('the exchange stops waiting when the caller cancels', async () => {
  const controller = new AbortController()
  const auth = new IamAuth({
    env: DELEGATION,
    loadIdentity: async () => ({
      IdentityClient: class {
        async getResourceStsToken() {
          return new Promise(() => {})
        }
      },
      getRegion: () => 'cn-north-4',
    }),
  });

  const pending = auth.exchange(controller.signal)
  controller.abort()
  // A cancellation is not an authentication failure.
  await assert.rejects(() => pending, (error) => error.name === 'AbortError' && !(error instanceof IamAuthError))
})

test('a refused delegation names the workload access token as the likely cause', async () => {
  const auth = new IamAuth({
    env: DELEGATION,
    loadIdentity: async () => ({
      IdentityClient: class {
        async getResourceStsToken() {
          throw new Error('401 Unauthorized')
        }
      },
      getRegion: () => 'cn-north-4',
    }),
  });

  await assert.rejects(() => auth.exchange(), /workload access token may have expired/)
})
