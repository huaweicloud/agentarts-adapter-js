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

test('describe reports the source without revealing the delegation', () => {
  const auth = new IamAuth({ env: DELEGATION })

  const summary = auth.describe()
  assert.match(summary, /delegated/)
  assert.equal(summary.includes('workload-token'), false)
})

test('describe reports an unconfigured delegation', () => {
  const auth = new IamAuth({ env: {} })

  assert.match(auth.describe(), /not configured/)
})

// ── Exchange ──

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
    requestId: 'req-1',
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
  await assert.rejects(() => auth.exchange(), /DSH_KNOWLEDGE_BASE_WORKLOAD_ACCESS_TOKEN/)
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

test('the signed request carries the SDK signature and the delegation token', async () => {
  const identity = createIdentityDouble();
  const auth = new IamAuth({
    env: DELEGATION,
    requestId: 'req-1',
    loadIdentity: identity.loadIdentity,
  });

  const headers = await auth.authorize({
    ...REQUEST,
    headers: { ...REQUEST.headers, 'X-Sdk-Date': '20261208T120000Z' },
  })

  assert.match(headers.Authorization, /^SDK-HMAC-SHA256 Access=AKIDEXAMPLE, SignedHeaders=/)
  assert.equal(headers['X-Security-Token'], 'STSTOKEN')
  assert.equal(headers['X-Client-Request-ID'], 'req-1')
  assert.match(headers['X-Sdk-Date'], /^\d{8}T\d{6}Z$/)
  assert.equal(typeof headers['X-Sdk-Content-Sha256'], 'string')
})

test('the signed request matches the AgentArts SDK signer byte for byte', async () => {
  // A fixed date makes the signature reproducible; the expected value is the
  // one the SDK itself produces for the same request.
  const identity = createIdentityDouble();
  const auth = new IamAuth({
    env: DELEGATION,
    requestId: 'req-1',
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
