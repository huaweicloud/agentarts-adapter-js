/**
 * Tests for the logger module.
 *
 * createLogger delegates to ctx.logger when available and falls back to
 * console.warn for warnings. Info messages are suppressed when no host
 * logger is present.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { createLogger } from '../src/log.js'

test('with host logger: info delegates to host.info', () => {
  const calls = []
  const ctx = { logger: { info: (m) => calls.push(['info', m]), warn: (m) => calls.push(['warn', m]) } }
  const log = createLogger(ctx, 'test-plugin')

  log.info('hello')
  assert.deepEqual(calls, [['info', 'hello']])
})

test('with host logger: warn delegates to host.warn', () => {
  const calls = []
  const ctx = { logger: { info: (m) => calls.push(['info', m]), warn: (m) => calls.push(['warn', m]) } }
  const log = createLogger(ctx, 'test-plugin')

  log.warn('something bad')
  assert.deepEqual(calls, [['warn', 'something bad']])
})

test('without host logger: info is suppressed (no console output)', () => {
  const ctx = {} // no logger property
  const log = createLogger(ctx, 'test-plugin')

  // Should not throw or produce output
  log.info('this should be silent')
})

test('without host logger: warn falls back to console.warn with prefix', (t) => {
  const ctx = {}
  const log = createLogger(ctx, 'my-plugin')
  const original = console.warn
  const captured = []
  console.warn = (...args) => captured.push(args.join(' '))

  try {
    log.warn('bad thing')
    assert.equal(captured.length, 1)
    assert.equal(captured[0], '[my-plugin] bad thing')
  } finally {
    console.warn = original
  }
})

test('null ctx: warn falls back to console.warn', () => {
  const log = createLogger(null, 'p')
  const original = console.warn
  const captured = []
  console.warn = (...args) => captured.push(args.join(' '))

  try {
    log.warn('oops')
    assert.equal(captured.length, 1)
    assert.match(captured[0], /\[p\] oops/)
  } finally {
    console.warn = original
  }
})

test('messages are coerced to string', () => {
  const calls = []
  const ctx = { logger: { info: (m) => calls.push(m), warn: (m) => calls.push(m) } }
  const log = createLogger(ctx, 't')

  log.info(42)
  log.warn(true)
  assert.deepEqual(calls, ['42', 'true'])
})

test('host logger with missing method: warn falls back to console.warn', () => {
  const ctx = { logger: { info: () => {} } } // no warn method
  const log = createLogger(ctx, 'p')
  const original = console.warn
  const captured = []
  console.warn = (...args) => captured.push(args.join(' '))

  try {
    log.warn('fallback')
    assert.equal(captured.length, 1)
    assert.match(captured[0], /\[p\] fallback/)
  } finally {
    console.warn = original
  }
})
