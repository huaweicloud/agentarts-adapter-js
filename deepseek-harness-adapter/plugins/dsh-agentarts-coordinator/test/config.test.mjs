import assert from 'node:assert/strict'
import { test } from 'node:test'

import { normalizeAgent, resolveConfig, validateUrl } from '../src/config.js'

test('defaults: enabled with an empty allowlist', () => {
  const config = resolveConfig(undefined, {})
  assert.equal(config.enabled, true)
  assert.deepEqual(config.agents, [])
  assert.deepEqual(config.problems, [])
  assert.equal(config.requestTimeoutMs, 30000)
  assert.equal(config.maxInFlight, 4)
})

test('enabled: environment wins over the patch row', () => {
  assert.equal(resolveConfig({ enabled: false }, {}).enabled, false)
  assert.equal(resolveConfig({ enabled: false }, { AGENTARTS_A2A_ENABLED: '1' }).enabled, true)
  assert.equal(resolveConfig({ enabled: true }, { AGENTARTS_A2A_ENABLED: 'off' }).enabled, false)
})

test('agents come from the patch row and are normalized', () => {
  const config = resolveConfig(
    {
      agents: [
        {
          name: 'Research',
          url: 'https://research.example.com/',
          tokenEnv: 'AGENTARTS_A2A_TOKEN_RESEARCH',
          description: 'Deep research.',
        },
      ],
    },
    {},
  )
  assert.equal(config.agents.length, 1)
  assert.deepEqual(config.agents[0], {
    name: 'research',
    url: 'https://research.example.com',
    cardUrl: 'https://research.example.com/.well-known/agent-card.json',
    tokenEnv: 'AGENTARTS_A2A_TOKEN_RESEARCH',
    description: 'Deep research.',
  })
})

test('environment agents replace the patch row entirely', () => {
  const config = resolveConfig(
    { agents: [{ name: 'patch', url: 'https://patch.example.com' }] },
    { AGENTARTS_A2A_AGENTS: JSON.stringify([{ name: 'env', url: 'https://env.example.com' }]) },
  )
  assert.deepEqual(
    config.agents.map((agent) => agent.name),
    ['env'],
  )
})

test('invalid environment JSON is reported and falls back to the patch row', () => {
  const config = resolveConfig(
    { agents: [{ name: 'patch', url: 'https://patch.example.com' }] },
    { AGENTARTS_A2A_AGENTS: 'not json' },
  )
  assert.equal(config.agents.length, 1)
  assert.equal(config.agents[0].name, 'patch')
  assert.equal(config.problems.length, 1)
  assert.match(config.problems[0], /not valid JSON/)
})

test('invalid entries are skipped without dropping valid ones', () => {
  const config = resolveConfig(
    {
      agents: [
        { name: 'Good', url: 'https://good.example.com' },
        { name: 'Bad Name', url: 'https://bad.example.com' },
        { name: 'plain', url: 'http://plain.example.com' },
        { name: 'good', url: 'https://duplicate.example.com' },
      ],
    },
    {},
  )
  assert.deepEqual(
    config.agents.map((agent) => agent.name),
    ['good'],
  )
  assert.equal(config.problems.length, 3)
  assert.match(config.problems[0], /name must be/)
  assert.match(config.problems[1], /https/)
  assert.match(config.problems[2], /duplicated/)
})

test('URL validation: https everywhere, http only on loopback', () => {
  assert.equal(validateUrl('https://example.com').url, 'https://example.com')
  assert.equal(validateUrl('http://localhost:8001').url, 'http://localhost:8001')
  assert.equal(validateUrl('http://127.0.0.1:8001').url, 'http://127.0.0.1:8001')
  assert.match(validateUrl('http://example.com').error, /https/)
  assert.match(validateUrl('https://user:pass@example.com').error, /credentials/)
  assert.match(validateUrl('https://example.com?x=1').error, /query or fragment/)
  assert.match(validateUrl('relative/path').error, /absolute URL/)
})

test('agent rejects tokenEnv and token together', () => {
  const result = normalizeAgent(
    { name: 'a', url: 'https://a.example.com', tokenEnv: 'A2A_TOKEN', token: 'x' },
    0,
  )
  assert.match(result.error, /either tokenEnv or token/)
})

test('agent accepts a card URL and an endpoint override', () => {
  const result = normalizeAgent(
    {
      name: 'a',
      url: 'https://a.example.com',
      cardUrl: 'https://cards.example.com/a.json',
      endpoint: 'https://a.example.com/rpc',
    },
    0,
  )
  assert.equal(result.agent.cardUrl, 'https://cards.example.com/a.json')
  assert.equal(result.agent.endpoint, 'https://a.example.com/rpc')
})

test('numeric settings are clamped', () => {
  const config = resolveConfig(
    {
      requestTimeoutMs: 10,
      delegateWaitMs: -5,
      pollIntervalMs: 1_000_000,
      maxInFlight: 1000,
      cardCacheMs: -1,
    },
    {},
  )
  assert.equal(config.requestTimeoutMs, 1000)
  assert.equal(config.delegateWaitMs, 0)
  assert.equal(config.pollIntervalMs, 60000)
  assert.equal(config.maxInFlight, 32)
  assert.equal(config.cardCacheMs, 0)
})
