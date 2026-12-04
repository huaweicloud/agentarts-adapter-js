import assert from 'node:assert/strict'
import { test } from 'node:test'

import { applyTools, createLimiter, shapeTask, textFromParts, waitForTask } from '../src/tools.js'

const AGENT = { name: 'worker', url: 'https://worker.example.com' }

function baseConfig(overrides = {}) {
  return {
    agents: [AGENT],
    maxMessageChars: 20000,
    maxArtifactChars: 8000,
    delegateWaitMs: 5000,
    pollIntervalMs: 1,
    maxInFlight: 4,
    ...overrides,
  }
}

function createContext() {
  const definitions = []
  const ctx = {
    tools: {
      register(definition) {
        definitions.push(definition)
        return () => {}
      },
    },
    effect(fn) {
      fn()
      return () => {}
    },
    get() {
      return undefined
    },
    logger: { info() {}, warn() {} },
  }
  return { ctx, definitions }
}

function register(config, client) {
  const { ctx, definitions } = createContext()
  applyTools(ctx, { config, client, log: { info() {}, warn() {} } })
  const byName = Object.fromEntries(definitions.map((definition) => [definition.name, definition]))
  return { definitions, byName }
}

const exec = { signal: new AbortController().signal }

test('textFromParts: joins text and describes binaries without fetching', () => {
  assert.deepEqual(textFromParts([{ text: 'a' }, { text: 'b' }], 0), { text: 'a\nb', truncated: false })
  assert.equal(textFromParts([{ url: 'https://x/y.pdf' }], 0).text, '[file https://x/y.pdf]')
  assert.equal(textFromParts([{ raw: 'AAAA', mediaType: 'image/png' }], 0).text, '[binary image/png]')
  assert.equal(textFromParts([{ text: 'abcdef' }], 3).truncated, true)
})

test('shapeTask: prefers an answer artifact, keeps state and failure text', () => {
  const shaped = shapeTask(
    {
      id: 't1',
      contextId: 'c1',
      status: { state: 'TASK_STATE_COMPLETED', message: { parts: [{ text: 'done' }] } },
      artifacts: [
        { artifactId: 'notes', parts: [{ text: 'raw notes' }] },
        { artifactId: 'answer', parts: [{ text: 'final answer' }] },
      ],
    },
    8000,
  )
  assert.equal(shaped.answer, 'final answer')
  assert.equal(shaped.state, 'TASK_STATE_COMPLETED')
  assert.equal(shaped.terminal, true)
  assert.equal(shaped.artifacts.length, 2)

  const failed = shapeTask({ id: 't2', status: { state: 'TASK_STATE_FAILED' } }, 8000)
  assert.equal(failed.terminal, true)
  assert.match(failed.error, /TASK_STATE_FAILED/)
})

test('waitForTask: polls until completed and reports elapsed time', async () => {
  const states = ['TASK_STATE_WORKING', 'TASK_STATE_WORKING', 'TASK_STATE_COMPLETED']
  let calls = 0
  const client = {
    async getTask() {
      const state = states[Math.min(calls, states.length - 1)]
      calls += 1
      return { id: 't1', status: { state } }
    },
  }
  const result = await waitForTask({
    client,
    agent: AGENT,
    taskId: 't1',
    waitMs: 1000,
    pollIntervalMs: 1,
    signal: exec.signal,
  })
  assert.equal(result.task.status.state, 'TASK_STATE_COMPLETED')
  assert.equal(calls, 3)
})

test('delegate: returns an immediate message without creating a task', async () => {
  const client = {
    async sendMessage() {
      return { message: { parts: [{ text: 'direct answer' }] } }
    },
  }
  const { byName } = register(baseConfig(), client)
  const result = await byName.a2a_delegate.execute({ agent: 'worker', message: 'hi' }, exec)
  assert.equal(result.kind, 'message')
  assert.equal(result.answer, 'direct answer')
})

test('delegate: sends a task, waits, and returns the completed answer', async () => {
  const sends = []
  const client = {
    async sendMessage(_agent, message) {
      sends.push(message)
      return { task: { id: 't1', status: { state: 'TASK_STATE_SUBMITTED' } } }
    },
    async getTask() {
      return {
        id: 't1',
        status: { state: 'TASK_STATE_COMPLETED' },
        artifacts: [{ artifactId: 'answer', parts: [{ text: 'result text' }] }],
      }
    },
  }
  const { byName } = register(baseConfig(), client)
  const result = await byName.a2a_delegate.execute(
    { agent: 'worker', message: 'do it', context_id: 'ctx', wait_ms: 2000 },
    exec,
  )

  assert.deepEqual(sends[0].text, 'do it')
  assert.equal(sends[0].contextId, 'ctx')
  assert.equal(result.kind, 'task')
  assert.equal(result.answer, 'result text')
  assert.equal(result.pending, false)
})

test('delegate: wait_ms 0 returns the running task without polling', async () => {
  let gets = 0
  const client = {
    async sendMessage() {
      return { task: { id: 't1', status: { state: 'TASK_STATE_WORKING' } } }
    },
    async getTask() {
      gets += 1
      return { id: 't1', status: { state: 'TASK_STATE_WORKING' } }
    },
  }
  const { byName } = register(baseConfig(), client)
  const result = await byName.a2a_delegate.execute({ agent: 'worker', message: 'go', wait_ms: 0 }, exec)
  assert.equal(gets, 1)
  assert.equal(result.pending, true)
  assert.equal(result.terminal, false)
})

test('delegate: rejects unknown agents and oversized messages', async () => {
  const { byName } = register(baseConfig({ maxMessageChars: 10 }), {})
  await assert.rejects(
    () => byName.a2a_delegate.execute({ agent: 'nobody', message: 'hi' }, exec),
    /unknown A2A agent "nobody".*configured agents: worker/,
  )
  await assert.rejects(
    () => byName.a2a_delegate.execute({ agent: 'worker', message: 'x'.repeat(20) }, exec),
    /maxMessageChars/,
  )
})

test('delegate: a failed task carries its status text as an error', async () => {
  const client = {
    async sendMessage() {
      return { task: { id: 't1', status: { state: 'TASK_STATE_SUBMITTED' } } }
    },
    async getTask() {
      return {
        id: 't1',
        status: { state: 'TASK_STATE_FAILED', message: { parts: [{ text: 'model overloaded' }] } },
      }
    },
  }
  const { byName } = register(baseConfig(), client)
  const result = await byName.a2a_delegate.execute({ agent: 'worker', message: 'go', wait_ms: 100 }, exec)
  assert.equal(result.state, 'TASK_STATE_FAILED')
  assert.equal(result.error, 'model overloaded')
})

test('task: returns needs_input so the model knows to send a follow-up', async () => {
  const client = {
    async getTask() {
      return {
        id: 't1',
        status: { state: 'TASK_STATE_INPUT_REQUIRED', message: { parts: [{ text: 'which year?' }] } },
      }
    },
  }
  const { byName } = register(baseConfig(), client)
  const result = await byName.a2a_task.execute({ agent: 'worker', task_id: 't1' }, exec)
  assert.equal(result.needs_input, true)
  assert.equal(result.pending, false)
  assert.equal(result.answer, 'which year?')
})

test('cancel: reports whether the task ended canceled', async () => {
  let cancelled
  const client = {
    async cancelTask(_agent, taskId) {
      cancelled = taskId
      return { id: taskId, status: { state: 'TASK_STATE_CANCELED' } }
    },
  }
  const { byName } = register(baseConfig(), client)
  const result = await byName.a2a_cancel.execute({ agent: 'worker', task_id: 't1' }, exec)
  assert.equal(cancelled, 't1')
  assert.equal(result.cancelled, true)
})

test('agents: one unreachable agent does not fail the list', async () => {
  const client = {
    async card(agent) {
      if (agent.name === 'down') throw new Error('connection refused')
      return { name: 'Worker', version: '1.0', skills: [{ id: 's', name: 'Skill' }] }
    },
  }
  const config = baseConfig({
    agents: [AGENT, { name: 'down', url: 'https://down.example.com' }],
  })
  const { byName } = register(config, client)
  const result = await byName.a2a_agents.execute({}, exec)
  assert.equal(result.total, 2)
  assert.equal(result.agents[0].reachable, true)
  assert.equal(result.agents[0].card.skills[0].id, 's')
  assert.equal(result.agents[1].reachable, false)
  assert.match(result.agents[1].error, /connection refused/)
})

test('createLimiter: never exceeds the configured concurrency', async () => {
  let active = 0
  let peak = 0
  const limit = createLimiter(2)
  await Promise.all(
    Array.from({ length: 6 }, () =>
      limit(async () => {
        active += 1
        peak = Math.max(peak, active)
        await new Promise((resolve) => setTimeout(resolve, 5))
        active -= 1
      }),
    ),
  )
  assert.ok(peak <= 2, `peak ${peak}`)
})
