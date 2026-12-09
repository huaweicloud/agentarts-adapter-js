/**
 * Unit tests for the IAM authentication capability.
 *
 * The capability signs with the delegated credential through the AgentArts SDK,
 * so the signature it produces is the platform's own.
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import { IamAuth, IamAuthError, AK_ENV, SK_ENV, SECURITY_TOKEN_ENV } from '../src/iam-auth.js'

const REQUEST = {
  method: 'POST',
  url: 'https://agentarts.cn-north-4.myhuaweicloud.com/v1/core/knowledge-bases/123/search',
  headers: { 'content-type': 'application/json' },
  body: '{"query":"q"}',
}

const DELEGATED = {
  [AK_ENV]: 'AKIDEXAMPLE',
  [SK_ENV]: 'SECRETEXAMPLE',
  [SECURITY_TOKEN_ENV]: 'STSTOKEN',
}

// ── Credential resolution ──

test('the delegated credential is read from the environment', () => {
  const auth = new IamAuth({ env: DELEGATED })

  assert.equal(auth.accessKey, 'AKIDEXAMPLE')
  assert.equal(auth.secretKey, 'SECRETEXAMPLE')
  assert.equal(auth.securityToken, 'STSTOKEN')
  assert.equal(auth.isConfigured, true)
})

test('the environment is read at call time, so a rotated credential is picked up', () => {
  const env = { ...DELEGATED }
  const auth = new IamAuth({ env })

  assert.equal(auth.accessKey, 'AKIDEXAMPLE')
  env[AK_ENV] = 'ROTATED'
  assert.equal(auth.accessKey, 'ROTATED')
})

test('a credential without a secret key is not usable', () => {
  const auth = new IamAuth({ env: { [AK_ENV]: 'AKIDEXAMPLE' } })

  assert.equal(auth.isConfigured, false)
})

test('describe reports the source without revealing the credential', () => {
  const auth = new IamAuth({ env: DELEGATED })

  const summary = auth.describe()
  assert.match(summary, /delegated/)
  assert.equal(summary.includes('AKIDEXAMPLE'), false)
})

test('describe reports an unconfigured credential', () => {
  const auth = new IamAuth({ env: {} })

  assert.match(auth.describe(), /not configured/)
})

// ── Signing ──

test('authorizing without a credential fails instead of sending the request', async () => {
  const auth = new IamAuth({ env: {} })

  await assert.rejects(() => auth.authorize(REQUEST), IamAuthError)
  await assert.rejects(() => auth.authorize(REQUEST), /DSH_KNOWLEDGE_BASE_AK/)
})

test('the signed request carries the SDK signature and the delegation token', async () => {
  const auth = new IamAuth({ env: DELEGATED, requestId: 'req-1' })

  const headers = await auth.authorize(REQUEST)

  assert.match(headers.Authorization, /^SDK-HMAC-SHA256 Access=AKIDEXAMPLE, SignedHeaders=/)
  assert.equal(headers['X-Security-Token'], 'STSTOKEN')
  assert.equal(headers['X-Client-Request-ID'], 'req-1')
  assert.match(headers['X-Sdk-Date'], /^\d{8}T\d{6}Z$/)
  assert.equal(typeof headers['X-Sdk-Content-Sha256'], 'string')
})

test('the signed request matches the AgentArts SDK signer byte for byte', async () => {
  // A fixed date makes the signature reproducible; the expected value is the
  // one the SDK itself produces for the same request.
  const headers = await new IamAuth({ env: DELEGATED, requestId: 'req-1' }).authorize({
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
  const auth = new IamAuth({
    env: DELEGATED,
    loadSigner: () => Promise.reject(new Error('SDK not found')),
  })

  await assert.rejects(() => auth.authorize(REQUEST), /SDK not found/)
})
