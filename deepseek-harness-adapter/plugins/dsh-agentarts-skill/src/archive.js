import { unzipSync } from 'fflate'
import { Parser } from 'tar'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { gunzip } from 'node:zlib'

export const MAX_ARCHIVE_ENTRIES = 500
export const MAX_ENTRY_BYTES = 32 * 1024 * 1024
export const MAX_TOTAL_BYTES = 128 * 1024 * 1024
// Also bound TAR headers, extended metadata and block padding during decompression.
const MAX_TAR_BYTES = MAX_TOTAL_BYTES + 2 * 1024 * 1024
const decompress = promisify(gunzip)

function entryValidator() {
  let count = 0
  let total = 0
  return (path, size) => {
    if (++count > MAX_ARCHIVE_ENTRIES) throw new Error('Too many archive entries')
    assertSafeEntry(path, size)
    total += size
    if (total > MAX_TOTAL_BYTES) throw new Error('Archive expands beyond size limit')
  }
}

/**
 * Read every file entry of a zip buffer (directories excluded).
 *
 * @param {Buffer|Uint8Array} buffer - raw zip bytes
 * @returns {Array<{path: string, data: Buffer}>} inflated file entries
 */
export function readZipEntries(buffer) {
  const validate = entryValidator()
  const entries = unzipSync(buffer, { filter(entry) {
    validate(entry.name, entry.originalSize)
    return !entry.name.endsWith('/')
  } })
  return Object.entries(entries)
    .map(([path, data]) => ({ path, data: Buffer.from(data) }))
}

const isGzip = bytes => bytes[0] === 0x1f && bytes[1] === 0x8b
const zipHeader = Buffer.from([0x50, 0x4b, 0x03, 0x04])

/** Determine the format from the downloaded bytes, independent of the OBS object key. */
export async function readPlaygroundEntries(bytes) {
  if (zipHeader.equals(bytes.subarray(0, zipHeader.length))) return readZipEntries(bytes)
  const tar = isGzip(bytes) ? await decompress(bytes, { maxOutputLength: MAX_TAR_BYTES }) : bytes
  return readTarEntries(tar)
}

function readTarEntries(tar) {
  // Only pass plain TAR to the parser. Its automatic decompression would bypass the above bound.
  if (isGzip(tar) || tar.length % 512 !== 0) throw new Error('Invalid TAR archive')
  const parser = new Parser({ strict: true, zstd: false })
  const validate = entryValidator()
  const entries = []
  const paths = new Set()
  let eof = false
  let metadataCount = 0
  parser.on('meta', () => {
    if (++metadataCount > MAX_ARCHIVE_ENTRIES) throw new Error('Too many TAR metadata entries')
  })
  parser.on('eof', () => { eof = true })
  parser.on('ignoredEntry', () => { throw new Error('Unsupported TAR entry') })
  parser.on('entry', entry => {
    // Check the original name before node-tar normalizes Windows path separators.
    validate(entry.header.path, entry.size)
    if (entry.type === 'Directory') return entry.resume()
    if (entry.type !== 'File' && entry.type !== 'OldFile') throw new Error('Unsupported TAR entry')
    const path = entry.path.replace(/^(?:\.\/)+/, '')
    if (path.split('/').some(part => !part || part === '.') || paths.has(path)) {
      throw new Error('Invalid or duplicate TAR path')
    }
    paths.add(path)
    const chunks = []
    entry.on('data', chunk => chunks.push(chunk))
    entry.on('end', () => {
      const data = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks)
      if (data.length !== entry.size) throw new Error('Invalid TAR entry size')
      entries.push({ path, data })
    })
  })
  // Feeding one uncompressed buffer drains all entries synchronously without extracting to disk.
  parser.end(tar)
  if (!eof) throw new Error('Incomplete TAR archive')
  return entries
}

/**
 * Guard against traversal and resource exhaustion before an entry is written.
 *
 * @param {string} relativePath - entry path relative to the extraction root
 * @param {number} size - inflated byte length
 */
export function assertSafeEntry(relativePath, size) {
  if (relativePath.includes('..') || relativePath.startsWith('/') || relativePath.includes(':')) {
    throw new Error(`unsafe archive entry path: ${relativePath}`)
  }
  if (relativePath.includes('\\')) throw new Error(`backslash in archive entry path: ${relativePath}`)
  if (!Number.isSafeInteger(size) || size < 0 || size > MAX_ENTRY_BYTES) throw new Error('Invalid archive entry size')
}

/** The deployed skill provider still downloads ZIP objects from a fixed key. */
export function extractZip(bytes, ref, mountDir) {
  return extractSkillEntries(readZipEntries(bytes), ref, mountDir)
}

/**
 * Extract one skill into a mount directory.
 *
 * Layout A ("<name>/SKILL.md") extracts into the mount root; layout B
 * ("SKILL.md" at archive root) extracts into mount/<skillName>. Callers use a
 * staging mount and publish the returned directory after validation.
 *
 * @param {Array<{path: string, data: Buffer}>} entries - validated files
 * @param {{name: string}} ref - skill reference
 * @param {string} mountDir - extraction root
 * @returns {string} directory that now contains SKILL.md
 */
export function extractSkillEntries(entries, ref, mountDir) {
  const skillMd = entries.map((entry) => entry.path).find((path) => path === 'SKILL.md' || path.endsWith('/SKILL.md'))
  if (skillMd === undefined) throw new Error('Archive contains no SKILL.md')
  const prefix = skillMd.slice(0, skillMd.length - 'SKILL.md'.length)
  const targetRoot = prefix === '' ? ref.name : prefix.replace(/\/$/, '')
  assertSafeEntry(targetRoot, 0)
  let total = 0
  for (const entry of entries) {
    if (prefix !== '' && !entry.path.startsWith(prefix)) continue
    const rel = prefix === '' ? entry.path : entry.path.slice(prefix.length)
    if (rel === '') continue
    assertSafeEntry(rel, entry.data.byteLength)
    total += entry.data.byteLength
    if (total > MAX_TOTAL_BYTES) throw new Error('Archive expands beyond size limit')
    const dest = join(mountDir, targetRoot, rel)
    mkdirSync(dirname(dest), { recursive: true })
    writeFileSync(dest, entry.data)
  }
  return join(mountDir, targetRoot)
}

/** A self-contained DSH plugin at the archive root or inside one wrapper directory. */
export function extractPluginEntries(entries, root) {
  const first = entries[0]?.path.split('/')[0]
  const prefix = first && entries.every(e => e.path.startsWith(first + '/')) ? first + '/' : ''
  const files = new Map(entries.map(e => [e.path.slice(prefix.length), e.data]))
  const manifest = files.get('package.json')
  const main = manifest && JSON.parse(manifest.toString('utf8')).main
  const entry = main == null ? ['index.mjs', 'index.js', 'index.cjs'].find(name => files.has(name))
    : main.replace(/^\.\//, '')
  if (!entry || !/\.[cm]?js$/.test(entry) || !files.has(entry)) throw new Error('Missing plugin entry')
  for (const [path, data] of files) {
    assertSafeEntry(path, data.length)
    if (path.split('/').some(part => !part || part === '.')) throw new Error('Invalid plugin path')
    const dest = join(root, path)
    mkdirSync(dirname(dest), { recursive: true })
    writeFileSync(dest, data, { flag: 'wx' })
  }
  return join(root, entry)
}
