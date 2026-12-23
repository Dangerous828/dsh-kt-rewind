// test/tidy-store.test.mjs — 整理状态/审计/回收站落盘与路径安全。

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  appendTidyAudit,
  directoryStats,
  listTrashEntries,
  loadTidyState,
  moveSessionToTrash,
  purgeTrashEntry,
  readTidyAudit,
  readTrashManifest,
  restoreTrashEntry,
  saveTidyState,
  sessionsRootFromArtifactPath,
  tidyStatePath,
  trashRoot,
} from '../lib/tidy-store.mjs'
import { tidyPolicyDefaults } from '../lib/tidy.mjs'

async function tempDir(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kt-rewind-store-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  return dir
}

async function makeSession(sessionsRoot, project, dirName, content = 'hello') {
  const dir = path.join(sessionsRoot, project, dirName)
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(path.join(dir, 'session.v4.jsonl.zstd'), content)
  await fs.writeFile(path.join(dir, 'session.lock'), '')
  return dir
}

describe('state / audit', () => {
  it('loadTidyState 缺文件返回默认；保存后可读回；损坏抛 TIDY_STATE_CORRUPT', async (t) => {
    const dataDir = await tempDir(t)
    const defaults = tidyPolicyDefaults({})
    const initial = await loadTidyState(dataDir, defaults)
    assert.deepEqual(initial.global, defaults)
    assert.deepEqual(initial.protectedSessionIds, [])
    const next = { ...initial, protectedSessionIds: ['session-x'], updatedAt: 123 }
    await saveTidyState(dataDir, next)
    const loaded = await loadTidyState(dataDir, defaults)
    assert.deepEqual(loaded.protectedSessionIds, ['session-x'])
    assert.equal(loaded.updatedAt, 123)
    await fs.writeFile(tidyStatePath(dataDir), '{broken json', 'utf8')
    await assert.rejects(() => loadTidyState(dataDir, defaults), (error) => error.code === 'TIDY_STATE_CORRUPT')
    await fs.writeFile(tidyStatePath(dataDir), JSON.stringify({ version: 9 }), 'utf8')
    await assert.rejects(() => loadTidyState(dataDir, defaults), (error) => error.code === 'TIDY_STATE_CORRUPT')
  })

  it('audit 追加/读取（最新在前、坏行跳过、limit）', async (t) => {
    const dataDir = await tempDir(t)
    assert.deepEqual(await readTidyAudit(dataDir), [])
    await appendTidyAudit(dataDir, { action: 'archive', actor: 'ui', count: 1 })
    await appendTidyAudit(dataDir, { action: 'trash', actor: 'auto', count: 2, bytes: 30 })
    await fs.appendFile(path.join(dataDir, 'tidy', 'audit.jsonl'), 'not-json\n', 'utf8')
    await appendTidyAudit(dataDir, { action: 'restore', actor: 'command' })
    const rows = await readTidyAudit(dataDir, 10)
    assert.deepEqual(rows.map(row => row.action), ['restore', 'trash', 'archive'])
    assert.equal(typeof rows[0].at, 'number')
    assert.deepEqual((await readTidyAudit(dataDir, 2)).map(row => row.action), ['restore', 'trash'])
  })
})

describe('回收站与目录统计', () => {
  it('directoryStats 汇总字节/文件数/最新 mtime，不跟随符号链接', async (t) => {
    const dir = await tempDir(t)
    const sub = path.join(dir, 'sub')
    await fs.mkdir(sub)
    await fs.writeFile(path.join(dir, 'a.bin'), Buffer.alloc(10))
    await fs.writeFile(path.join(sub, 'b.bin'), Buffer.alloc(20))
    const outside = await tempDir(t)
    await fs.writeFile(path.join(outside, 'secret.bin'), Buffer.alloc(1000))
    await fs.symlink(outside, path.join(dir, 'link'))
    const stats = await directoryStats(dir)
    assert.equal(stats.bytes, 30)
    assert.equal(stats.fileCount, 2)
    assert.equal(stats.lastActivity > 0, true)
  })

  it('sessionsRootFromArtifactPath 三级上推', () => {
    assert.equal(sessionsRootFromArtifactPath('/a/sessions/proj-x/session-y/session.v4.jsonl.zstd'), '/a/sessions')
  })

  it('移入回收站 → 列表 → 恢复回原路径；清单元数据正确', async (t) => {
    const dataDir = await tempDir(t)
    const sessionsRoot = await tempDir(t)
    const sessionDir = await makeSession(sessionsRoot, 'proj-a', 'session-abc', '1234567890')
    const manifest = await moveSessionToTrash(dataDir, {
      sessionDir,
      sessionsRoot,
      sessionId: 'session-abc',
      workspaceId: 'ws-1',
      title: '标题',
      cwd: '/work/proj-a',
      now: 1_700_000_000_000,
    })
    assert.equal(manifest.sessionId, 'session-abc')
    assert.equal(manifest.originalPath, path.resolve(sessionDir))
    assert.equal(manifest.projectDir, 'proj-a')
    assert.equal(manifest.sessionDirName, 'session-abc')
    assert.equal(manifest.workspaceId, 'ws-1')
    assert.equal(manifest.title, '标题')
    assert.equal(manifest.bytes, 10)
    assert.equal(manifest.fileCount, 2)
    assert.equal(manifest.trashedAt, 1_700_000_000_000)
    await assert.rejects(() => fs.stat(sessionDir), { code: 'ENOENT' })
    const moved = path.join(trashRoot(dataDir), manifest.id, 'session')
    assert.equal((await fs.readFile(path.join(moved, 'session.v4.jsonl.zstd'), 'utf8')), '1234567890')
    const listed = await listTrashEntries(dataDir)
    assert.equal(listed.length, 1)
    assert.equal(listed[0].id, manifest.id)
    const reread = await readTrashManifest(dataDir, manifest.id)
    assert.deepEqual(reread, manifest)

    const restored = await restoreTrashEntry(dataDir, manifest.id, { sessionsRoot })
    assert.equal(restored.sessionId, 'session-abc')
    assert.equal(await fs.readFile(path.join(sessionDir, 'session.v4.jsonl.zstd'), 'utf8'), '1234567890')
    assert.deepEqual(await listTrashEntries(dataDir), [])
    await assert.rejects(() => fs.stat(path.join(trashRoot(dataDir), manifest.id)), { code: 'ENOENT' })
  })

  it('拒绝越界目录、符号链接会话与恢复冲突', async (t) => {
    const dataDir = await tempDir(t)
    const sessionsRoot = await tempDir(t)
    const outside = await tempDir(t)
    await makeSession(outside, 'proj-x', 'session-out')
    await assert.rejects(
      () => moveSessionToTrash(dataDir, { sessionDir: path.join(outside, 'proj-x', 'session-out'), sessionsRoot, sessionId: 'session-out' }),
      (error) => error.code === 'TRASH_PATH_INVALID',
    )
    const realDir = await makeSession(sessionsRoot, 'proj-a', 'session-real')
    const linkPath = path.join(sessionsRoot, 'proj-a', 'session-link')
    await fs.symlink(realDir, linkPath)
    await assert.rejects(
      () => moveSessionToTrash(dataDir, { sessionDir: linkPath, sessionsRoot, sessionId: 'session-link' }),
      (error) => error.code === 'TRASH_PATH_INVALID',
    )

    const manifest = await moveSessionToTrash(dataDir, { sessionDir: realDir, sessionsRoot, sessionId: 'session-real' })
    // 原位置被新目录占用 → 恢复拒绝
    await fs.mkdir(realDir, { recursive: true })
    await assert.rejects(() => restoreTrashEntry(dataDir, manifest.id, { sessionsRoot }), (error) => error.code === 'TRASH_TARGET_EXISTS')
    await fs.rm(realDir, { recursive: true, force: true })
    await restoreTrashEntry(dataDir, manifest.id, { sessionsRoot })
  })

  it('purge 删除回收站条目；未知/非法 id 拒绝；损坏清单不出现在列表', async (t) => {
    const dataDir = await tempDir(t)
    const sessionsRoot = await tempDir(t)
    const sessionDir = await makeSession(sessionsRoot, 'proj-a', 'session-p')
    const manifest = await moveSessionToTrash(dataDir, { sessionDir, sessionsRoot, sessionId: 'session-p' })
    const purged = await purgeTrashEntry(dataDir, manifest.id)
    assert.equal(purged.id, manifest.id)
    await assert.rejects(() => fs.stat(path.join(trashRoot(dataDir), manifest.id)), { code: 'ENOENT' })
    await assert.rejects(() => purgeTrashEntry(dataDir, manifest.id), (error) => error.code === 'TRASH_NOT_FOUND')
    await assert.rejects(() => purgeTrashEntry(dataDir, '../x'), (error) => error.code === 'TIDY_BAD_ID')
    const corrupt = path.join(trashRoot(dataDir), 'corrupt-entry')
    await fs.mkdir(corrupt, { recursive: true })
    await fs.writeFile(path.join(corrupt, 'manifest.json'), '{"version":1,"id":"wrong","sessionId":"s"}', 'utf8')
    assert.deepEqual(await listTrashEntries(dataDir), [])
  })
})

describe('回收站原子性（审计 #6 / #29）', () => {
  it('manifest 写入失败时原会话不动、不留下幽灵条目', async (t) => {
    const dataDir = await tempDir(t)
    const sessionsRoot = await tempDir(t)
    const sessionDir = await makeSession(sessionsRoot, 'proj-a', 'session-w')
    await assert.rejects(
      () => moveSessionToTrash(dataDir, {
        sessionDir,
        sessionsRoot,
        sessionId: 'session-w',
        writeManifest: async () => { throw new Error('injected write failure') },
      }),
      /injected write failure/u,
    )
    assert.equal(await fs.readFile(path.join(sessionDir, 'session.v4.jsonl.zstd'), 'utf8'), 'hello')
    assert.deepEqual(await listTrashEntries(dataDir), [])
  })

  it('搬目录后 manifest 改名失败会回滚 session 并清理 entryDir', async (t) => {
    const dataDir = await tempDir(t)
    const sessionsRoot = await tempDir(t)
    const sessionDir = await makeSession(sessionsRoot, 'proj-a', 'session-r')
    await assert.rejects(
      () => moveSessionToTrash(dataDir, {
        sessionDir,
        sessionsRoot,
        sessionId: 'session-r',
        writeManifest: async (target) => {
          // 让临时文件不存在，且 manifest.json 位置被目录占用，迫使 rename 失败
          await fs.mkdir(path.join(path.dirname(target), 'manifest.json'), { recursive: true })
        },
      }),
    )
    assert.equal(await fs.readFile(path.join(sessionDir, 'session.v4.jsonl.zstd'), 'utf8'), 'hello')
    assert.deepEqual(await listTrashEntries(dataDir), [])
    const leftovers = await fs.readdir(trashRoot(dataDir))
    assert.deepEqual(leftovers, [])
  })

  it('恢复时跨设备 cp 中途失败：清理不完整 sessionDir，回收站条目保持完整', async (t) => {
    const dataDir = await tempDir(t)
    const sessionsRoot = await tempDir(t)
    const sessionDir = await makeSession(sessionsRoot, 'proj-a', 'session-cp')
    const manifest = await moveSessionToTrash(dataDir, { sessionDir, sessionsRoot, sessionId: 'session-cp' })
    await assert.rejects(
      () => restoreTrashEntry(dataDir, manifest.id, {
        sessionsRoot,
        moveDirectory: async (from, to) => {
          await fs.mkdir(to, { recursive: true })
          await fs.writeFile(path.join(to, 'partial.tmp'), 'half')
          throw new Error('ENOSPC')
        },
      }),
      /ENOSPC/u,
    )
    await assert.rejects(() => fs.stat(sessionDir), { code: 'ENOENT' })
    const listed = await listTrashEntries(dataDir)
    assert.equal(listed.length, 1)
    assert.equal(listed[0].damaged, undefined)
    assert.equal(await fs.readFile(path.join(trashRoot(dataDir), manifest.id, 'session', 'session.v4.jsonl.zstd'), 'utf8'), 'hello')
    // 之后仍可正常恢复
    await restoreTrashEntry(dataDir, manifest.id, { sessionsRoot })
    assert.equal(await fs.readFile(path.join(sessionDir, 'session.v4.jsonl.zstd'), 'utf8'), 'hello')
  })

  it('恢复成功但 entryDir 删除失败：返回 cleanupError/damaged，列表标注损坏', async (t) => {
    const dataDir = await tempDir(t)
    const sessionsRoot = await tempDir(t)
    const sessionDir = await makeSession(sessionsRoot, 'proj-a', 'session-rm')
    const manifest = await moveSessionToTrash(dataDir, { sessionDir, sessionsRoot, sessionId: 'session-rm' })
    const entryDir = path.join(trashRoot(dataDir), manifest.id)
    const restored = await restoreTrashEntry(dataDir, manifest.id, {
      sessionsRoot,
      removeEntryDir: async () => { throw new Error('EBUSY injected') },
    })
    assert.equal(restored.sessionId, 'session-rm')
    assert.equal(restored.damaged, true)
    assert.match(restored.cleanupError, /EBUSY injected/u)
    assert.equal(await fs.readFile(path.join(sessionDir, 'session.v4.jsonl.zstd'), 'utf8'), 'hello')
    const listed = await listTrashEntries(dataDir)
    assert.equal(listed.length, 1)
    assert.equal(listed[0].damaged, true)
    await fs.rm(entryDir, { recursive: true, force: true })
  })
})
