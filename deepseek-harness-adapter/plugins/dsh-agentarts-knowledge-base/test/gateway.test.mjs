/**
 * Gateway tests for the knowledge base control-plane client.
 *
 * Uses a local HTTP stub server to verify request construction, response
 * parsing, error mapping, timeout handling, and URL normalization. The IAM
 * credential is a test double, since the IAM exchange is unimplemented.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { KnowledgeBaseGateway, GatewayError } from '../src/gateway.js'
import { startStub, createFakeAuth } from './helpers.mjs'

const BASE_CONFIG = {
  timeoutMs: 5000,
}

const KNOWLEDGE_BASE = {
  id: 'kb-123',
  name: '旅游指导手册',
  authType: 'IAM',
  endpoint: 'https://agentarts.example',
  defaults: { topK: 5, minScore: 0.5, rerank: false },
}

function makeGateway(baseUrl, overrides = {}, knowledgeBaseOverrides = {}, auth = createFakeAuth()) {
  const config = { ...BASE_CONFIG, ...overrides }
  const knowledgeBase = { ...KNOWLEDGE_BASE, endpoint: baseUrl, ...knowledgeBaseOverrides }
  return new KnowledgeBaseGateway(config, knowledgeBase, auth)
}

// ── GatewayError ──

test('GatewayError carries code and message', () => {
  const err = new GatewayError('timeout', 'took too long')
  assert.equal(err.name, 'GatewayError')
  assert.equal(err.code, 'timeout')
  assert.equal(err.message, 'took too long')
  assert.ok(err instanceof Error)
})

// ── baseUrl normalization ──

test('baseUrl strips trailing slashes', () => {
  const gw = makeGateway('http://example.com///')
  assert.equal(gw.baseUrl, 'http://example.com')
})

test('baseUrl adds https scheme when missing', () => {
  const gw = makeGateway('api.example.com')
  assert.equal(gw.baseUrl, 'https://api.example.com')
})

test('baseUrl preserves http scheme', () => {
  const gw = makeGateway('http://localhost:3000')
  assert.equal(gw.baseUrl, 'http://localhost:3000')
})

// ── search: request construction ──

test('search sends POST with correct URL, headers, and body', async () => {
  const stub = await startStub({
    body: { total: 1, search_result_list: [{ doc_id: 'd1', chunk_id: 'c1', title: 'T', chunk_text: 'C', score: 0.9 }] },
  })
  try {
    const gw = makeGateway(stub.url, {}, { id: 'kb-456' })
    await gw.search('test query', { topK: 10, minScore: 0.7, rerank: true })

    const [req] = stub.requests
    assert.equal(req.method, 'POST')
    assert.equal(req.url, '/v1/core/knowledge-bases/kb-456/search')
    assert.equal(req.authorization, 'Bearer fake-token')
    assert.equal(req.contentType, 'application/json')
    assert.deepEqual(req.body, { query: 'test query', top_k: 10, min_score: 0.7, rerank: true })
  } finally {
    await stub.close()
  }
})

test('search uses the knowledge base search defaults', async () => {
  const stub = await startStub({ body: { total: 0, search_result_list: [] } })
  try {
    const gw = makeGateway(stub.url, {}, { defaults: { topK: 7, minScore: 0.2, rerank: true } })
    await gw.search('q')

    assert.equal(stub.requests[0].body.rerank, true)
    // top_k and min_score are not sent unless the caller asks for them
    assert.equal(stub.requests[0].body.top_k, undefined)
    assert.equal(stub.requests[0].body.min_score, undefined)
  } finally {
    await stub.close()
  }
})

test('search encodes knowledgeBaseId in URL path', async () => {
  const stub = await startStub({ body: { total: 0, search_result_list: [] } })
  try {
    const gw = makeGateway(stub.url, {}, { id: 'kb/special id' })
    await gw.search('q')

    assert.equal(stub.requests[0].url, '/v1/core/knowledge-bases/kb%2Fspecial%20id/search')
  } finally {
    await stub.close()
  }
})

// ── search: response normalization ──

test('search returns normalized response with total and list', async () => {
  const stub = await startStub({
    body: {
      total: 2,
      search_result_list: [
        { doc_id: 'd1', chunk_id: 'c1', title: 'Doc1', chunk_text: 'Content1', score: 0.95 },
        { doc_id: 'd2', chunk_id: 'c2', title: 'Doc2', chunk_text: 'Content2', score: 0.85 },
      ],
    },
  })
  try {
    const result = await makeGateway(stub.url).search('q')

    assert.equal(result.total, 2)
    assert.equal(result.search_result_list.length, 2)
    assert.equal(result.search_result_list[0].doc_id, 'd1')
    assert.equal(result.search_result_list[0].score, 0.95)
    assert.equal(result.search_result_list[1].doc_id, 'd2')
  } finally {
    await stub.close()
  }
})

test('search handles empty result list', async () => {
  const stub = await startStub({ body: { total: 0, search_result_list: [] } })
  try {
    const result = await makeGateway(stub.url).search('q')
    assert.equal(result.total, 0)
    assert.equal(result.search_result_list.length, 0)
  } finally {
    await stub.close()
  }
})

test('search defaults total to list length when total is missing', async () => {
  const stub = await startStub({
    body: { search_result_list: [{ doc_id: 'd1' }] },
  })
  try {
    const result = await makeGateway(stub.url).search('q')
    assert.equal(result.total, 1)
    assert.equal(result.search_result_list.length, 1)
  } finally {
    await stub.close()
  }
})

test('search normalizes non-object response to empty result', async () => {
  const stub = await startStub({ body: null })
  try {
    const result = await makeGateway(stub.url).search('q')
    assert.equal(result.total, 0)
    assert.equal(result.search_result_list.length, 0)
  } finally {
    await stub.close()
  }
})

test('search fills the fields a hit omits so the output contract holds', async () => {
  const stub = await startStub({
    body: { search_result_list: [{ doc_id: 'd1' }] },
  })
  try {
    const result = await makeGateway(stub.url).search('q')

    assert.equal(result.search_result_list.length, 1)
    assert.equal(result.search_result_list[0].doc_id, 'd1')
    assert.equal(result.search_result_list[0].chunk_id, '')
    assert.equal(result.search_result_list[0].title, '')
    assert.equal(result.search_result_list[0].chunk_text, '')
    assert.equal(result.search_result_list[0].score, 0)
  } finally {
    await stub.close()
  }
})

test('search coerces a numeric string score and drops entries that are not objects', async () => {
  const stub = await startStub({
    body: { search_result_list: [{ doc_id: 'd1', chunk_text: 'c', score: '0.75' }, 'not-an-object', null] },
  })
  try {
    const result = await makeGateway(stub.url).search('q')

    assert.equal(result.search_result_list.length, 1)
    assert.equal(result.search_result_list[0].score, 0.75)
  } finally {
    await stub.close()
  }
})

test('search truncates a fractional total', async () => {
  const stub = await startStub({ body: { total: 3.7, search_result_list: [] } })
  try {
    const result = await makeGateway(stub.url).search('q')
    assert.equal(result.total, 3)
  } finally {
    await stub.close()
  }
})

// ── error handling ──

test('HTTP error with error_code and error_msg maps to GatewayError(http)', async () => {
  const stub = await startStub({
    status: 400,
    body: { error_code: 'AgentArts.05010001', error_msg: '请求参数错误' },
  })
  try {
    await assert.rejects(
      () => makeGateway(stub.url).search('q'),
      (err) => {
        assert.ok(err instanceof GatewayError)
        assert.equal(err.code, 'http')
        assert.match(err.message, /AgentArts\.05010001/)
        assert.match(err.message, /请求参数错误/)
        return true
      },
    )
  } finally {
    await stub.close()
  }
})

test('HTTP 403 carries the IAM authorization message', async () => {
  const stub = await startStub({
    status: 403,
    body: {
      error_code: 'AgentArts.05010002',
      error_msg: '禁止访问',
      coded_authorization_message: 'iam5: the credential lacks the knowledge base read role',
    },
  })
  try {
    await assert.rejects(
      () => makeGateway(stub.url).search('q'),
      (err) => {
        assert.ok(err instanceof GatewayError)
        assert.equal(err.code, 'http')
        assert.match(err.message, /AgentArts\.05010002/)
        assert.match(err.message, /禁止访问/)
        assert.match(err.message, /iam5: the credential lacks/)
        return true
      },
    )
  } finally {
    await stub.close()
  }
})

test('HTTP error without JSON body uses status code', async () => {
  const stub = await startStub({
    status: 500,
    rawBody: 'Internal Server Error',
    contentType: 'text/plain',
  })
  try {
    await assert.rejects(
      () => makeGateway(stub.url).search('q'),
      (err) => {
        assert.ok(err instanceof GatewayError)
        assert.equal(err.code, 'http')
        assert.match(err.message, /HTTP 500/)
        return true
      },
    )
  } finally {
    await stub.close()
  }
})

test('unconfigured: an empty knowledge base id throws before making request', async () => {
  const gw = makeGateway('http://127.0.0.1:1', {}, { id: '' })
  await assert.rejects(
    () => gw.search('q'),
    (err) => {
      assert.ok(err instanceof GatewayError)
      assert.equal(err.code, 'unconfigured')
      assert.match(err.message, /knowledgeBaseId/)
      return true
    },
  )
})

test('an authentication failure is reported without sending the request', async () => {
  const stub = await startStub({ body: { total: 0, search_result_list: [] } })
  try {
    const auth = {
      isConfigured: false,
      authorize() {
        const error = new Error('IAM authentication is not implemented yet')
        error.name = 'IamAuthError'
        throw error
      },
      describe: () => 'IAM credential: not implemented yet',
    }
    await assert.rejects(
      () => makeGateway(stub.url, {}, {}, auth).search('q'),
      (err) => {
        assert.ok(err instanceof GatewayError)
        assert.equal(err.code, 'auth')
        assert.match(err.message, /not implemented/)
        return true
      },
    )
    assert.equal(stub.requests.length, 0)
  } finally {
    await stub.close()
  }
})

test('network error on unreachable host', async () => {
  const gw = makeGateway('http://127.0.0.1:1')
  await assert.rejects(
    () => gw.search('q'),
    (err) => {
      assert.ok(err instanceof GatewayError)
      assert.equal(err.code, 'network')
      return true
    },
  )
})

test('timeout: short deadline triggers GatewayError(timeout)', async () => {
  const stub = await startStub({
    body: { total: 0, search_result_list: [] },
    delayMs: 500,
  })
  try {
    const gw = makeGateway(stub.url, { timeoutMs: 50 })
    await assert.rejects(
      () => gw.search('q'),
      (err) => {
        assert.ok(err instanceof GatewayError)
        // Node may report this as 'timeout' or 'aborted' depending on version
        assert.ok(err.code === 'timeout' || err.code === 'aborted', `expected timeout|aborted, got ${err.code}`)
        return true
      },
    )
  } finally {
    await stub.close()
  }
})

test('caller AbortSignal triggers GatewayError(aborted)', async () => {
  const stub = await startStub({
    body: { total: 0, search_result_list: [] },
    delayMs: 500,
  })
  try {
    const gw = makeGateway(stub.url)
    const controller = new AbortController()
    const pending = gw.search('q', { signal: controller.signal })
    setTimeout(() => controller.abort(), 10)
    await assert.rejects(
      () => pending,
      (err) => {
        assert.ok(err instanceof GatewayError)
        assert.equal(err.code, 'aborted')
        return true
      },
    )
  } finally {
    await stub.close()
  }
})

// ── baseUrl trailing slash handling via search ──

test('search works correctly with trailing slash in baseUrl', async () => {
  const stub = await startStub({ body: { total: 0, search_result_list: [] } })
  try {
    await makeGateway(`${stub.url}/`).search('q')
    assert.equal(stub.requests[0].url, '/v1/core/knowledge-bases/kb-123/search')
  } finally {
    await stub.close()
  }
})

test('search works correctly with multiple trailing slashes in baseUrl', async () => {
  const stub = await startStub({ body: { total: 0, search_result_list: [] } })
  try {
    await makeGateway(`${stub.url}///`).search('q')
    assert.equal(stub.requests[0].url, '/v1/core/knowledge-bases/kb-123/search')
  } finally {
    await stub.close()
  }
})
