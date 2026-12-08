/**
 * Unit tests for the IAM authentication capability.
 *
 * The capability is unimplemented: it must exist, report that it cannot
 * authenticate, and refuse to send a request.
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import { IamAuth, IamAuthError } from '../src/iam-auth.js'

const REQUEST = {
  method: 'POST',
  url: 'https://agentarts.cn-north-4.myhuaweicloud.com/v1/core/knowledge-bases/123/search',
  headers: { 'content-type': 'application/json' },
  body: '{"query":"q"}',
}

test('the capability reports that it is not configured', () => {
  const auth = new IamAuth()

  assert.equal(auth.isConfigured, false)
  assert.match(auth.describe(), /not implemented/)
})

test('authorizing a request fails instead of sending it unsigned', () => {
  const auth = new IamAuth()

  assert.throws(() => auth.authorize(REQUEST), IamAuthError)
  assert.throws(() => auth.authorize(REQUEST), /not implemented/)
})

test('the capability owns a client request id', () => {
  const auth = new IamAuth()

  assert.match(auth.requestId, /^[0-9a-f-]{36}$/)
})

test('the capability reads the environment and the configuration it was given', () => {
  const auth = new IamAuth({ env: { DSH_KB_CONFIG: '[]' }, config: { enabled: true } })

  assert.equal(auth.isConfigured, false)
})
