/**
 * Tests for toolFailure, applyTools, tool execute, and renderSearchResult.
 *
 * The tool's `render` function is not exported, so we test it indirectly
 * through the registered tool definition's `output.render`.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { toolFailure, applyTools, TOOLS_PROMPT } from '../src/tools.js'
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

const CONFIG = {
  timeoutMs: 5000,
  defaults: { topK: 5, minScore: 0.5, rerank: false },
}

// ── toolFailure ──

test('toolFailure: GatewayError(unconfigured) adds export hint', () => {
  const err = toolFailure(new GatewayError('unconfigured', 'apiToken is empty'))
  assert.ok(err instanceof Error)
  assert.match(err.message, /not configured/)
  assert.match(err.message, /apiToken is empty/)
  assert.match(err.message, /DSH_KB_BASE_URL/)
  assert.match(err.message, /DSH_KB_KNOWLEDGE_BASE_ID/)
  assert.match(err.message, /DSH_KB_API_TOKEN/)
})

test('toolFailure: GatewayError(timeout) preserves message', () => {
  const err = toolFailure(new GatewayError('timeout', 'exceeded 5000ms'))
  assert.ok(err instanceof Error)
  assert.equal(err.message, 'exceeded 5000ms')
})

test('toolFailure: GatewayError(http) preserves message', () => {
  const err = toolFailure(new GatewayError('http', 'failed: [AUTH] bad token'))
  assert.ok(err instanceof Error)
  assert.equal(err.message, 'failed: [AUTH] bad token')
})

test('toolFailure: regular Error passes through', () => {
  const original = new Error('boom')
  const err = toolFailure(original)
  assert.equal(err, original)
})

test('toolFailure: non-Error value is wrapped', () => {
  const err = toolFailure('string error')
  assert.ok(err instanceof Error)
  assert.equal(err.message, 'string error')
})

test('toolFailure: null is wrapped as "null"', () => {
  const err = toolFailure(null)
  assert.ok(err instanceof Error)
  assert.equal(err.message, 'null')
})

// ── TOOLS_PROMPT ──

test('TOOLS_PROMPT is a non-empty string mentioning knowledge_query', () => {
  assert.equal(typeof TOOLS_PROMPT, 'string')
  assert.ok(TOOLS_PROMPT.length > 0)
  assert.match(TOOLS_PROMPT, /knowledge_query/)
  assert.match(TOOLS_PROMPT, /semantic similarity/)
})

// ── applyTools ──

test('applyTools registers exactly one tool named knowledge_query', () => {
  const ctx = createMockCtx()
  applyTools(ctx, { search() {} }, CONFIG)

  assert.equal(ctx.registered.length, 1)
  assert.equal(ctx.registered[0].name, 'knowledge_query')
})

test('applyTools wraps registration in ctx.effect for cleanup', () => {
  const ctx = createMockCtx()
  applyTools(ctx, { search() {} }, CONFIG)

  assert.equal(ctx.effects.length, 1)
  assert.match(ctx.effects[0].label, /knowledge base/)

  // Disposing the effect unregisters the tool
  ctx.effects[0].dispose()
  assert.equal(ctx.registered.length, 0)
})

test('registered tool has correct parameter schema', () => {
  const ctx = createMockCtx()
  applyTools(ctx, { search() {} }, CONFIG)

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

test('registered tool description references config defaults', () => {
  const ctx = createMockCtx()
  const customConfig = { ...CONFIG, defaults: { topK: 20, minScore: 0.8, rerank: true } }
  applyTools(ctx, { search() {} }, customConfig)

  const tool = ctx.registered[0]
  assert.match(tool.parameters.properties.top_k.description, /20/)
  assert.match(tool.parameters.properties.min_score.description, /0\.8/)
})

// ── tool.execute ──

test('execute: rejects empty query', async () => {
  const ctx = createMockCtx()
  applyTools(ctx, { search() {} }, CONFIG)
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

test('execute: passes query and config defaults to gateway.search', async () => {
  const calls = []
  const gateway = {
    search(query, opts) {
      calls.push({ query, opts })
      return Promise.resolve({ total: 0, search_result_list: [] })
    },
  }

  const ctx = createMockCtx()
  applyTools(ctx, gateway, CONFIG)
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
  const gateway = {
    search(query, opts) {
      calls.push({ query, opts })
      return Promise.resolve({ total: 1, search_result_list: [{ title: 't' }] })
    },
  }

  const ctx = createMockCtx()
  applyTools(ctx, gateway, CONFIG)
  const tool = ctx.registered[0]

  await tool.execute({ query: 'q', top_k: 20, min_score: 0.9, rerank: true }, {})
  assert.equal(calls[0].opts.topK, 20)
  assert.equal(calls[0].opts.minScore, 0.9)
  assert.equal(calls[0].opts.rerank, true)
})

test('execute: rejects a query longer than the search API accepts', async () => {
  const ctx = createMockCtx()
  applyTools(ctx, { search() {} }, CONFIG)
  const tool = ctx.registered[0]

  await assert.rejects(
    () => tool.execute({ query: 'x'.repeat(2049) }),
    /query must be at most 2048 characters/,
  )
})

test('execute: clamps top_k and min_score into the range the search API accepts', async () => {
  const calls = []
  const gateway = {
    search(query, opts) {
      calls.push({ query, opts })
      return Promise.resolve({ total: 0, search_result_list: [] })
    },
  }

  const ctx = createMockCtx()
  applyTools(ctx, gateway, CONFIG)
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
  const gateway = {
    search(query, opts) {
      calls.push(opts)
      return Promise.resolve({ total: 0, search_result_list: [] })
    },
  }

  const ctx = createMockCtx()
  applyTools(ctx, gateway, CONFIG)
  const tool = ctx.registered[0]

  const controller = new AbortController()
  await tool.execute({ query: 'q' }, { signal: controller.signal })
  assert.equal(calls[0].signal, controller.signal)
})

test('execute: gateway failure is wrapped through toolFailure', async () => {
  const gateway = {
    search() {
      throw new GatewayError('unconfigured', 'apiToken is empty')
    },
  }

  const ctx = createMockCtx()
  applyTools(ctx, gateway, CONFIG)
  const tool = ctx.registered[0]

  await assert.rejects(
    () => tool.execute({ query: 'q' }, {}),
    (err) => {
      assert.match(err.message, /not configured/)
      assert.match(err.message, /DSH_KB_BASE_URL/)
      return true
    },
  )
})

// ── output.render ──

test('render: empty result list shows "未找到" message', () => {
  const ctx = createMockCtx()
  applyTools(ctx, { search() {} }, CONFIG)
  const render = ctx.registered[0].output.render

  const blocks = render({}, { total: 0, search_result_list: [] })
  assert.equal(blocks.length, 1)
  assert.equal(blocks[0].type, 'text')
  assert.match(blocks[0].text, /未找到/)
})

test('render: null/undefined value shows "未找到" message', () => {
  const ctx = createMockCtx()
  applyTools(ctx, { search() {} }, CONFIG)
  const render = ctx.registered[0].output.render

  assert.match(render({}, null)[0].text, /未找到/)
  assert.match(render({}, undefined)[0].text, /未找到/)
  assert.match(render({}, {})[0].text, /未找到/)
})

test('render: single result includes title, score, and chunk_text', () => {
  const ctx = createMockCtx()
  applyTools(ctx, { search() {} }, CONFIG)
  const render = ctx.registered[0].output.render

  const blocks = render({}, {
    total: 1,
    search_result_list: [
      {
        doc_id: 'd1',
        chunk_id: 'c1',
        title: '报销流程',
        chunk_text: '第一步填写报销单',
        score: 0.9523,
      },
    ],
  })

  assert.equal(blocks.length, 1)
  const text = blocks[0].text
  assert.match(text, /找到 1 个相关结果/)
  assert.match(text, /### \[1\] 报销流程/)
  assert.match(text, /0\.9523/)
  assert.match(text, /第一步填写报销单/)
})

test('render: multiple results separated by ---', () => {
  const ctx = createMockCtx()
  applyTools(ctx, { search() {} }, CONFIG)
  const render = ctx.registered[0].output.render

  const blocks = render({}, {
    total: 2,
    search_result_list: [
      { doc_id: 'd1', chunk_id: 'c1', title: 'Doc1', chunk_text: 'Content1', score: 0.9 },
      { doc_id: 'd2', chunk_id: 'c2', title: 'Doc2', chunk_text: 'Content2', score: 0.8 },
    ],
  })

  const text = blocks[0].text
  assert.match(text, /找到 2 个相关结果（展示前 2 个）/)
  assert.match(text, /### \[1\] Doc1/)
  assert.match(text, /### \[2\] Doc2/)
  assert.match(text, /---/)
  assert.match(text, /Content1/)
  assert.match(text, /Content2/)
})

test('render: includes optional fields (category, tags, doc_type, subtitle, update_date_time)', () => {
  const ctx = createMockCtx()
  applyTools(ctx, { search() {} }, CONFIG)
  const render = ctx.registered[0].output.render

  const blocks = render({}, {
    total: 1,
    search_result_list: [{
      doc_id: 'd1',
      chunk_id: 'c1',
      title: 'Doc',
      chunk_text: 'Text',
      score: 0.9,
      subtitle: 'Sub',
      category: 'FAQ',
      tags: ['报销', '流程'],
      doc_type: 'faq',
      update_date_time: '2025-01-01T00:00:00Z',
    }],
  })

  const text = blocks[0].text
  assert.match(text, /子标题: Sub/)
  assert.match(text, /分类: FAQ/)
  assert.match(text, /标签: 报销, 流程/)
  assert.match(text, /类型: faq/)
  assert.match(text, /更新时间: 2025-01-01/)
})

test('render: falls back to "无标题" and "（空内容）" for missing title/chunk_text', () => {
  const ctx = createMockCtx()
  applyTools(ctx, { search() {} }, CONFIG)
  const render = ctx.registered[0].output.render

  const blocks = render({}, {
    total: 1,
    search_result_list: [{ doc_id: 'd1', chunk_id: 'c1', score: 0.5 }],
  })

  const text = blocks[0].text
  assert.match(text, /无标题/)
  assert.match(text, /（空内容）/)
})

test('render: shows N/A when score is not a number', () => {
  const ctx = createMockCtx()
  applyTools(ctx, { search() {} }, CONFIG)
  const render = ctx.registered[0].output.render

  const blocks = render({}, {
    total: 1,
    search_result_list: [{ doc_id: 'd1', chunk_id: 'c1', title: 'T', chunk_text: 'C' }],
  })

  assert.match(blocks[0].text, /N\/A/)
})
