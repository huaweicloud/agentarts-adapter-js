import { mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fixFrontmatter } from './frontmatter.js'
import { setTimeout as delay } from 'node:timers/promises'
import { playgroundObjectKey, playgroundObsDownloadUrl, PlaygroundSkillError } from './obs.js'
import { pathToFileURL } from 'node:url'
import { extractPluginEntries, extractSkillEntries, readPlaygroundEntries } from './archive.js'
export { PlaygroundSkillError } from './obs.js'

const MAX_ARCHIVE_BYTES = 32 * 1024 * 1024

const cache = new Map()
let cachedBytes = 0
const transient = new Set(['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EAI_AGAIN', 'EPIPE',
  'ENETUNREACH', 'EHOSTUNREACH', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET'])
const known = new Set([...transient, 'ENOTFOUND', 'CERT_HAS_EXPIRED', 'ERR_TLS_CERT_ALTNAME_INVALID',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'SELF_SIGNED_CERT_IN_CHAIN', 'DEPTH_ZERO_SELF_SIGNED_CERT'])

function causeCode(error) {
  // Never log exception messages, stacks, response bodies or request URLs.
  for (let i = 0; error && i < 5; i++, error = error.cause) {
    if (known.has(error.code)) return error.code
    if (error instanceof AggregateError) {
      const code = error.errors.find(item => known.has(item?.code))?.code
      if (code) return code
    }
  }
  return 'unknown'
}

function drop(key) {
  const item = cache.get(key)
  if (item) cachedBytes -= item.bytes.length
  cache.delete(key)
}

async function archiveFor(url, options = {}) {
  const { signal, deployment } = options
  signal?.throwIfAborted()
  // Deployment code must never come from (or populate) the per-turn Playground cache.
  const object = deployment ? undefined : playgroundObjectKey(url)
  const item = object && cache.get(object.key)
  if (item) {
    drop(object.key)
    if (item.expires > Date.now()) {
      cache.set(object.key, item)
      cachedBytes += item.bytes.length
      return { bytes: item.bytes, commit() {} }
    }
  }
  const bytes = await download(url, options)
  signal?.throwIfAborted()
  return { bytes, commit() {
    if (!object) return
    drop(object.key)
    cache.set(object.key, { bytes, expires: Date.now() + object.ttl })
    cachedBytes += bytes.length
    while (cache.size > 64 || cachedBytes > 64 * 1024 * 1024) drop(cache.keys().next().value)
  } }
}

async function download(url, { fetchImpl: fetchArchive = fetch, signal, credentialFactory, deployment }) {
  for (let attempt = 1; ; attempt++) {
    const deadline = AbortSignal.timeout(20_000)
    const downloadSignal = signal ? AbortSignal.any([signal, deadline]) : deadline
    let stage = 'sign'
    let status
    try {
      const downloadUrl = await playgroundObsDownloadUrl(url, { credentialFactory, signal: downloadSignal, deployment })
      stage = 'fetch'
      const response = await fetchArchive(downloadUrl, { redirect: 'error', signal: downloadSignal })
      status = response.status
      if (status !== 200 || !response.body) {
        await response.body?.cancel().catch(() => {})
        const code = status === 401 || status === 403 ? 'playground_skill_fetch_denied'
          : status === 404 ? 'playground_skill_not_found' : 'playground_skill_fetch_failed'
        throw new PlaygroundSkillError(code)
      }
      stage = 'body'
      const chunks = []
      let total = 0
      for await (const chunk of response.body) {
        total += chunk.byteLength
        if (total > MAX_ARCHIVE_BYTES) throw new PlaygroundSkillError('playground_skill_archive_too_large')
        chunks.push(chunk)
      }
      return Buffer.concat(chunks, total)
    } catch (error) {
      signal?.throwIfAborted()
      const cause = causeCode(error)
      const failure = deadline.aborted ? new PlaygroundSkillError('playground_skill_fetch_timeout')
        : error instanceof PlaygroundSkillError ? error : new PlaygroundSkillError('playground_skill_fetch_failed')
      const retry = stage !== 'sign' && attempt < 3 && (deadline.aborted || transient.has(cause) ||
        [408, 429, 500, 502, 503, 504].includes(status))
      console.warn('Playground OBS download failed', { stage, attempt, status, cause, code: failure.code, retry })
      if (!retry) throw failure
      try {
        await delay(200 * 2 ** (attempt - 1) + Math.random() * 100, undefined, { signal })
      } catch (err) {
        signal?.throwIfAborted()
        throw err
      }
    }
  }
}

/** Read the name and description from SKILL.md before the filesystem catalog starts. */
export async function preparePlaygroundSkills(skills, mountDir, { fetchImpl = fetch, signal, credentialFactory } = {}) {
  if (!skills.length) return
  mkdirSync(mountDir, { recursive: true })
  for (const skill of skills) {
    const staging = mkdtempSync(join(mountDir, '.playground-'))
    let failureCode = 'playground_skill_prepare_failed'
    try {
      const archive = await archiveFor(skill.obs_url, { fetchImpl, signal, credentialFactory })
      failureCode = 'playground_skill_invalid_archive'
      const entries = await readPlaygroundEntries(archive.bytes)
      signal?.throwIfAborted()
      const extracted = extractSkillEntries(entries, skill, staging)
      failureCode = 'playground_skill_invalid_manifest'
      const { error } = fixFrontmatter(join(extracted, 'SKILL.md'), skill.name)
      if (error) throw new PlaygroundSkillError(failureCode)
      failureCode = 'playground_skill_prepare_failed'
      renameSync(extracted, join(mountDir, skill.name))
      archive.commit()
    } catch (error) {
      signal?.throwIfAborted()
      if (error instanceof PlaygroundSkillError) throw error
      throw new PlaygroundSkillError(failureCode)
    } finally {
      rmSync(staging, { recursive: true, force: true })
    }
  }
}

/** Only the ACP child imports the extracted plugin code. */
export async function preparePlaygroundPlugins(plugins, mountDir, options = {}) {
  const rows = []
  // Package names and provenance IDs are user input, never paths or Cordis IDs.
  mkdirSync(mountDir, { recursive: true })
  for (const plugin of plugins) {
    const archive = await archiveFor(plugin.obs_url, options)
    const dir = mkdtempSync(join(mountDir, 'plugin-'))
    let entry
    try {
      const entries = await readPlaygroundEntries(archive.bytes)
      options.signal?.throwIfAborted()
      entry = extractPluginEntries(entries, dir)
    } catch (error) {
      rmSync(dir, { recursive: true, force: true })
      options.signal?.throwIfAborted()
      if (options.deployment) throw new PlaygroundSkillError('deployment_plugin_invalid_archive')
      throw error
    }
    archive.commit()
    const prefix = options.deployment ? 'deployment-plugin-' : 'playground-plugin-'
    rows.push({ id: prefix + rows.length, name: pathToFileURL(entry).href })
  }
  return rows
}
