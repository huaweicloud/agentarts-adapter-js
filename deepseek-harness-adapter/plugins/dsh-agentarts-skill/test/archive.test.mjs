import assert from 'node:assert/strict'
import { test } from 'node:test'
import { gzipSync } from 'node:zlib'
import { zipSync } from 'fflate'
import { Header } from 'tar'

import { assertSafeEntry, MAX_ARCHIVE_ENTRIES, MAX_ENTRY_BYTES, readPlaygroundEntries, readZipEntries } from '../src/archive.js'

function tarEntry(path, text = '', fields = {}) {
  const data = Buffer.from(text)
  const header = new Header({ path, type: 'File', size: data.length, ...fields })
  const bytes = Buffer.alloc(512 + Math.ceil(data.length / 512) * 512)
  header.encode(bytes)
  data.copy(bytes, 512)
  return bytes
}

function tar(...entries) {
  return Buffer.concat([...entries, Buffer.alloc(1024)])
}

test('readZipEntries inflates store and deflate entries', () => {
  const zip = zipSync({
    'json-processor/SKILL.md': Buffer.from('---\nname: json-processor\n---\n'),
    'json-processor/scripts/a.txt': Buffer.from('hello'),
  })
  const entries = readZipEntries(zip)
  const paths = entries.map((entry) => entry.path).sort()
  assert.deepEqual(paths, ['json-processor/SKILL.md', 'json-processor/scripts/a.txt'])
  const skill = entries.find((entry) => entry.path.endsWith('SKILL.md'))
  assert.match(skill.data.toString('utf8'), /json-processor/)
})

test('assertSafeEntry rejects traversal, absolute and backslash paths', () => {
  assert.throws(() => assertSafeEntry('../evil', 1), /unsafe/)
  assert.throws(() => assertSafeEntry('/abs', 1), /unsafe/)
  assert.throws(() => assertSafeEntry('C:/evil', 1), /unsafe/)
  assert.throws(() => assertSafeEntry('a\\b', 1), /backslash/)
  assert.doesNotThrow(() => assertSafeEntry('a/b.txt', 1))
})

test('TAR readers strip leading ./ and keep files, including empty files, in order', async () => {
  const archive = tar(tarEntry('PKG-INFO'), tarEntry('./', '', { type: 'Directory' }), tarEntry('./SKILL.md', 'test'),
    tarEntry('./dir/empty'))
  for (const bytes of [archive, gzipSync(archive)]) {
    assert.deepEqual(await readPlaygroundEntries(bytes), [
      { path: 'PKG-INFO', data: Buffer.alloc(0) }, { path: 'SKILL.md', data: Buffer.from('test') },
      { path: 'dir/empty', data: Buffer.alloc(0) },
    ])
  }
})

test('TAR rejects unsafe paths, duplicate files, links and special files', async () => {
  for (const path of ['../escape', '/absolute', 'a\\b', 'C:/evil', './/absolute', 'a/./b']) {
    await assert.rejects(readPlaygroundEntries(tar(tarEntry(path))))
  }
  await assert.rejects(readPlaygroundEntries(tar(tarEntry('./file'), tarEntry('file'))), /duplicate/)
  for (const type of ['Link', 'SymbolicLink', 'FIFO', 'CharacterDevice']) {
    const linkpath = type.endsWith('Link') ? 'target' : undefined
    await assert.rejects(readPlaygroundEntries(tar(tarEntry('file', '', { type, linkpath }))), /Unsupported/)
  }
})

test('TAR applies the ZIP entry count and file size limits before writing', async () => {
  const many = Array.from({ length: MAX_ARCHIVE_ENTRIES + 1 }, (_, i) => tarEntry(String(i)))
  await assert.rejects(readPlaygroundEntries(gzipSync(tar(...many))), /Too many/)
  const large = tarEntry('large', '', { size: MAX_ENTRY_BYTES + 1 })
  await assert.rejects(readPlaygroundEntries(tar(large)), /entry size/)
})

test('rejects damaged TAR headers, truncated archives and non-TAR gzip content', async () => {
  const archive = tar(tarEntry('index.js', 'module.exports = {}'))
  const corrupt = Buffer.from(archive)
  corrupt[0] ^= 1
  for (const bytes of [corrupt, archive.subarray(0, -512), gzipSync(archive).subarray(0, -1),
    gzipSync(Buffer.from('not an archive')), gzipSync(gzipSync(archive))]) {
    await assert.rejects(readPlaygroundEntries(bytes))
  }
})
