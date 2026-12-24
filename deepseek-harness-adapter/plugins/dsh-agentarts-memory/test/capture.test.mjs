import test from 'node:test'
import assert from 'node:assert/strict'

import { flattenBlocks, isHumanUserMessage, renderTurns, TURN_CHAR_LIMIT } from '../src/capture.js'

const userEvent = (text) => ({ type: 'user/message', data: { content: [{ type: 'text', text }] } })
const assistantEvent = (text) => ({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text }] } } })
const sourcedUserEvent = (text, source) => ({ type: 'user/message', data: { content: [{ type: 'text', text }], source } })

test('flattenBlocks joins text blocks only', () => {
  assert.equal(flattenBlocks([{ type: 'text', text: 'a' }, { type: 'tool_use', id: 'x' }]), 'a')
  assert.equal(flattenBlocks('direct'), 'direct')
  assert.equal(flattenBlocks(undefined), '')
})

test('renderTurns keeps dialogue and drops tool traffic', () => {
  const events = [
    userEvent('hi'),
    { type: 'tool/call', data: { name: 'bash', arguments: '{"command":"ls"}' } },
    { type: 'tool/result', data: { message: { content: [{ content: [{ type: 'text', text: 'secret' }] }] } } },
    assistantEvent('hello'),
  ]
  assert.deepEqual(renderTurns(events, 10), [
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: 'hello' },
  ])
})

test('renderTurns keeps the newest turns and honours the cap', () => {
  const events = [userEvent('one'), assistantEvent('two'), userEvent('three'), assistantEvent('four')]
  assert.deepEqual(renderTurns(events, 2), [
    { role: 'user', content: 'three' },
    { role: 'assistant', content: 'four' },
  ])
})

test('renderTurns truncates one oversized turn', () => {
  const [turn] = renderTurns([userEvent('x'.repeat(TURN_CHAR_LIMIT + 500))], 5)
  assert.equal(turn.content.length, TURN_CHAR_LIMIT)
})

test('renderTurns skips empty content and junk events', () => {
  const events = [userEvent(''), { type: 'turn/start' }, null, { type: 'user/message' }]
  assert.deepEqual(renderTurns(events, 5), [])
  assert.deepEqual(renderTurns(undefined, 5), [])
})

test('isHumanUserMessage distinguishes the human from injected context', () => {
  assert.equal(isHumanUserMessage(userEvent('hi')), true, 'source-less fixture is dialogue')
  assert.equal(isHumanUserMessage(sourcedUserEvent('hi', { kind: 'user' })), true)
  assert.equal(isHumanUserMessage(sourcedUserEvent('hi', { kind: 'user', rpcId: 'r1' })), true, 'user-rpc is still the human')
  assert.equal(isHumanUserMessage(sourcedUserEvent('ctx', { kind: 'dsh-agentarts-memory', form: 'recall' })), false)
  assert.equal(isHumanUserMessage(sourcedUserEvent('now', { kind: 'time-context', form: 'snapshot' })), false)
  assert.equal(isHumanUserMessage(assistantEvent('hello')), false)
  assert.equal(isHumanUserMessage(null), false)
})

test('renderTurns drops injected recall and time context, keeps the human dialogue', () => {
  const events = [
    sourcedUserEvent('[AgentArts memory] recalled fact', { kind: 'dsh-agentarts-memory', form: 'recall' }),
    sourcedUserEvent('整理文档', { kind: 'user' }),
    sourcedUserEvent('Time sampled ...', { kind: 'time-context', form: 'snapshot' }),
    assistantEvent('好的'),
  ]
  assert.deepEqual(renderTurns(events, 10), [
    { role: 'user', content: '整理文档' },
    { role: 'assistant', content: '好的' },
  ])
})
