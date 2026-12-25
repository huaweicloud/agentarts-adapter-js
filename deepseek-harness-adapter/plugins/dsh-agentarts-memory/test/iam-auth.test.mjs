import test from 'node:test'
import assert from 'node:assert/strict'

import { IamAuth, IamAuthError, resolveSigningCredentials } from '../src/iam-auth.js'

test('resolveSigningCredentials accepts credentials from the factory', async () => {
  const credentials = await resolveSigningCredentials({
    credentialFactory: async () => ({ ak: 'AK', sk: 'SK', securityToken: 'TOKEN' }),
  })
  assert.deepEqual(credentials, { ak: 'AK', sk: 'SK', securityToken: 'TOKEN' })
})

test('resolveSigningCredentials rejects credentials without a key pair', async () => {
  await assert.rejects(
    resolveSigningCredentials({ credentialFactory: async () => ({ ak: 'AK' }) }),
    (error) => error instanceof IamAuthError && /agentarts-sdk credentials/.test(error.message),
  )
})

test('IamAuth.authorize signs a request with V11-HMAC-SHA256', async () => {
  const auth = new IamAuth('cn-north-4', {
    credentialFactory: async () => ({ ak: 'AK', sk: 'SK', securityToken: 'TOKEN' }),
    loadSignerModule: async () => ({
      createV11Signer: (ak, sk, regionId) => ({
        sign(method, path, queryParams, headers) {
          headers['x-sdk-date'] = '20260101T000000Z'
          headers['Authorization'] =
            `V11-HMAC-SHA256 Credential=${ak}/${regionId}, SignedHeaders=host, Signature=fake`
          return headers
        },
      }),
    }),
  })

  const headers = await auth.authorize(
    'GET',
    'https://memory.example.com/v1/core/spaces/s1/memories/search',
    { 'content-type': 'application/json' },
  )

  assert.equal(headers['host'], 'memory.example.com')
  assert.equal(headers['x-sdk-content-sha256'], 'UNSIGNED-PAYLOAD')
  assert.equal(headers['X-Security-Token'], 'TOKEN')
  assert.match(headers['Authorization'], /^V11-HMAC-SHA256 Credential=AK\/cn-north-4,/)
})
