/**
 * Integration tests for the plugin entry point (index.js apply function).
 *
 * Verifies that the plugin correctly reads configuration, registers tools,
 * injects system prompt sections, and handles disabled/unconfigured states.
 */

import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, name, inject } from '../index.js'
import { TOOLS_PROMPT } from '../src/tools.js'

// The plugin reads its runtime config file from `$DSH_HOME/plugins/...`; point
// it at an empty directory so a real installation cannot influence the tests.
let dshHome = ''
let savedDshHome = process.env.DSH_HOME

before(() => {
  dshHome = mkdtempSync(join(tmpdir(), 'kb-plugin-'))
  process.env.DSH_HOME = dshHome
})

after(() => {
  if (savedDshHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = savedDshHome
  rmSync(dshHome, { recursive: true, force: true })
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

const VALID_CONFIG = {
  enabled: true,
  baseUrl: 'https://api.example.com',
  knowledgeBaseId: 'kb-123',
  apiToken: 'test-token',
  timeoutMs: 5000,
  defaults: { topK: 5, minScore: 0.5, rerank: false },
  injectPromptGuidance: true,
}

// ── Module exports ──

test('module exports correct plugin name', () => {
  assert.equal(name, 'dsh-agentarts-knowledge-base')
})

test('module declares tools dependency', () => {
  assert.deepEqual(inject, ['tools'])
})

// ── apply: happy path ──

test('apply registers knowledge_query tool when fully configured', () => {
  const ctx = createMockCtx()
  apply(ctx, VALID_CONFIG)

  assert.equal(ctx.registered.length, 1)
  assert.equal(ctx.registered[0].name, 'knowledge_query')
})

test('apply registers system prompt section when injectPromptGuidance is true', () => {
  const ctx = createMockCtx()
  apply(ctx, VALID_CONFIG)

  assert.equal(ctx.sections.length, 1)
  assert.equal(ctx.sections[0].name, 'tool:knowledge_base')
  assert.equal(ctx.sections[0].order, 107)
  assert.equal(ctx.sections[0].text, TOOLS_PROMPT)
  // Literal text: the harness would otherwise interpolate `{{variable}}` references.
  assert.equal(ctx.sections[0].interpolate, false)
})

test('apply skips system prompt section when injectPromptGuidance is false', () => {
  const ctx = createMockCtx()
  apply(ctx, { ...VALID_CONFIG, injectPromptGuidance: false })

  assert.equal(ctx.registered.length, 1) // tool still registered
  assert.equal(ctx.sections.length, 0)    // but no prompt section
})

test('apply logs active status on success', () => {
  const ctx = createMockCtx()
  apply(ctx, VALID_CONFIG)

  const infoCalls = ctx.logger.calls.filter(c => c.level === 'info')
  assert.ok(infoCalls.some(c => c.message.includes('active')))
  assert.ok(infoCalls.some(c => c.message.includes('kb-123')))
})

// ── apply: disabled ──

test('apply does nothing when enabled is false', () => {
  const ctx = createMockCtx()
  apply(ctx, { ...VALID_CONFIG, enabled: false })

  assert.equal(ctx.registered.length, 0)
  assert.equal(ctx.sections.length, 0)
})

// ── apply: unconfigured ──

test('apply does not register tools when baseUrl is missing', () => {
  const ctx = createMockCtx()
  apply(ctx, { ...VALID_CONFIG, baseUrl: '' })

  assert.equal(ctx.registered.length, 0)
  assert.equal(ctx.sections.length, 0)
})

test('apply does not register tools when knowledgeBaseId is missing', () => {
  const ctx = createMockCtx()
  apply(ctx, { ...VALID_CONFIG, knowledgeBaseId: '' })

  assert.equal(ctx.registered.length, 0)
})

test('apply does not register tools when apiToken is missing', () => {
  const ctx = createMockCtx()
  apply(ctx, { ...VALID_CONFIG, apiToken: '' })

  assert.equal(ctx.registered.length, 0)
})

// ── apply: no systemPrompt available ──

test('apply tolerates missing systemPrompt service gracefully', () => {
  const ctx = createMockCtx()
  // Override get to return undefined for everything
  ctx.get = () => undefined

  apply(ctx, VALID_CONFIG)

  // Tool should still be registered
  assert.equal(ctx.registered.length, 1)
  // No sections since systemPrompt is unavailable
  assert.equal(ctx.sections.length, 0)
})

test('apply tolerates ctx without get method', () => {
  const ctx = createMockCtx()
  delete ctx.get

  apply(ctx, VALID_CONFIG)

  assert.equal(ctx.registered.length, 1)
  assert.equal(ctx.sections.length, 0)
})

// ── apply: undefined config ──

test('apply handles undefined rawConfig (uses defaults)', () => {
  const ctx = createMockCtx()
  // With no config and no env vars, the plugin will be enabled but unconfigured
  // (no baseUrl, knowledgeBaseId, apiToken) so no tools should register.
  apply(ctx, undefined)

  assert.equal(ctx.registered.length, 0)
})

// ── Environment variable config ──

test('apply reads config from environment variables', () => {
  const saved = {
    BASE_URL: process.env.DSH_KB_BASE_URL,
    KB_ID: process.env.DSH_KB_KNOWLEDGE_BASE_ID,
    TOKEN: process.env.DSH_KB_API_TOKEN,
  }
  try {
    process.env.DSH_KB_BASE_URL = 'https://env.example.com'
    process.env.DSH_KB_KNOWLEDGE_BASE_ID = 'env-kb'
    process.env.DSH_KB_API_TOKEN = 'env-token'

    const ctx = createMockCtx()
    apply(ctx, { enabled: true })

    assert.equal(ctx.registered.length, 1)
    assert.equal(ctx.registered[0].name, 'knowledge_query')
  } finally {
    // Restore
    if (saved.BASE_URL === undefined) delete process.env.DSH_KB_BASE_URL
    else process.env.DSH_KB_BASE_URL = saved.BASE_URL
    if (saved.KB_ID === undefined) delete process.env.DSH_KB_KNOWLEDGE_BASE_ID
    else process.env.DSH_KB_KNOWLEDGE_BASE_ID = saved.KB_ID
    if (saved.TOKEN === undefined) delete process.env.DSH_KB_API_TOKEN
    else process.env.DSH_KB_API_TOKEN = saved.TOKEN
  }
})

// ── Runtime config file ──

function writeConfigFile(content) {
  const dir = join(dshHome, 'plugins', 'dsh-agentarts-knowledge-base')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'config.json'), content)
  return dir
}

test('apply reads the runtime config file and prefers it over the bundle row', () => {
  const dir = writeConfigFile([
    '{',
    '  // the file carries the deployment coordinates',
    '  "baseUrl": "https://file.example.com",',
    '  "knowledgeBaseId": "file-kb",',
    '  "apiToken": "file-token"',
    '}',
  ].join('\n'))
  try {
    const ctx = createMockCtx()
    apply(ctx, { enabled: true, knowledgeBaseId: 'row-kb' })

    assert.equal(ctx.registered.length, 1)
    assert.ok(ctx.logger.calls.some(c => c.level === 'info' && c.message.includes('file-kb')))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('apply warns and keeps working when the runtime config file is malformed', () => {
  const dir = writeConfigFile('{ not json')
  try {
    const ctx = createMockCtx()
    apply(ctx, VALID_CONFIG)

    assert.equal(ctx.registered.length, 1)
    assert.ok(ctx.logger.calls.some(c => c.level === 'warn' && /config file ignored/.test(c.message)))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
