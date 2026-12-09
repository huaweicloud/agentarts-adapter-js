/**
 * Tests for toolFailure, applyTools, tool execute, and renderSearchResult.
 *
 * The tool's `render` function is not exported, so we test it indirectly
 * through the registered tool definition's `output.render`.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { toolFailure, applyTools, toolName, toolNames, TOOL_NAME } from '../src/tools.js'
import { GatewayError } from '../src/gateway.js'

// ── Helpers ──

function createMockCtx() {
  const registered = []
  const effects = []
  return {
    registered,
    effects,
    tools: {
      register(def) {
        registered.push(def)
        return () => {
          const idx = registered.indexOf(def)
          if (idx !== -1) registered.splice(idx, 1)
        }
      },
    },
    effect(fn, label) {
      const dispose = fn()
      effects.push({ label, dispose: typeof dispose === 'function' ? dispose : () => {} })
    },
  }
}

const KNOWLEDGE_BASE = {
  id: '123',
  name: '旅游指导手册',
  authType: 'IAM',
  endpoint: 'https://agentarts.example',
  defaults: { topK: 5, minScore: 0.5, rerank: false },
}

function gatewayStub(search) {
  return {
    timeoutMs: 5000,
    search: search ?? (() => Promise.resolve({ total: 0, search_result_list: [] })),
  }
}

// ── toolFailure ──

test('toolFailure: GatewayError(unconfigured) keeps the detail', () => {
  const err = toolFailure(new GatewayError('unconfigured', 'knowledgeBaseId is not set'))
  assert.ok(err instanceof Error)
  assert.match(err.message, /not configured/)
  assert.match(err.message, /knowledgeBaseId/)
})

test('toolFailure: GatewayError(auth) keeps the IAM detail', () => {
  const err = toolFailure(new GatewayError('auth', 'IAM authentication is not implemented yet'))
  assert.ok(err instanceof Error)
  assert.match(err.message, /not implemented/)
})

test('toolFailure: GatewayError(timeout) preserves message', () => {
  const err = toolFailure(new GatewayError('timeout', 'exceeded 5000ms'))
  assert.ok(err instanceof Error)
  assert.equal(err.message, 'exceeded 5000ms')
})

test('toolFailure: GatewayError(http) preserves message', () => {
  const err = toolFailure(new GatewayError('http', 'knowledge base search failed: [AgentArts.05010001] 请求参数错误'))
  assert.ok(err instanceof Error)
  assert.match(err.message, /AgentArts\.05010001/)
})

test('toolFailure: regular Error passes through', () => {
  const err = toolFailure(new Error('boom'))
  assert.ok(err instanceof Error)
  assert.equal(err.message, 'boom')
})

test('toolFailure: non-Error value is wrapped', () => {
  const err = toolFailure('nope')
  assert.ok(err instanceof Error)
  assert.equal(err.message, 'nope')
})

test('toolFailure: null is wrapped as "null"', () => {
  const err = toolFailure(null)
  assert.ok(err instanceof Error)
  assert.equal(err.message, 'null')
})

// ── toolName ──

test('a single knowledge base keeps the plain tool name', () => {
  assert.equal(toolName(KNOWLEDGE_BASE, 1), TOOL_NAME)
})

test('several knowledge bases get the id in the tool name', () => {
  assert.equal(toolName(KNOWLEDGE_BASE, 2), 'knowledge_query_123')
})

test('an unusable id falls back to the plain tool name', () => {
  assert.equal(toolName({ id: 'a b' }, 2), 'knowledge_query_a_b')
})

test('ids that sanitize to the same name get distinct tool names', () => {
  const names = toolNames([
    { id: 'kb.1' },
    { id: 'kb/1' },
    { id: 'kb-1' },
  ])

  assert.deepEqual(names, ['knowledge_query_kb_1', 'knowledge_query_kb_1_2', 'knowledge_query_kb-1'])
  assert.equal(new Set(names).size, names.length)
})

test('a single knowledge base keeps the plain tool name', () => {
  assert.deepEqual(toolNames([{ id: 'kb-1' }]), ['knowledge_query'])
})

// ── applyTools ──

test('applyTools registers exactly one tool named knowledge_query', () => {
  const ctx = createMockCtx()
  applyTools(ctx, gatewayStub(), KNOWLEDGE_BASE, 'knowledge_query')

  assert.equal(ctx.registered.length, 1)
  assert.equal(ctx.registered[0].name, 'knowledge_query')
})

test('applyTools names the tool after the knowledge base when there are several', () => {
  const ctx = createMockCtx()
  applyTools(ctx, gatewayStub(), KNOWLEDGE_BASE, 'knowledge_query_123')

  assert.equal(ctx.registered[0].name, 'knowledge_query_123')
})

test('the tool description carries the knowledge base name', () => {
  const ctx = createMockCtx()
  applyTools(ctx, gatewayStub(), KNOWLEDGE_BASE, 'knowledge_query')

  assert.match(ctx.registered[0].description, /旅游指导手册/)
})

test('applyTools wraps registration in ctx.effect for cleanup', () => {
  const ctx = createMockCtx()
  applyTools(ctx, gatewayStub(), KNOWLEDGE_BASE, 'knowledge_query')

  assert.equal(ctx.effects.length, 1)
  assert.match(ctx.effects[0].label, /knowledge base/)

  // Disposing the effect unregisters the tool
  ctx.effects[0].dispose()
  assert.equal(ctx.registered.length, 0)
})

test('registered tool has correct parameter schema', () => {
  const ctx = createMockCtx()
  applyTools(ctx, gatewayStub(), KNOWLEDGE_BASE, 'knowledge_query')

  const tool = ctx.registered[0]
  assert.equal(tool.parameters.type, 'object')
  assert.deepEqual(tool.parameters.required, ['query'])
  assert.ok(tool.parameters.properties.query)
  assert.ok(tool.parameters.properties.top_k)
  assert.ok(tool.parameters.properties.min_score)
  assert.ok(tool.parameters.properties.rerank)
  assert.equal(tool.parameters.properties.query.type, 'string')
  assert.equal(tool.parameters.properties.top_k.type, 'integer')
  assert.equal(tool.parameters.properties.min_score.type, 'number')
  assert.equal(tool.parameters.properties.rerank.type, 'boolean')
})

test('registered tool description references the knowledge base defaults', () => {
  const ctx = createMockCtx()
  const knowledgeBase = {
    ...KNOWLEDGE_BASE,
    defaults: { topK: 20, minScore: 0.8, rerank: true },
  }
  applyTools(ctx, gatewayStub(), knowledgeBase, 'knowledge_query')

  const tool = ctx.registered[0]
  assert.match(tool.parameters.properties.top_k.description, /20/)
  assert.match(tool.parameters.properties.min_score.description, /0\.8/)
  assert.match(tool.parameters.properties.rerank.description, /true/)
})

// ── tool.execute ──

test('execute: rejects empty query', async () => {
  const ctx = createMockCtx()
  applyTools(ctx, gatewayStub(), KNOWLEDGE_BASE, 'knowledge_query')
  const tool = ctx.registered[0]

  await assert.rejects(
    () => tool.execute({ query: '' }),
    /query must not be empty/,
  )
  await assert.rejects(
    () => tool.execute({}),
    /query must not be empty/,
  )
  await assert.rejects(
    () => tool.execute({ query: '   ' }),
    /query must not be empty/,
  )
})

test('execute: rejects a query longer than the search API accepts', async () => {
  const ctx = createMockCtx()
  applyTools(ctx, gatewayStub(), KNOWLEDGE_BASE, 'knowledge_query')
  const tool = ctx.registered[0]

  await assert.rejects(
    () => tool.execute({ query: 'x'.repeat(2049) }),
    /query must be at most 2048 characters/,
  )
})

test('execute: passes query and the knowledge base defaults to gateway.search', async () => {
  const calls = []
  const gateway = gatewayStub((query, opts) => {
    calls.push({ query, opts })
    return Promise.resolve({ total: 0, search_result_list: [] })
  })

  const ctx = createMockCtx()
  applyTools(ctx, gateway, KNOWLEDGE_BASE, 'knowledge_query')
  const tool = ctx.registered[0]

  const result = await tool.execute({ query: '报销流程' }, {})
  assert.equal(calls.length, 1)
  assert.equal(calls[0].query, '报销流程')
  assert.equal(calls[0].opts.topK, 5)
  assert.equal(calls[0].opts.minScore, 0.5)
  assert.equal(calls[0].opts.rerank, false)
  assert.equal(calls[0].opts.timeoutMs, 5000)
  assert.equal(result.total, 0)
})

test('execute: overrides defaults with explicit args', async () => {
  const calls = []
  const gateway = gatewayStub((query, opts) => {
    calls.push({ query, opts })
    return Promise.resolve({ total: 1, search_result_list: [{ title: 't' }] })
  })

  const ctx = createMockCtx()
  applyTools(ctx, gateway, KNOWLEDGE_BASE, 'knowledge_query')
  const tool = ctx.registered[0]

  await tool.execute({ query: 'q', top_k: 20, min_score: 0.9, rerank: true }, {})
  assert.equal(calls[0].opts.topK, 20)
  assert.equal(calls[0].opts.minScore, 0.9)
  assert.equal(calls[0].opts.rerank, true)
})

test('execute: clamps top_k and min_score into the range the search API accepts', async () => {
  const calls = []
  const gateway = gatewayStub((query, opts) => {
    calls.push({ query, opts })
    return Promise.resolve({ total: 0, search_result_list: [] })
  })

  const ctx = createMockCtx()
  applyTools(ctx, gateway, KNOWLEDGE_BASE, 'knowledge_query')
  const tool = ctx.registered[0]

  await tool.execute({ query: 'q', top_k: 5000, min_score: 5 }, {})
  assert.equal(calls[0].opts.topK, 1000)
  assert.equal(calls[0].opts.minScore, 1)

  await tool.execute({ query: 'q', top_k: 0, min_score: -1 }, {})
  assert.equal(calls[1].opts.topK, 1)
  assert.equal(calls[1].opts.minScore, 0)
})

test('execute: passes exec.signal to gateway', async () => {
  const calls = []
  const gateway = gatewayStub((query, opts) => {
    calls.push(opts)
    return Promise.resolve({ total: 0, search_result_list: [] })
  })

  const ctx = createMockCtx()
  applyTools(ctx, gateway, KNOWLEDGE_BASE, 'knowledge_query')
  const tool = ctx.registered[0]

  const controller = new AbortController()
  await tool.execute({ query: 'q' }, { signal: controller.signal })
  assert.equal(calls[0].signal, controller.signal)
})

test('execute: gateway failure is wrapped through toolFailure', async () => {
  const gateway = gatewayStub(() => {
    throw new GatewayError('auth', 'IAM authentication is not implemented yet')
  })

  const ctx = createMockCtx()
  applyTools(ctx, gateway, KNOWLEDGE_BASE, 'knowledge_query')
  const tool = ctx.registered[0]

  await assert.rejects(
    () => tool.execute({ query: 'q' }, {}),
    (err) => {
      assert.match(err.message, /not implemented/)
      return true
    },
  )
})

// ── render ──

function render(value) {
  const ctx = createMockCtx()
  applyTools(ctx, gatewayStub(), KNOWLEDGE_BASE, 'knowledge_query')
  return ctx.registered[0].output.render({}, value)
}

test('render: empty result list shows "未找到" message', () => {
  const blocks = render({ total: 0, search_result_list: [] })
  assert.equal(blocks.length, 1)
  assert.match(blocks[0].text, /未找到/)
})

test('render: null/undefined value shows "未找到" message', () => {
  assert.match(render(null)[0].text, /未找到/)
  assert.match(render(undefined)[0].text, /未找到/)
})

test('render: single result includes title, score, and chunk_text', () => {
  const blocks = render({
    total: 1,
    search_result_list: [{ doc_id: 'd1', chunk_id: 'c1', title: '标题', chunk_text: '正文', score: 0.95 }],
  })
  assert.match(blocks[0].text, /标题/)
  assert.match(blocks[0].text, /0\.9500/)
  assert.match(blocks[0].text, /正文/)
})

test('render: multiple results separated by ---', () => {
  const blocks = render({
    total: 2,
    search_result_list: [
      { doc_id: 'd1', title: 'A', chunk_text: 'a', score: 0.9 },
      { doc_id: 'd2', title: 'B', chunk_text: 'b', score: 0.8 },
    ],
  })
  assert.match(blocks[0].text, /---/)
  assert.match(blocks[0].text, /A/)
  assert.match(blocks[0].text, /B/)
})

test('render: includes optional fields (category, tags, doc_type, subtitle, update_date_time)', () => {
  const blocks = render({
    total: 1,
    search_result_list: [{
      doc_id: 'd1',
      title: 'T',
      chunk_text: 'c',
      score: 0.5,
      category: '财务制度',
      tags: ['报销', '流程'],
      doc_type: 'doc',
      subtitle: '副标题',
      update_date_time: '2026-01-15T08:30:00Z',
    }],
  })
  assert.match(blocks[0].text, /财务制度/)
  assert.match(blocks[0].text, /报销, 流程/)
  assert.match(blocks[0].text, /doc/)
  assert.match(blocks[0].text, /副标题/)
  assert.match(blocks[0].text, /2026-01-15T08:30:00Z/)
})

test('render: falls back to "无标题" and "（空内容）" for missing title/chunk_text', () => {
  const blocks = render({ total: 1, search_result_list: [{ doc_id: 'd1', score: 0.5 }] })
  assert.match(blocks[0].text, /无标题/)
  assert.match(blocks[0].text, /（空内容）/)
})

test('render: shows N/A when score is not a number', () => {
  const blocks = render({ total: 1, search_result_list: [{ doc_id: 'd1', title: 'T', chunk_text: 'c' }] })
  assert.match(blocks[0].text, /N\/A/)
})
