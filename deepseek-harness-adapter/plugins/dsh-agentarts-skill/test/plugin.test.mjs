import assert from 'node:assert/strict'
import { test } from 'node:test'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zipSync } from 'fflate'

import { apply, inject, name as pluginName } from '../index.js'
import { preparePlaygroundPlugins, preparePlaygroundSkills } from '../src/playground.js'

function context(registrations = [], logs = []) {
  return {
    logger: {
      info(message) { logs.push(`info: ${message}`) },
      warn(message) { logs.push(`warn: ${message}`) },
    },
    skills: {
      registerProvider(create) {
        const lifecycle = new AbortController()
        const provider = create({ signal: lifecycle.signal, invalidate() {} })
        registrations.push(provider)
        return () => lifecycle.abort()
      },
    },
  }
}

function tempDir(t) {
  const directory = mkdtempSync(join(tmpdir(), 'skill-obs-plugin-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  return directory
}

test('apply registers a lazy provider for skills_config without downloading', async (t) => {
  const root = tempDir(t)
  const registrations = []
  const logs = []
  let fetches = 0
  await apply(context(registrations, logs), {
    enabled: true,
    mountDir: join(root, 'skills'),
    endpoint: 'https://obs.test',
    userBucket: 'bucket-a',
    skillsConfig: { 'id-1': { name: 'json-processor', description: 'Format JSON', version: 'v1' } },
  }, { fetchImpl: async () => { fetches += 1 } })
  assert.deepEqual(inject, ['skills'])
  assert.equal(pluginName, 'dsh-agentarts-skill')
  assert.ok(logs.some(line => line.includes('declared 1 skill(s): json-processor')))
  assert.equal(registrations.length, 1)
  assert.equal(fetches, 0)
  assert.equal(existsSync(join(root, 'skills')), false)
  const candidates = await registrations[0].list()
  assert.equal(candidates[0].description, 'Format JSON')
})

test('apply retains eager preparation for legacy id:name:version skills', async (t) => {
  const root = tempDir(t)
  const registrations = []
  const logs = []
  let fetches = 0
  const markdown = '---\nname: json-processor\ndescription: Legacy skill\n---\n\nLegacy body\n'
  const zip = zipSync({ 'json-processor/SKILL.md': Buffer.from(markdown) })
  await apply(context(registrations, logs), {
    enabled: true,
    mountDir: join(root, 'skills'),
    endpoint: 'https://obs.test',
    userBucket: 'bucket-a',
    skills: 'id-1:json-processor:v1',
  }, {
    fetchImpl: async () => {
      fetches += 1
      return new Response(Buffer.from(zip))
    },
  })
  assert.equal(registrations.length, 0)
  assert.equal(fetches, 1)
  assert.equal(existsSync(join(root, 'skills', 'json-processor', 'SKILL.md')), true)
  assert.ok(logs.some(line => line.includes('loaded skill(s): json-processor')))
})

test('legacy preparation logs the failed skill name and reason', async (t) => {
  const root = tempDir(t)
  const logs = []
  await apply(context([], logs), {
    enabled: true,
    mountDir: join(root, 'skills'),
    endpoint: 'https://obs.test',
    userBucket: 'bucket-a',
    skills: 'id-1:json-processor:v1',
  }, { fetchImpl: async () => new Response('missing', { status: 500 }) })
  assert.ok(logs.some(line => line.includes('skill json-processor: download failed: HTTP 500')))
  assert.ok(logs.some(line => line.includes('failed to load skill(s): json-processor')))
})

test('Playground loads the archive manifest and omits its signed download URL from errors', async (t) => {
  const root = tempDir(t)
  const mountDir = join(root, 'skills')
  const obs_url = 'https://obs.example/skill.zip?Signature=private-test-signature'
  const skills = [{ name: 'test-skill', description: 'Caller hint', obs_url }]
  const markdown = '---\nname: test-skill\ndescription: Description from package\n---\n'
  const archive = zipSync({ 'package/SKILL.md': Buffer.from(markdown) })
  await preparePlaygroundSkills(skills, mountDir, {
    credentialFactory: async () => assert.fail('A signed link should not load container credentials'),
    fetchImpl: async (url, options) => {
      assert.equal(url, obs_url)
      assert.equal(options.redirect, 'error')
      return new Response(archive)
    },
  })
  assert.equal(readFileSync(join(mountDir, 'test-skill', 'SKILL.md'), 'utf8'), markdown)
  await assert.rejects(preparePlaygroundSkills(skills, mountDir, { fetchImpl: async () => {
    throw new Error(obs_url)
  } }), { code: 'playground_skill_fetch_failed', message: 'Could not prepare a Playground skill' })
})

test('Playground signs an unsigned OBS object with temporary container credentials before download', async (t) => {
  const mountDir = join(tempDir(t), 'skills')
  const obs_url = 'https://agentarts-studio.obs.dualstack.cn-southwest-301.beta.myhuaweicloud.com:443/project/review%20skill.zip?versionId=v1'
  const markdown = '---\nname: test-skill\ndescription: Description from package\n---\n'
  const archive = zipSync({ 'package/SKILL.md': Buffer.from(markdown) })
  await preparePlaygroundSkills([{ name: 'test-skill', obs_url }], mountDir, {
    credentialFactory: async () => ({ ak: 'test-ak', sk: 'test-sk', securityToken: 'test-sts' }),
    fetchImpl: async (signedUrl, options) => {
      const signed = new URL(signedUrl)
      const input = new URL(obs_url)
      assert.equal(signed.origin, input.origin)
      assert.equal(signed.pathname, input.pathname)
      assert.equal(signed.searchParams.get('versionId'), 'v1')
      assert.equal(signed.searchParams.get('AccessKeyId'), 'test-ak')
      assert.equal(signed.searchParams.get('x-obs-security-token'), 'test-sts')
      assert.ok(signed.searchParams.get('Signature'))
      assert.ok(!signedUrl.includes('test-sk'))
      assert.equal(options.redirect, 'error')
      return new Response(archive)
    },
  })
  assert.equal(readFileSync(join(mountDir, 'test-skill', 'SKILL.md'), 'utf8'), markdown)
})

for (const reason of ['cancel', 'timeout']) {
  test(`Playground stops waiting for OBS credentials on ${reason} and removes staging`, async (t) => {
    const mountDir = join(tempDir(t), 'skills')
    const obs_url = 'https://test-bucket.obs.cn-north-4.myhuaweicloud.com/skill.zip'
    const controller = new AbortController()
    const deadline = new AbortController()
    t.mock.method(AbortSignal, 'timeout', () => deadline.signal)
    const lookup = Promise.withResolvers()
    const credentialFactory = t.mock.fn(() => lookup.promise)
    const fetchImpl = t.mock.fn()
    const preparation = preparePlaygroundSkills([{ name: 'test-skill', obs_url }], mountDir, {
      credentialFactory, fetchImpl, signal: controller.signal,
    })
    assert.equal(credentialFactory.mock.callCount(), 1)
    const cancelled = new Error('cancelled by caller')
    if (reason === 'cancel') controller.abort(cancelled)
    else deadline.abort()
    const stopped = assert.rejects(preparation, reason === 'cancel'
      ? (error) => error === cancelled
      : { code: 'playground_skill_fetch_timeout' })
    try {
      await new Promise((resolve) => setImmediate(resolve))
      assert.deepEqual(readdirSync(mountDir), [])
      await stopped
    } finally {
      if (reason === 'cancel') lookup.reject(new Error('late credential failure'))
      else lookup.resolve({ ak: 'test-ak', sk: 'test-sk' })
    }
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(fetchImpl.mock.callCount(), 0)
  })
}

test('Playground does not load container credentials for an unsigned non-OBS host', async (t) => {
  const mountDir = join(tempDir(t), 'skills')
  let credentialsRead = false
  let downloadAttempted = false
  await assert.rejects(preparePlaygroundSkills([{
    name: 'test-skill', obs_url: 'https://bucket.obs.cn-north-4.myhuaweicloud.com.example/test-skill.zip',
  }], mountDir, {
    credentialFactory: async () => { credentialsRead = true },
    fetchImpl: async () => { downloadAttempted = true },
  }), { code: 'playground_skill_invalid_source', message: 'Could not prepare a Playground skill' })
  assert.equal(credentialsRead, false)
  assert.equal(downloadAttempted, false)
})

test('Playground distinguishes an upstream rejection from a missing skill object', async (t) => {
  const mountDir = join(tempDir(t), 'skills')
  const skills = [{ name: 'test-skill', obs_url: 'https://obs.example/skill.zip?Signature=private-test-signature' }]
  for (const [status, code] of [[403, 'playground_skill_fetch_denied'], [404, 'playground_skill_not_found']]) {
    await assert.rejects(preparePlaygroundSkills(skills, mountDir, {
      fetchImpl: async () => new Response('private upstream document', { status }),
    }), { code, message: 'Could not prepare a Playground skill' })
  }
})

test('Playground retries transient transport and gateway errors and caches by object version', async t => {
  const root = tempDir(t)
  const logs = []
  t.mock.method(console, 'warn', (...args) => logs.push(args))
  const archive = zipSync({ 'SKILL.md': Buffer.from('---\nname: test-skill\ndescription: Cached\n---\n') })
  const base = 'https://test-bucket.obs.cn-north-4.myhuaweicloud.com/key%20one.zip'
  let calls = 0
  const fetchImpl = async () => {
    calls++
    if (calls === 1) throw new TypeError('secret URL', {
      cause: Object.assign(new Error('private message'), { code: 'ECONNRESET' }),
    })
    if (calls === 2) return new Response('private body', { status: 502 })
    return new Response(archive)
  }
  const load = (dir, url) => preparePlaygroundSkills([{ name: 'test-skill', obs_url: url }],
    join(root, dir), { fetchImpl })
  await load('a', base + '?versionId=1&Signature=secret')
  await load('b', base + '?Signature=rotated&versionId=1')
  assert.equal(calls, 3)
  assert.equal(logs[0][1].cause, 'ECONNRESET')
  assert.equal(logs[1][1].status, 502)
  assert.doesNotMatch(JSON.stringify(logs), /private|secret|bucket|Signature/)
  await load('c', base + '?versionId=2&Signature=secret')
  await load('d', base.replace('test-bucket', 'another-bucket') + '?versionId=1&Signature=secret')
  await load('e', base.replace('one', 'two') + '?versionId=1&Signature=secret')
  assert.equal(calls, 6)
})

test('Playground does not retry permanent errors or cache bad archives', async t => {
  const root = tempDir(t)
  const obs_url = 'https://test-bucket.obs.cn-north-4.myhuaweicloud.com/bad.zip?Signature=secret'
  const load = fetchImpl => preparePlaygroundSkills([{ name: 'test-skill', obs_url }], root, { fetchImpl })
  for (const status of [403, 404, 200, 200]) {
    const fetchImpl = t.mock.fn(async () => new Response('invalid archive', { status }))
    await assert.rejects(load(fetchImpl))
    assert.equal(fetchImpl.mock.callCount(), 1)
  }
  const controller = new AbortController()
  const fetchImpl = t.mock.fn(async () => new Response('', { status: 503 }))
  const pending = preparePlaygroundSkills([{ name: 'test-skill', obs_url }], root,
    { fetchImpl, signal: controller.signal })
  await new Promise(resolve => setImmediate(resolve))
  controller.abort()
  await assert.rejects(pending, { name: 'AbortError' })
  assert.equal(fetchImpl.mock.callCount(), 1)
})

test('Playground refreshes unversioned plugin archives and isolates each extraction', async t => {
  const root = tempDir(t)
  const plugin = { name: 'review', id: '123', obs_url: 'https://example.obs.cn-north-4.myhuaweicloud.com/review.zip?Signature=test' }
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const fetchImpl = t.mock.fn(async () => new Response(zipSync({ 'index.mjs': Buffer.from('export function apply() {}') })))
  const load = dir => preparePlaygroundPlugins([plugin], join(root, dir), { fetchImpl })
  const [first] = await load('a')
  const [second] = await load('b')
  assert.notEqual(first.name, second.name)
  assert.equal(fetchImpl.mock.callCount(), 1)
  now += 30_001
  await load('c')
  assert.equal(fetchImpl.mock.callCount(), 2)
})

test('deployment plugins neither read nor populate the Playground archive cache', async t => {
  const root = tempDir(t)
  const plugin = { obs_url: 'https://demo.obs.cn-north-4.myhuaweicloud.com/tool.zip?Signature=test' }
  const fetchImpl = t.mock.fn(async () => new Response(zipSync({ 'index.js': Buffer.from('module.exports = {}') })))
  const load = deployment => preparePlaygroundPlugins([plugin], root, { fetchImpl, deployment })
  await load(true)
  await load(false)
  await load(true)
  assert.equal(fetchImpl.mock.callCount(), 3)
})

test('Playground rejects plugin traversal, missing entries and external main paths', async t => {
  const root = tempDir(t)
  const plugin = { name: 'review', id: '123', obs_url: 'https://example.obs.cn-north-4.myhuaweicloud.com/broken.zip?Signature=test' }
  for (const entries of [{ '../escape.js': Buffer.from('x') }, { 'README.md': Buffer.from('x') },
    { 'package.json': Buffer.from('{"main":"../escape.js"}'), 'index.js': Buffer.from('x') }]) {
    const fetchImpl = t.mock.fn(async () => new Response(zipSync(entries)))
    await assert.rejects(preparePlaygroundPlugins([plugin], root, { fetchImpl }))
    assert.equal(fetchImpl.mock.callCount(), 1)
  }
  assert.deepEqual(readdirSync(root), [])
})
