/**
 * Integration tests for the plugin entry point (index.js apply function).
 *
 * Verifies that the plugin reads the platform's knowledge base list, registers
 * the search tool, injects the system prompt guidance, and stays inert when it
 * is disabled or unconfigured.
 */

import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { apply, name, inject } from '../index.js'

// The IAM delegation comes from the environment.
const savedDelegation = {
  wat: process.env.DSH_AGENTARTS_WORKLOAD_ACCESS_TOKEN,
  provider: process.env.DSH_AGENTARTS_IAM_CREDENTIAL_PROVIDER,
}

before(() => {
  process.env.DSH_AGENTARTS_WORKLOAD_ACCESS_TOKEN = 'workload-token'
  process.env.DSH_AGENTARTS_IAM_CREDENTIAL_PROVIDER = 'kb-provider'
})

after(() => {
  if (savedDelegation.wat === undefined) delete process.env.DSH_AGENTARTS_WORKLOAD_ACCESS_TOKEN
  else process.env.DSH_AGENTARTS_WORKLOAD_ACCESS_TOKEN = savedDelegation.wat
  if (savedDelegation.provider === undefined) delete process.env.DSH_AGENTARTS_IAM_CREDENTIAL_PROVIDER
  else process.env.DSH_AGENTARTS_IAM_CREDENTIAL_PROVIDER = savedDelegation.provider
})

function createMockCtx() {
  const registered = []
  const effects = []
  const sections = []
  return {
    registered,
    effects,
    sections,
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
    get(key) {
      if (key === 'systemPrompt') {
        return {
          section(config) {
            sections.push(config)
            return () => {
              const idx = sections.indexOf(config)
              if (idx !== -1) sections.splice(idx, 1)
            }
          },
        }
      }
      return undefined
    },
    logger: {
      calls: [],
      info(m) { this.calls.push({ level: 'info', message: m }) },
      warn(m) { this.calls.push({ level: 'warn', message: m }) },
    },
  }
}

const KNOWLEDGE_BASE = {
  id: '123',
  name: '旅游指导手册',
  auth_type: 'IAM',
  endpoint: 'https://agentarts.cn-north-4.myhuaweicloud.com',
  search_config: { top_k: 5, min_score: 0.5, rerank: false },
}

const VALID_CONFIG = {
  enabled: true,
  knowledgeBases: [KNOWLEDGE_BASE],
  timeoutMs: 5000,
}

// ── Module exports ──

test('module exports correct plugin name', () => {
  assert.equal(name, 'dsh-agentarts-knowledge-base')
})

test('module declares tools dependency', () => {
  assert.deepEqual(inject, ['tools'])
})

// ── apply: happy path ──

test('apply registers a tool when a knowledge base is configured', () => {
  const ctx = createMockCtx()
  apply(ctx, VALID_CONFIG)

  assert.equal(ctx.registered.length, 1)
  assert.equal(ctx.registered[0].name, 'knowledge_query')
  assert.match(ctx.registered[0].description, /旅游指导手册/)
})

test('apply registers one tool for every knowledge base', () => {
  const ctx = createMockCtx()
  apply(ctx, {
    ...VALID_CONFIG,
    knowledgeBases: [KNOWLEDGE_BASE, { ...KNOWLEDGE_BASE, id: '456', name: '员工手册' }],
  })

  assert.equal(ctx.registered.length, 1)
  assert.equal(ctx.registered[0].name, 'knowledge_query')
  // The knowledge bases are the tool's argument, not separate tools.
  assert.deepEqual(ctx.registered[0].parameters.properties.knowledge_base.enum, ['123', '456'])
  assert.match(ctx.registered[0].description, /员工手册/)
})

test('apply registers the system prompt section', () => {
  const ctx = createMockCtx()
  apply(ctx, VALID_CONFIG)

  assert.equal(ctx.sections.length, 1)
  assert.equal(ctx.sections[0].name, 'tool:knowledge_base')
  assert.equal(ctx.sections[0].order, 107)
  assert.match(ctx.sections[0].text, /knowledge_query/)
  // Literal text: the harness would otherwise interpolate `{{variable}}` references.
  assert.equal(ctx.sections[0].interpolate, false)
})

test('apply logs the active knowledge bases', () => {
  const ctx = createMockCtx()
  apply(ctx, VALID_CONFIG)

  const infoCalls = ctx.logger.calls.filter(c => c.level === 'info')
  assert.ok(infoCalls.some(c => c.message.includes('active')))
  assert.ok(infoCalls.some(c => c.message.includes('123')))
  assert.ok(infoCalls.some(c => c.message.includes('delegated')))
})

test('the tool description carries the knowledge base names and ids', () => {
  const saved = process.env.DSH_KNOWLEDGE_BASE_CONFIG
  process.env.DSH_KNOWLEDGE_BASE_CONFIG = JSON.stringify([
    { id: '123', name: '手册甲', auth_type: 'IAM', endpoint: 'https://kb.example' },
    { id: '456', name: '手册乙', auth_type: 'IAM', endpoint: 'https://kb.example' },
  ])
  try {
    const ctx = createMockCtx()
    apply(ctx, VALID_CONFIG)

    const tool = ctx.registered[0]
    assert.equal(tool.name, 'knowledge_query')
    for (const id of ['123', '456']) assert.match(tool.description, new RegExp(id))
    assert.match(tool.description, /手册甲/)
    assert.match(tool.description, /手册乙/)
    // The guidance names the tool that is registered.
    assert.equal(ctx.sections.length, 1)
    assert.match(ctx.sections[0].text, /knowledge_query/)
  } finally {
    if (saved === undefined) delete process.env.DSH_KNOWLEDGE_BASE_CONFIG
    else process.env.DSH_KNOWLEDGE_BASE_CONFIG = saved
  }
})
test('apply does not register tools when the IAM delegation is missing', () => {
  const saved = {
    wat: process.env.DSH_AGENTARTS_WORKLOAD_ACCESS_TOKEN,
    provider: process.env.DSH_AGENTARTS_IAM_CREDENTIAL_PROVIDER,
  }
  delete process.env.DSH_AGENTARTS_WORKLOAD_ACCESS_TOKEN
  delete process.env.DSH_AGENTARTS_IAM_CREDENTIAL_PROVIDER
  try {
    const ctx = createMockCtx()
    apply(ctx, VALID_CONFIG)

    assert.equal(ctx.registered.length, 0)
    assert.ok(ctx.logger.calls.some(c => c.level === 'info' && /IAM delegation/.test(c.message)))
  } finally {
    if (saved.wat === undefined) delete process.env.DSH_AGENTARTS_WORKLOAD_ACCESS_TOKEN
    else process.env.DSH_AGENTARTS_WORKLOAD_ACCESS_TOKEN = saved.wat
    if (saved.provider === undefined) delete process.env.DSH_AGENTARTS_IAM_CREDENTIAL_PROVIDER
    else process.env.DSH_AGENTARTS_IAM_CREDENTIAL_PROVIDER = saved.provider
  }
})

// ── apply: disabled ──

test('apply does nothing when enabled is false', () => {
  const ctx = createMockCtx()
  apply(ctx, { ...VALID_CONFIG, enabled: false })

  assert.equal(ctx.registered.length, 0)
  assert.equal(ctx.sections.length, 0)
})

// ── apply: unconfigured ──

test('apply registers nothing when the knowledge bases are unusable', () => {
  // The readiness rules themselves are covered in config.test.mjs.
  for (const rawConfig of [
    { enabled: true, knowledgeBases: [] },
    { enabled: true, knowledgeBases: [{ id: 'kb-1' }] },
  ]) {
    const ctx = createMockCtx()
    apply(ctx, rawConfig)

    assert.equal(ctx.registered.length, 0)
    assert.equal(ctx.sections.length, 0)
  }
})

// ── apply: no systemPrompt available ──

test('apply tolerates a missing systemPrompt service', () => {
  const withoutService = createMockCtx()
  withoutService.get = () => undefined
  const withoutMethod = createMockCtx()
  delete withoutMethod.get

  for (const ctx of [withoutService, withoutMethod]) {
    apply(ctx, VALID_CONFIG)

    // The tool is registered; only the prompt section is missing.
    assert.equal(ctx.registered.length, 1)
    assert.equal(ctx.sections.length, 0)
  }
})

// ── apply: undefined config ──

test('apply handles undefined rawConfig (uses defaults)', () => {
  const ctx = createMockCtx()
  // With no config and no env vars, the plugin is enabled but has no knowledge
  // base, so no tools should register.
  apply(ctx, undefined)

  assert.equal(ctx.registered.length, 0)
})

// ── Platform payload ──

test('apply reads the knowledge bases from the platform payload', () => {
  const saved = process.env.DSH_KNOWLEDGE_BASE_CONFIG
  process.env.DSH_KNOWLEDGE_BASE_CONFIG = JSON.stringify([KNOWLEDGE_BASE])
  try {
    const ctx = createMockCtx()
    apply(ctx, { enabled: true })

    assert.equal(ctx.registered.length, 1)
    assert.equal(ctx.registered[0].name, 'knowledge_query')
  } finally {
    if (saved === undefined) delete process.env.DSH_KNOWLEDGE_BASE_CONFIG
    else process.env.DSH_KNOWLEDGE_BASE_CONFIG = saved
  }
})
