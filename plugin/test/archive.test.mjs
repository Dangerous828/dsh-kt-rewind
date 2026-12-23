// test/archive.test.mjs — 归档存储：目录解析、zstd blob 往返、索引、上限清理、清空。

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  appendArchiveEntry,
  archiveFilePath,
  archiveRoot,
  clearArchives,
  enforceArchiveLimits,
  listSessionArchives,
  readArchiveBlob,
  readArchiveIndex,
  removeArchiveFile,
  resolveDataDir,
  sanitizeSegment,
  updateArchiveEntry,
  writeArchiveBlob,
} from '../lib/archive.mjs'

async function tempDir() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'kt-rewind-archive-test-'))
}

describe('resolveDataDir', () => {
  it('优先级：config.dataDir > KT_REWIND_HOME > DSH_HOME/kt-rewind > ~/.dsh/kt-rewind', () => {
    assert.equal(resolveDataDir('/tmp/cfg', { KT_REWIND_HOME: '/tmp/kt', DSH_HOME: '/tmp/dsh' }, '/home/u'), path.resolve('/tmp/cfg'))
    assert.equal(resolveDataDir('', { KT_REWIND_HOME: '/tmp/kt', DSH_HOME: '/tmp/dsh' }, '/home/u'), path.resolve('/tmp/kt'))
    assert.equal(resolveDataDir('', { DSH_HOME: '/tmp/dsh' }, '/home/u'), path.join(path.resolve('/tmp/dsh'), 'kt-rewind'))
    assert.equal(resolveDataDir('', {}, '/home/u'), path.join('/home/u', '.dsh', 'kt-rewind'))
  })

  it('sanitizeSegment 防路径穿越', () => {
    assert.equal(sanitizeSegment('abc-123_x.y'), 'abc-123_x.y')
    assert.equal(sanitizeSegment('../../etc/passwd'), '.._.._etc_passwd')
    assert.equal(sanitizeSegment(''), '_')
    assert.equal(sanitizeSegment('..'), '_')
  })
})

describe('归档 blob 与索引往返', () => {
  it('writeArchiveBlob 写 .json.zst 压缩文件；readArchiveBlob 深拷贝还原', async () => {
    const dataDir = await tempDir()
    const events = [
      { type: 'user/message', seq: 1, time: 100, data: { id: 'u1', role: 'user', content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } } },
      { type: 'assistant/message', seq: 2, time: 101, data: { turn: 1, step: 1, message: { id: 'a1', role: 'assistant', content: [], source: { kind: 'model', provider: 'p', model: 'm' } }, stream: [] } },
    ]
    const info = await writeArchiveBlob(dataDir, { id: 'arch-1', sessionId: 's1', startSeq: 1, endSeq: 2, checkpointShort: 1, createdAt: 123, events })
    assert.match(info.file, /\.json\.zst$/u)
    assert.equal(info.bytes > 0, true)
    const abs = archiveFilePath(dataDir, 's1', 'arch-1')
    assert.equal(await fs.readFile(abs).then(buf => buf.subarray(0, 1).toString('utf8') !== '['), true)
    const blob = await readArchiveBlob(dataDir, { file: info.file })
    assert.deepEqual(blob.events, events)
    assert.equal(blob.id, 'arch-1')
    assert.equal(blob.startSeq, 1)
    assert.equal(blob.endSeq, 2)
  })

  it('索引追加/更新/列表/按会话清空/文件缺失报 ARCHIVE_MISSING', async () => {
    const dataDir = await tempDir()
    const mk = async (id, sessionId, createdAt, _bytes = 10) => {
      const info = await writeArchiveBlob(dataDir, { id, sessionId, startSeq: 1, endSeq: 2, createdAt, events: [] })
      await appendArchiveEntry(dataDir, { id, sessionId, checkpointShort: 1, startSeq: 1, endSeq: 2, affected: 1, markerSeq: 3, createdAt, file: info.file, bytes: info.bytes, undone: false })
    }
    await mk('a1', 's1', 1)
    await mk('a2', 's1', 2)
    await mk('b1', 's2', 3)
    assert.equal((await listSessionArchives(dataDir, 's1')).length, 2)
    const updated = await updateArchiveEntry(dataDir, 'a2', { undone: true })
    assert.equal(updated.undone, true)
    assert.equal((await readArchiveIndex(dataDir)).entries.length, 3)
    const cleared = await clearArchives(dataDir, 's1')
    assert.equal(cleared, 2)
    assert.equal((await readArchiveIndex(dataDir)).entries.length, 1)
    await assert.rejects(() => readArchiveBlob(dataDir, { file: 's1/a1.json.zst' }), (error) => error.code === 'ARCHIVE_MISSING')
    await removeArchiveFile(dataDir, '../outside').catch(() => {})
  })

  it('enforceArchiveLimits 按条数清理最旧并删除文件', async () => {
    const dataDir = await tempDir()
    for (const [id, createdAt] of [['a1', 1], ['a2', 2], ['a3', 3]]) {
      const info = await writeArchiveBlob(dataDir, { id, sessionId: 's1', startSeq: 1, endSeq: 2, createdAt, events: [] })
      await appendArchiveEntry(dataDir, { id, sessionId: 's1', checkpointShort: 1, startSeq: 1, endSeq: 2, affected: 1, markerSeq: 3, createdAt, file: info.file, bytes: info.bytes, undone: false })
    }
    const result = await enforceArchiveLimits(dataDir, { maxArchives: 2, maxArchiveBytes: 10 * 1024 * 1024 })
    assert.deepEqual(result.removedIds, ['a1'])
    assert.equal(result.kept, 2)
    const entries = (await readArchiveIndex(dataDir)).entries
    assert.deepEqual(entries.map(entry => entry.id).sort(), ['a2', 'a3'])
    await assert.rejects(() => fs.access(archiveFilePath(dataDir, 's1', 'a1')))
    assert.equal(await fs.access(archiveFilePath(dataDir, 's1', 'a3')).then(() => true), true)
  })

  it('按字节上限清理最旧但保留最新一条', async () => {
    const dataDir = await tempDir()
    const big = { version: 1, events: [{ type: 'user/message', data: { payload: 'x'.repeat(5000) } }] }
    for (const [id, createdAt] of [['a1', 1], ['a2', 2]]) {
      const info = await writeArchiveBlob(dataDir, { id, sessionId: 's1', startSeq: 1, endSeq: 2, createdAt, events: big.events })
      await appendArchiveEntry(dataDir, { id, sessionId: 's1', checkpointShort: 1, startSeq: 1, endSeq: 2, affected: 1, markerSeq: 3, createdAt, file: info.file, bytes: 5000, undone: false })
    }
    const result = await enforceArchiveLimits(dataDir, { maxArchives: 10, maxArchiveBytes: 1024 })
    assert.deepEqual(result.removedIds, ['a1'])
    assert.equal(result.kept, 1)
    assert.equal(archiveRoot(dataDir).endsWith('archive'), true)
  })
})

describe('归档索引并发锁与损坏处理', () => {
  it('索引 JSON 语法错误映射为 ARCHIVE_INDEX_CORRUPT', async () => {
    const dataDir = await tempDir()
    const { archiveIndexPath } = await import('../lib/archive.mjs')
    await fs.mkdir(path.dirname(archiveIndexPath(dataDir)), { recursive: true })
    await fs.writeFile(archiveIndexPath(dataDir), '{not json', 'utf8')
    await assert.rejects(() => readArchiveIndex(dataDir), (error) => error.code === 'ARCHIVE_INDEX_CORRUPT')
  })

  it('并发 append 不丢条目（跨进程锁串行化）', async () => {
    const dataDir = await tempDir()
    await Promise.all(Array.from({ length: 16 }, (_, index) => appendArchiveEntry(dataDir, {
      id: `c${index}`, sessionId: 's1', checkpointShort: index + 1, startSeq: 1, endSeq: 2, affected: 1,
      markerSeq: 10 + index, createdAt: index + 1, file: `s1/c${index}.json.zst`, bytes: 1, undone: false,
    })))
    const index = await readArchiveIndex(dataDir)
    assert.equal(index.entries.length, 16)
    assert.equal(new Set(index.entries.map(entry => entry.id)).size, 16)
  })

  it('陈旧锁会被清理并继续；未过期的锁超时报 ARCHIVE_LOCK_TIMEOUT', async () => {
    const dataDir = await tempDir()
    const { archiveLockPath, withArchiveLock } = await import('../lib/archive.mjs')
    await fs.mkdir(path.dirname(archiveLockPath(dataDir)), { recursive: true })
    await fs.writeFile(archiveLockPath(dataDir), '999999 0\n', 'utf8')
    const old = new Date(Date.now() - 60_000)
    await fs.utimes(archiveLockPath(dataDir), old, old)
    const value = await withArchiveLock(dataDir, async () => 42, { timeoutMs: 500, staleMs: 1000 })
    assert.equal(value, 42)
    await assert.rejects(() => fs.access(archiveLockPath(dataDir)))
    // 未过期锁：持锁期间另一调用超时
    let release
    const gate = new Promise(resolve => { release = resolve })
    const holder = withArchiveLock(dataDir, async () => { await gate; return 'held' }, { timeoutMs: 500, staleMs: 60_000 })
    await new Promise(resolve => setTimeout(resolve, 20))
    await assert.rejects(() => withArchiveLock(dataDir, async () => 'x', { timeoutMs: 60, staleMs: 60_000 }), (error) => error.code === 'ARCHIVE_LOCK_TIMEOUT')
    release()
    assert.equal(await holder, 'held')
  })
})
