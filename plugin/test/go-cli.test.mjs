// test/go-cli.test.mjs — 可选 Go CLI 路径解析与调用包装。

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { resolveGoCliPath, runTidyPurgeTrashGo, runTidyScanGo } from '../lib/go-cli.mjs'

async function tempDir(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kt-rewind-go-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  return dir
}

describe('resolveGoCliPath', () => {
  it('优先级 config > env > dataDir/bin；存在且可执行才返回', async (t) => {
    const dir = await tempDir(t)
    const binA = path.join(dir, 'a')
    const binB = path.join(dir, 'b')
    const binC = path.join(dir, 'data', 'bin', 'kt-rewind-vacuum')
    for (const bin of [binA, binB, binC]) { await fs.mkdir(path.dirname(bin), { recursive: true }); await fs.writeFile(bin, '#!/bin/sh\n'); await fs.chmod(bin, 0o755) }
    const env = { KT_REWIND_VACUUM_BIN: binB }
    assert.deepEqual(await resolveGoCliPath({ configured: binA, env, dataDir: path.join(dir, 'data') }), { path: path.resolve(binA), source: 'config' })
    assert.deepEqual(await resolveGoCliPath({ configured: '', env, dataDir: path.join(dir, 'data') }), { path: path.resolve(binB), source: 'env' })
    assert.deepEqual(await resolveGoCliPath({ configured: '', env: {}, dataDir: path.join(dir, 'data') }), { path: path.resolve(binC), source: 'dataDir' })
    assert.equal(await resolveGoCliPath({ configured: path.join(dir, 'missing'), env: {}, dataDir: path.join(dir, 'none') }), undefined)
    await fs.chmod(binA, 0o644)
    assert.equal((await resolveGoCliPath({ configured: binA, env: {}, dataDir: path.join(dir, 'none') })), undefined)
  })
})

describe('runTidyScanGo', () => {
  it('调用 tidy-scan --json 并汇总结果', async () => {
    const seen = []
    const fake = async (file, args) => {
      seen.push([file, args])
      return { stdout: JSON.stringify({ root: '/sessions', count: 2, totalBytes: 30, sessions: [
        { dir: '/sessions/p/a', bytes: 10, fileCount: 2, lastActivityMs: 111 },
        { dir: '/sessions/p/b', bytes: 20, fileCount: 1, lastActivityMs: 222 },
        { dir: 42 },
      ] }) }
    }
    const out = await runTidyScanGo('/bin/kt', '/sessions', { execFileImpl: fake })
    assert.equal(out.ok, true)
    assert.deepEqual(seen[0], ['/bin/kt', ['tidy-scan', '/sessions', '--json']])
    assert.equal(out.result.count, 2)
    assert.equal(out.result.totalBytes, 30)
    assert.deepEqual(out.result.sessions[1], { dir: '/sessions/p/b', bytes: 20, fileCount: 1, lastActivityMs: 222 })
  })

  it('非法 JSON / 形状 / 执行失败返回 ok:false 与错误信息', async () => {
    const badJson = await runTidyScanGo('/bin/kt', '/root', { execFileImpl: async () => ({ stdout: 'not json' }) })
    assert.equal(badJson.ok, false)
    assert.match(badJson.error, /go tidy-scan 失败/u)
    const badShape = await runTidyScanGo('/bin/kt', '/root', { execFileImpl: async () => ({ stdout: '{"root":"x"}' }) })
    assert.equal(badShape.ok, false)
    assert.match(badShape.error, /输出格式非法/u)
    const failed = await runTidyScanGo('/bin/kt', '/root', { execFileImpl: async () => { throw new Error('boom') } })
    assert.equal(failed.ok, false)
    assert.match(failed.error, /boom/u)
  })
})

describe('runTidyPurgeTrashGo', () => {
  it('按 olderThanDays 或 trashIds 构造参数并解析结果', async () => {
    const seen = []
    const fake = async (file, args) => {
      seen.push(args)
      return { stdout: JSON.stringify({ dryRun: false, purged: [{ trashId: 't1', sessionId: 's1', bytes: 5 }], bytesFreed: 5 }) }
    }
    const byAge = await runTidyPurgeTrashGo('/bin/kt', '/trash', { olderThanDays: 7 }, { execFileImpl: fake })
    assert.equal(byAge.ok, true)
    assert.deepEqual(seen[0], ['tidy-purge-trash', '--trash-dir', '/trash', '--older-than-days', '7', '--json'])
    assert.equal(byAge.result.purged.length, 1)
    const byIds = await runTidyPurgeTrashGo('/bin/kt', '/trash', { trashIds: ['a', 'b'], dryRun: true }, { execFileImpl: fake })
    assert.equal(byIds.ok, true)
    assert.deepEqual(seen[1], ['tidy-purge-trash', '--trash-dir', '/trash', '--trash-id', 'a,b', '--dry-run', '--json'])
    const missing = await runTidyPurgeTrashGo('/bin/kt', '/trash', {}, { execFileImpl: fake })
    assert.equal(missing.ok, false)
    assert.equal(seen.length, 2)
    const failed = await runTidyPurgeTrashGo('/bin/kt', '/trash', { olderThanDays: 1 }, { execFileImpl: async () => { throw new Error('exit 1') } })
    assert.equal(failed.ok, false)
    assert.match(failed.error, /go tidy-purge-trash 失败/u)
  })
})

describe('runTidyPurgeTrashGo 参数校验与错误详情（审计 #36）', () => {
  it('olderThanDays 只接受 >=0 整数', async () => {
    const seen = []
    const fake = async (file, args) => { seen.push(args); return { stdout: JSON.stringify({ purged: [] }) } }
    for (const bad of [-1, 1.5, '7', Number.NaN]) {
      const out = await runTidyPurgeTrashGo('/bin/kt', '/trash', { olderThanDays: bad }, { execFileImpl: fake })
      assert.equal(out.ok, false)
      assert.match(out.error, /olderThanDays/u)
    }
    assert.equal(seen.length, 0)
    const zero = await runTidyPurgeTrashGo('/bin/kt', '/trash', { olderThanDays: 0 }, { execFileImpl: fake })
    assert.equal(zero.ok, true)
    assert.deepEqual(seen[0], ['tidy-purge-trash', '--trash-dir', '/trash', '--older-than-days', '0', '--json'])
  })

  it('trashIds 走白名单校验，拒绝路径分隔符/空白/空项', async () => {
    const seen = []
    const fake = async (file, args) => { seen.push(args); return { stdout: JSON.stringify({ purged: [] }) } }
    for (const bad of [['../x'], ['a,b'], ['a b'], [''], [42], ['ok', 'bad/id']]) {
      const out = await runTidyPurgeTrashGo('/bin/kt', '/trash', { trashIds: bad }, { execFileImpl: fake })
      assert.equal(out.ok, false)
      assert.match(out.error, /trashIds/u)
    }
    assert.equal(seen.length, 0)
    const ok = await runTidyPurgeTrashGo('/bin/kt', '/trash', { trashIds: ['A-b_9', 'c'] }, { execFileImpl: fake })
    assert.equal(ok.ok, true)
  })

  it('失败信息优先使用 stderr，其次 error.message', async () => {
    const withStderr = async () => { throw Object.assign(new Error('exit 1'), { stderr: '  permission denied\n' }) }
    const purge = await runTidyPurgeTrashGo('/bin/kt', '/trash', { olderThanDays: 1 }, { execFileImpl: withStderr })
    assert.equal(purge.ok, false)
    assert.match(purge.error, /permission denied/u)
    assert.doesNotMatch(purge.error, /exit 1/u)
    const scan = await runTidyScanGo('/bin/kt', '/root', { execFileImpl: withStderr })
    assert.equal(scan.ok, false)
    assert.match(scan.error, /permission denied/u)
  })
})
