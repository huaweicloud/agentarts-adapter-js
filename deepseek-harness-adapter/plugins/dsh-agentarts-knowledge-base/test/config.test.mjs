/**
 * Unit tests for configuration resolution.
 *
 * Verifies that environment variables take precedence over config.json values,
 * and that all defaults are correctly applied when neither source provides a value.
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import {
  resolveConfig,
  checkReady,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_TOP_K,
  DEFAULT_MIN_SCORE,
  DEFAULT_RERANK,
  DEFAULT_INJECT_PROMPT,
} from '../src/config.js'

test('resolveConfig applies all defaults when no config is provided', () => {
  const config = resolveConfig(undefined, {})
  assert.equal(config.enabled, true)
  assert.equal(config.baseUrl, '')
  assert.equal(config.knowledgeBaseId, '')
  assert.equal(config.apiToken, '')
  assert.equal(config.timeoutMs, DEFAULT_TIMEOUT_MS)
  assert.equal(config.defaults.topK, DEFAULT_TOP_K)
  assert.equal(config.defaults.minScore, DEFAULT_MIN_SCORE)
  assert.equal(config.defaults.rerank, DEFAULT_RERANK)
  assert.equal(config.injectPromptGuidance, DEFAULT_INJECT_PROMPT)
})

test('resolveConfig reads values from config.json when environment is empty', () => {
  const config = resolveConfig({
    baseUrl: 'https://api.example.com',
    knowledgeBaseId: 'kb-123',
    apiToken: 'secret-token',
    timeoutMs: 5000,
    defaults: {
      topK: 10,
      minScore: 0.7,
      rerank: true,
    },
    injectPromptGuidance: false,
  }, {})

  assert.equal(config.baseUrl, 'https://api.example.com')
  assert.equal(config.knowledgeBaseId, 'kb-123')
  assert.equal(config.apiToken, 'secret-token')
  assert.equal(config.timeoutMs, 5000)
  assert.equal(config.defaults.topK, 10)
  assert.equal(config.defaults.minScore, 0.7)
  assert.equal(config.defaults.rerank, true)
  assert.equal(config.injectPromptGuidance, false)
})

test('resolveConfig prioritizes environment variables over config.json', () => {
  const config = resolveConfig({
    baseUrl: 'https://config.example.com',
    knowledgeBaseId: 'config-kb',
    apiToken: 'config-token',
    timeoutMs: 5000,
    defaults: {
      topK: 10,
      minScore: 0.7,
      rerank: true,
    },
    injectPromptGuidance: false,
  }, {
    DSH_KB_BASE_URL: 'https://env.example.com',
    DSH_KB_KNOWLEDGE_BASE_ID: 'env-kb',
    DSH_KB_API_TOKEN: 'env-token',
    DSH_KB_TIMEOUT_MS: '8000',
    DSH_KB_TOP_K: '20',
    DSH_KB_MIN_SCORE: '0.9',
    DSH_KB_RERANK: 'false',
    DSH_KB_INJECT_PROMPT_GUIDANCE: 'true',
  })

  assert.equal(config.baseUrl, 'https://env.example.com')
  assert.equal(config.knowledgeBaseId, 'env-kb')
  assert.equal(config.apiToken, 'env-token')
  assert.equal(config.timeoutMs, 8000)
  assert.equal(config.defaults.topK, 20)
  assert.equal(config.defaults.minScore, 0.9)
  assert.equal(config.defaults.rerank, false)
  assert.equal(config.injectPromptGuidance, true)
})

test('resolveConfig handles enabled flag from environment', () => {
  const config1 = resolveConfig({}, { DSH_KB_ENABLED: 'false' })
  assert.equal(config1.enabled, false)

  const config2 = resolveConfig({}, { DSH_KB_ENABLED: 'true' })
  assert.equal(config2.enabled, true)

  const config3 = resolveConfig({}, { DSH_KB_ENABLED: '0' })
  assert.equal(config3.enabled, false)

  const config4 = resolveConfig({}, { DSH_KB_ENABLED: '1' })
  assert.equal(config4.enabled, true)
})

test('resolveConfig clamps timeoutMs to valid range', () => {
  const config1 = resolveConfig({ timeoutMs: 50 }, {})
  assert.equal(config1.timeoutMs, 100) // min

  const config2 = resolveConfig({ timeoutMs: 200000 }, {})
  assert.equal(config2.timeoutMs, 120000) // max

  const config3 = resolveConfig({ timeoutMs: 5000 }, {})
  assert.equal(config3.timeoutMs, 5000) // within range
})

test('resolveConfig clamps topK to valid range', () => {
  const config1 = resolveConfig({ defaults: { topK: 0 } }, {})
  assert.equal(config1.defaults.topK, 1) // min

  const config2 = resolveConfig({ defaults: { topK: 2000 } }, {})
  assert.equal(config2.defaults.topK, 1000) // max

  const config3 = resolveConfig({ defaults: { topK: 50 } }, {})
  assert.equal(config3.defaults.topK, 50) // within range
})

test('resolveConfig clamps minScore to valid range', () => {
  const config1 = resolveConfig({ defaults: { minScore: -0.5 } }, {})
  assert.equal(config1.defaults.minScore, 0) // min

  const config2 = resolveConfig({ defaults: { minScore: 1.5 } }, {})
  assert.equal(config2.defaults.minScore, 1) // max

  const config3 = resolveConfig({ defaults: { minScore: 0.6 } }, {})
  assert.equal(config3.defaults.minScore, 0.6) // within range
})

test('resolveConfig handles invalid types gracefully', () => {
  const config = resolveConfig({
    enabled: 'yes',
    baseUrl: 123,
    timeoutMs: 'invalid',
    defaults: {
      topK: 'ten',
      minScore: 'high',
      rerank: 'maybe',
    },
  }, {})

  assert.equal(config.enabled, true) // defaults
  assert.equal(config.baseUrl, '')
  assert.equal(config.timeoutMs, DEFAULT_TIMEOUT_MS)
  assert.equal(config.defaults.topK, DEFAULT_TOP_K)
  assert.equal(config.defaults.minScore, DEFAULT_MIN_SCORE)
  assert.equal(config.defaults.rerank, DEFAULT_RERANK)
})

test('resolveConfig trims whitespace from string values', () => {
  const config = resolveConfig({
    baseUrl: '  https://api.example.com  ',
    knowledgeBaseId: '  kb-123  ',
    apiToken: '  token  ',
  }, {})

  assert.equal(config.baseUrl, 'https://api.example.com')
  assert.equal(config.knowledgeBaseId, 'kb-123')
  assert.equal(config.apiToken, 'token')
})

test('resolveConfig prefers the runtime config file over the bundle row', () => {
  const config = resolveConfig({
    baseUrl: 'https://row.example.com',
    knowledgeBaseId: 'row-kb',
    apiToken: 'row-token',
    timeoutMs: 5000,
    defaults: { topK: 10, minScore: 0.7, rerank: true },
  }, {}, {
    knowledgeBaseId: 'file-kb',
    defaults: { topK: 20 },
  })

  assert.equal(config.baseUrl, 'https://row.example.com')
  assert.equal(config.knowledgeBaseId, 'file-kb')
  assert.equal(config.apiToken, 'row-token')
  assert.equal(config.timeoutMs, 5000)
  assert.equal(config.defaults.topK, 20)
  assert.equal(config.defaults.minScore, 0.7)
  assert.equal(config.defaults.rerank, true)
})

test('resolveConfig prefers the environment over the runtime config file', () => {
  const config = resolveConfig({
    knowledgeBaseId: 'row-kb',
  }, {
    DSH_KB_KNOWLEDGE_BASE_ID: 'env-kb',
  }, {
    knowledgeBaseId: 'file-kb',
  })

  assert.equal(config.knowledgeBaseId, 'env-kb')
})

test('resolveConfig reads numeric configuration values written as strings', () => {
  const config = resolveConfig({
    timeoutMs: '5000',
    defaults: { topK: '10', minScore: '0.7' },
  }, {})

  assert.equal(config.timeoutMs, 5000)
  assert.equal(config.defaults.topK, 10)
  assert.equal(config.defaults.minScore, 0.7)
})

test('resolveConfig falls back to the defaults for unusable configuration values', () => {
  const config = resolveConfig({
    timeoutMs: 'not-a-number',
    defaults: { topK: 'lots', minScore: 'high' },
  }, {})

  assert.equal(config.timeoutMs, DEFAULT_TIMEOUT_MS)
  assert.equal(config.defaults.topK, DEFAULT_TOP_K)
  assert.equal(config.defaults.minScore, DEFAULT_MIN_SCORE)
})

test('checkReady returns ok when all required fields are present', () => {
  const config = resolveConfig({
    baseUrl: 'https://api.example.com',
    knowledgeBaseId: 'kb-123',
    apiToken: 'token',
  }, {})

  const result = checkReady(config)
  assert.deepEqual(result, { ok: true })
})

test('checkReady returns error when enabled is false', () => {
  const config = resolveConfig({
    enabled: false,
    baseUrl: 'https://api.example.com',
    knowledgeBaseId: 'kb-123',
    apiToken: 'token',
  }, {})

  const result = checkReady(config)
  assert.equal(result.ok, false)
  assert.match(result.reason, /disabled/)
})

test('checkReady returns error when baseUrl is empty', () => {
  const config = resolveConfig({
    knowledgeBaseId: 'kb-123',
    apiToken: 'token',
  }, {})

  const result = checkReady(config)
  assert.equal(result.ok, false)
  assert.match(result.reason, /baseUrl/)
})

test('checkReady returns error when knowledgeBaseId is empty', () => {
  const config = resolveConfig({
    baseUrl: 'https://api.example.com',
    apiToken: 'token',
  }, {})

  const result = checkReady(config)
  assert.equal(result.ok, false)
  assert.match(result.reason, /knowledgeBaseId/)
})

test('checkReady returns error when apiToken is empty', () => {
  const config = resolveConfig({
    baseUrl: 'https://api.example.com',
    knowledgeBaseId: 'kb-123',
  }, {})

  const result = checkReady(config)
  assert.equal(result.ok, false)
  assert.match(result.reason, /apiToken/)
})
