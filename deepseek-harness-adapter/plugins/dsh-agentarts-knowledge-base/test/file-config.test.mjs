/**
 * Unit tests for the runtime configuration file.
 *
 * Covers JSONC comment stripping, path resolution, and the three outcomes of a
 * read: a parsed object, an absent file, and an unusable file.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { configFilePath, readFileConfig, stripJsonComments } from '../src/file-config.js'

// ── stripJsonComments ──

test('stripJsonComments removes line and block comments', () => {
  const source = [
    '{',
    '  // a line comment',
    '  "a": 1, /* a block comment */',
    '  "b": 2',
    '}',
  ].join('\n')

  assert.deepEqual(JSON.parse(stripJsonComments(source)), { a: 1, b: 2 })
})

test('stripJsonComments keeps comment-like text inside strings', () => {
  const source = '{ "url": "https://example.com/a//b", "note": "/* not a comment */" }'

  assert.deepEqual(JSON.parse(stripJsonComments(source)), {
    url: 'https://example.com/a//b',
    note: '/* not a comment */',
  })
})

test('stripJsonComments keeps escaped quotes inside strings', () => {
  const source = '{ "quote": "a \\" // b" }'

  assert.deepEqual(JSON.parse(stripJsonComments(source)), { quote: 'a " // b' })
})

// ── configFilePath ──

test('configFilePath resolves under DSH_HOME', () => {
  const path = configFilePath({ DSH_HOME: '/opt/dsh' })

  assert.equal(path, join('/opt/dsh', 'plugins', 'dsh-agentarts-knowledge-base', 'config.json'))
})

test('configFilePath falls back to the home directory', () => {
  const path = configFilePath({})

  assert.match(path, /plugins[\\/]dsh-agentarts-knowledge-base[\\/]config\.json$/)
})

// ── readFileConfig ──

function withConfigDir(run) {
  const home = mkdtempSync(join(tmpdir(), 'kb-file-config-'))
  const dir = join(home, 'plugins', 'dsh-agentarts-knowledge-base')
  mkdirSync(dir, { recursive: true })
  try {
    return run({ home, dir, path: join(dir, 'config.json') })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}

test('readFileConfig reports a missing file without an error', () => {
  withConfigDir(({ home, path }) => {
    const result = readFileConfig({ DSH_HOME: home })

    assert.equal(result.path, path)
    assert.equal(result.config, undefined)
    assert.equal(result.error, undefined)
  })
})

test('readFileConfig parses a JSONC file', () => {
  withConfigDir(({ home, path }) => {
    writeFileSync(path, '{\n  // comment\n  "baseUrl": "https://api.example.com",\n  "defaults": { "topK": 8 }\n}\n')

    const result = readFileConfig({ DSH_HOME: home })

    assert.equal(result.error, undefined)
    assert.deepEqual(result.config, { baseUrl: 'https://api.example.com', defaults: { topK: 8 } })
  })
})

test('readFileConfig reports a malformed file', () => {
  withConfigDir(({ home, path }) => {
    writeFileSync(path, '{ not json')

    const result = readFileConfig({ DSH_HOME: home })

    assert.equal(result.config, undefined)
    assert.match(result.error, /parse failed/)
  })
})

test('readFileConfig rejects a non-object root', () => {
  withConfigDir(({ home, path }) => {
    writeFileSync(path, '[1, 2]')

    const result = readFileConfig({ DSH_HOME: home })

    assert.equal(result.config, undefined)
    assert.match(result.error, /root must be an object/)
  })
})
