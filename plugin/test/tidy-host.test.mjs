// test/tidy-host.test.mjs — 对话整理宿主（fake 服务 + 真实临时目录）。

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { createTidyHost } from '../lib/tidy-host.mjs'
import { DAY_MS, normalizeTidyState, tidyPolicyDefaults } from '../lib/tidy.mjs'
import { readTidyAudit, saveTidyState, tidyStatePath } from '../lib/tidy-store.mjs'

const BASE_LIVE = {
  enabled: true,
  confirmVia: 'auto',
  maxArchives: 20,
  maxArchiveBytes: 200 * 1024 * 1024,
  dataDir: '',
  handoffEnabled: true,
  handoffMaxBytes: 16384,
  handoffAutoOpen: true,
  tidyArchiveAfterDays: 30,
  tidyDeleteAfterDays: 30,
  tidyTrashRetentionDays: 7,
  tidyAutoArchive: true,
  tidyAutoDelete: false,
  tidyCheckIntervalMinutes: 60,
  goCliPath: '',
}

async function makeEnv(t, overrides = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kt-rewind-tidy-host-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const sessionsRoot = path.join(root, 'sessions')
  const dataDir = path.join(root, 'data')
  await fs.mkdir(sessionsRoot, { recursive: true })
  const now = Date.now()
  const specs = [
    { id: 'session-recent', days: 1, bytes: 11 },
    { id: 'session-old', days: 40, bytes: 22 },
    { id: 'session-mid', days: 10, bytes: 33 },
    { id: 'session-arch-old', days: 40, bytes: 44 },
    { id: 'session-arch-recent', days: 2, bytes: 55 },
    { id: 'session-live', days: 40, bytes: 66 },
    { id: 'session-pinned', days: 40, bytes: 77 },
    { id: 'session-protected', days: 40, bytes: 88 },
  ]
  const snapshots = []
  const headers = new Map()
  const dirs = new Map()
  for (const spec of specs) {
    const dir = path.join(sessionsRoot, 'proj-a', spec.id)
    await fs.mkdir(dir, { recursive: true })
    const file = path.join(dir, 'session.v4.jsonl.zstd')
    await fs.writeFile(file, Buffer.alloc(spec.bytes, 0x61))
    await fs.writeFile(path.join(dir, 'session.lock'), '')
    const when = new Date(now - spec.days * DAY_MS)
    await fs.utimes(file, when, when)
    await fs.utimes(path.join(dir, 'session.lock'), when, when)
    headers.set(spec.id, { id: spec.id, cwd: '/work/a', agentPreset: 'engineer' })
    snapshots.push({ header: headers.get(spec.id), location: { kind: 'jsonl', path: file }, sizeBytes: spec.bytes, formatStatus: 'current' })
    dirs.set(spec.id, dir)
  }
  const archivedSet = new Set(overrides.archived ?? ['session-arch-old', 'session-arch-recent'])
  const pinnedSet = new Set(overrides.pinned ?? ['session-pinned'])
  const liveSet = new Set(overrides.live ?? ['session-live'])
  const config = { ...BASE_LIVE, ...overrides.config }
  const calls = []
  const disposers = []
  const updatedSnapshots = [...snapshots]
  const registry = {
    list() {
      return [{
        id: 'ws-1',
        title: 'Workspace One',
        path: '/work/a',
        sessionIds: specs.map(spec => spec.id),
        getSessionHeaders: () => specs.map(spec => headers.get(spec.id)),
      }]
    },
    get archivedSessionIds() { return [...archivedSet] },
    get pinnedSessionIds() { return [...pinnedSet] },
    async archiveSession(id) {
      if (liveSet.has(id)) throw new Error(`cannot archive session ${id}: active`)
      if (archivedSet.has(id)) return
      archivedSet.add(id)
      calls.push(['archive', id])
    },
    async unarchiveSession(id) {
      if (!archivedSet.has(id)) throw new Error(`session ${id} is not archived`)
      archivedSet.delete(id)
      calls.push(['unarchive', id])
    },
  }
  const persistence = { async list() { return updatedSnapshots.filter(snap => { try { return snap.location !== undefined } catch { return false } }) } }
  // 被移入回收站的会话不再能读 location（用 removed 集合模拟持久化列表消失）
  const removed = new Set()
  persistence.list = async () => updatedSnapshots.filter(snap => !removed.has(String(snap.header.id)))
  const answer = { mode: 'approve', calls: [] }
  const services = {
    workspaceRegistry: registry,
    sessionPersistence: persistence,
    userQuestions: {
      async ask(input) {
        answer.calls.push(input)
        const question = input.questions[0]
        const labels = (question.options ?? []).map(option => option.label)
        return { answers: [{ id: question.id, selected: [answer.mode === 'approve' ? labels[0] : labels[labels.length - 1]] }] }
      },
    },
  }
  const ctx = {
    get(name) { return services[name] },
    sessions: { get(id) { return liveSet.has(id) ? { id, header: headers.get(id) } : undefined } },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
      return () => {}
    },
  }
  const warns = []
  const host = createTidyHost({ ctx, getLive: () => config, warn: (message) => warns.push(message), dataDirOf: () => dataDir })
  async function initState(extra = {}) {
    const defaults = tidyPolicyDefaults(config)
    const state = normalizeTidyState({ protectedSessionIds: ['session-protected'], ...extra }, defaults)
    await saveTidyState(dataDir, state)
  }
  return {
    root, sessionsRoot, dataDir, now, specs, snapshots, headers, dirs, archivedSet, pinnedSet, liveSet,
    config, calls, answer, warns, host, ctx, registry, persistence, removed, disposers, initState,
    async snapshotData() {
      const res = await host.snapshot()
      assert.equal(res.ok, true, res.error)
      return JSON.parse(res.json)
    },
  }
}

async function op(host, payload, actor) {
  return host.callOp(JSON.stringify(payload), actor)
}

describe('tidy 计划与单操作', () => {
  it('snapshot：全局策略 + 归档/删除候选排除项 + 回收站/审计', async (t) => {
    const env = await makeEnv(t)
    await env.initState()
    const data = await env.snapshotData()
    assert.equal(data.state.global.archiveAfterDays, 30)
    assert.equal(data.state.global.autoArchive, true)
    assert.equal(data.state.global.autoDelete, false)
    assert.deepEqual(data.plan.archive.map(item => item.sessionId), ['session-old'])
    assert.deepEqual(data.plan.delete.map(item => item.sessionId), ['session-arch-old'])
    assert.equal(data.plan.archiveBytes, 22 + 0)
    assert.equal(data.plan.deleteBytes, 44)
    assert.deepEqual(data.trash, [])
    assert.deepEqual(data.audit, [])
    assert.equal(data.workspaces.length, 1)
    assert.equal(data.workspaces[0].count, env.specs.length)
    assert.equal(typeof data.scanSource, 'string')
  })

  it('protect/unprotect/sessionInfo；sessionInfo 带 bytes 与状态位', async (t) => {
    const env = await makeEnv(t)
    await env.initState()
    const protect = await op(env.host, { op: 'protect', sessionId: 'session-recent' })
    assert.equal(protect.ok, true)
    assert.equal(JSON.parse(protect.json).protected, true)
    const state = JSON.parse(await fs.readFile(tidyStatePath(env.dataDir), 'utf8'))
    assert.ok(state.protectedSessionIds.includes('session-recent'))
    const info = await op(env.host, { op: 'sessionInfo', sessionId: 'session-arch-old' })
    assert.equal(info.ok, true)
    const parsed = JSON.parse(info.json)
    assert.equal(parsed.archived, true)
    assert.equal(parsed.pinned, false)
    assert.equal(parsed.live, false)
    assert.equal(parsed.protected, false)
    assert.equal(parsed.bytes, 44)
    const pinned = JSON.parse((await op(env.host, { op: 'sessionInfo', sessionId: 'session-pinned' })).json)
    assert.equal(pinned.pinned, true)
    const unprotected = await op(env.host, { op: 'unprotect', sessionId: 'session-recent' })
    assert.equal(JSON.parse(unprotected.json).protected, false)
    assert.equal((await op(env.host, { op: 'protect', sessionId: '' })).ok, false)
  })

  it('单归档/取消归档与护栏（live/pinned/已归档）', async (t) => {
    const env = await makeEnv(t)
    await env.initState()
    const archived = await op(env.host, { op: 'archive', sessionId: 'session-old' }, 'ui')
    assert.equal(archived.ok, true, archived.error)
    assert.ok(env.archivedSet.has('session-old'))
    assert.deepEqual(env.calls.at(-1), ['archive', 'session-old'])
    const again = await op(env.host, { op: 'archive', sessionId: 'session-old' })
    assert.equal(again.ok, false)
    assert.match(again.error, /已归档/u)
    const live = await op(env.host, { op: 'archive', sessionId: 'session-live' })
    assert.equal(live.ok, false)
    assert.match(live.error, /正在使用中/u)
    const pinned = await op(env.host, { op: 'archive', sessionId: 'session-pinned' })
    assert.equal(pinned.ok, false)
    assert.match(pinned.error, /置顶/u)
    const audit = await readTidyAudit(env.dataDir, 5)
    assert.equal(audit[0].action, 'archive')
    assert.equal(audit[0].actor, 'ui')
    const unarchived = await op(env.host, { op: 'unarchive', sessionId: 'session-arch-old' })
    assert.equal(unarchived.ok, true, unarchived.error)
    assert.equal(env.archivedSet.has('session-arch-old'), false)
    const unarchiveAgain = await op(env.host, { op: 'unarchive', sessionId: 'session-arch-old' })
    assert.equal(unarchiveAgain.ok, false)
    assert.match(unarchiveAgain.error, /未归档/u)
  })

  it('单会话移入回收站、恢复、清理；受保护/置顶/使用中拒绝', async (t) => {
    const env = await makeEnv(t)
    await env.initState()
    for (const [id, pattern] of [['session-live', /正在使用中/u], ['session-pinned', /置顶/u], ['session-protected', /受保护/u]]) {
      const refused = await op(env.host, { op: 'trash', sessionId: id })
      assert.equal(refused.ok, false, id)
      assert.match(refused.error, pattern)
      assert.equal(env.calls.some(call => call[0] === 'archive' && call[1] === id), false)
    }
    const trashed = await op(env.host, { op: 'trash', sessionId: 'session-arch-old', title: 'Old archived' }, 'ui')
    assert.equal(trashed.ok, true, trashed.error)
    const item = JSON.parse(trashed.json).item
    assert.equal(item.sessionId, 'session-arch-old')
    assert.equal(item.title, 'Old archived')
    assert.equal(item.bytes, 44)
    await assert.rejects(() => fs.stat(env.dirs.get('session-arch-old')), { code: 'ENOENT' })
    const trashEntry = path.join(env.dataDir, 'trash', item.trashId)
    const manifest = JSON.parse(await fs.readFile(path.join(trashEntry, 'manifest.json'), 'utf8'))
    assert.equal(manifest.sessionId, 'session-arch-old')
    assert.equal(manifest.title, 'Old archived')
    assert.equal(manifest.workspaceId, 'ws-1')
    assert.equal(manifest.originalPath, env.dirs.get('session-arch-old'))

    // 恢复
    const restored = await op(env.host, { op: 'restore', trashId: item.trashId }, 'ui')
    assert.equal(restored.ok, true, restored.error)
    assert.equal(JSON.parse(restored.json).item.sessionId, 'session-arch-old')
    assert.equal((await fs.stat(path.join(env.dirs.get('session-arch-old'), 'session.v4.jsonl.zstd'))).isFile(), true)
    await assert.rejects(() => fs.stat(trashEntry), { code: 'ENOENT' })

    // 再删一次并清理
    const trashed2 = await op(env.host, { op: 'trash', sessionId: 'session-arch-old' })
    const item2 = JSON.parse(trashed2.json).item
    const purged = await op(env.host, { op: 'purge', trashId: item2.trashId }, 'ui')
    assert.equal(purged.ok, true, purged.error)
    assert.equal(JSON.parse(purged.json).purged.length, 1)
    await assert.rejects(() => fs.stat(path.join(env.dataDir, 'trash', item2.trashId)), { code: 'ENOENT' })
    const audit = await readTidyAudit(env.dataDir, 10)
    assert.ok(audit.some(entry => entry.action === 'purge'))
  })
})

describe('批量、策略与审计', () => {
  it('batchArchive / batchTrash：仅处理候选，其他返回 skipped', async (t) => {
    const env = await makeEnv(t)
    await env.initState()
    const archive = await op(env.host, { op: 'batchArchive', sessionIds: ['session-old', 'session-live', 'session-protected', 'session-recent'] }, 'ui')
    assert.equal(archive.ok, true, archive.error)
    const archivedResult = JSON.parse(archive.json)
    assert.deepEqual(archivedResult.archived.map(item => item.sessionId), ['session-old'])
    assert.equal(archivedResult.count, 1)
    assert.equal(archivedResult.bytes, 22)
    assert.equal(archivedResult.skipped.length, 3)

    const before = await env.snapshotData()
    // 刚归档的 session-old（闲置 40 天）也进入删除候选
    assert.deepEqual(before.plan.delete.map(item => item.sessionId), ['session-arch-old', 'session-old'])
    const trash = await op(env.host, { op: 'batchTrash', sessionIds: ['session-arch-old', 'session-recent', 'session-protected'] }, 'ui')
    assert.equal(trash.ok, true, trash.error)
    const trashResult = JSON.parse(trash.json)
    assert.deepEqual(trashResult.trashed.map(item => item.sessionId), ['session-arch-old'])
    assert.equal(trashResult.skipped.length, 2)
    const after = await env.snapshotData()
    assert.equal(after.trash.length, 1)
    assert.equal(after.trash[0].sessionId, 'session-arch-old')
    assert.equal(after.trash[0].bytes, 44)
    const audit = await readTidyAudit(env.dataDir, 10)
    assert.ok(audit.some(entry => entry.action === 'trash-batch' && entry.actor === 'ui'))
    assert.ok(audit.some(entry => entry.action === 'archive-batch'))
  })

  it('savePolicy：全局 + 工作区覆盖 + 移除；非法输入拒绝；待处理计划随阈值变化', async (t) => {
    const env = await makeEnv(t)
    await env.initState()
    let data = await env.snapshotData()
    assert.equal(data.plan.archive.some(item => item.sessionId === 'session-mid'), false)
    const saved = await env.host.savePolicy(JSON.stringify({
      global: { archiveAfterDays: 5, autoDelete: true },
      workspaces: { 'ws-1': { trashRetentionDays: 3, archiveAfterDays: 5 } },
    }))
    assert.equal(saved.ok, true, saved.error)
    const next = JSON.parse(saved.json).state
    assert.equal(next.global.archiveAfterDays, 5)
    assert.equal(next.global.autoDelete, true)
    assert.deepEqual(next.workspaces['ws-1'], { trashRetentionDays: 3, archiveAfterDays: 5 })
    data = await env.snapshotData()
    assert.deepEqual(data.plan.archive.map(item => item.sessionId), ['session-old', 'session-mid'])
    assert.equal(data.state.global.autoDelete, true)

    const removed = await env.host.savePolicy(JSON.stringify({ workspaces: { 'ws-1': null } }))
    assert.equal(removed.ok, true, removed.error)
    assert.deepEqual(JSON.parse(removed.json).state.workspaces, {})
    assert.equal((await env.host.savePolicy('not json')).ok, false)
    assert.equal((await env.host.savePolicy(JSON.stringify({ global: { archiveAfterDays: 0 } }))).ok, false)
    assert.equal((await env.host.savePolicy(JSON.stringify({ workspaces: [] }))).ok, false)
  })

  it('未知 op / 非法 JSON 返回 ok:false', async (t) => {
    const env = await makeEnv(t)
    await env.initState()
    assert.equal((await env.host.callOp('not json')).ok, false)
    assert.equal((await env.host.callOp(JSON.stringify({ op: 'nope' }))).ok, false)
    assert.equal((await env.host.callOp(JSON.stringify([]))).ok, false)
  })
})

describe('/kt-rewind tidy 命令与自动检查', () => {
  it('preview/policy/protect 文本输出', async (t) => {
    const env = await makeEnv(t)
    await env.initState()
    const session = { id: 'session-current' }
    const agent = { session }
    const preview = await env.host.handleCommand(session, agent, ['preview'], new AbortController().signal)
    assert.equal(preview.kind, 'success')
    assert.match(preview.text, /归档阈值 30 天/u)
    assert.match(preview.text, /待归档：1 个/u)
    assert.match(preview.text, /待删除：1 个/u)
    const policy = await env.host.handleCommand(session, agent, ['policy'], new AbortController().signal)
    assert.match(policy.text, /全局策略/u)
    const protectedCmd = await env.host.handleCommand(session, agent, ['protect', 'session-recent'], new AbortController().signal)
    assert.equal(protectedCmd.kind, 'success')
    assert.match(protectedCmd.text, /已受保护/u)
    const unprotectCmd = await env.host.handleCommand(session, agent, ['unprotect', 'session-recent'], new AbortController().signal)
    assert.match(unprotectCmd.text, /已取消保护/u)
    const bad = await env.host.handleCommand(session, agent, ['nope'], new AbortController().signal)
    assert.equal(bad.kind, 'error')
  })

  it('archive/delete 走确认门（同意执行、拒绝不执行），trash/restore/purge 命令', async (t) => {
    const env = await makeEnv(t)
    await env.initState()
    const session = { id: 'session-current' }
    const agent = { session }
    const signal = new AbortController().signal

    env.answer.mode = 'deny'
    const denied = await env.host.handleCommand(session, agent, ['archive'], signal)
    assert.equal(denied.kind, 'error')
    assert.match(denied.text, /未归档/u)
    assert.equal(env.calls.length, 0)

    env.answer.mode = 'approve'
    const archived = await env.host.handleCommand(session, agent, ['archive'], signal)
    assert.equal(archived.kind, 'success', archived.text)
    assert.match(archived.text, /已归档 1 个会话/u)
    assert.ok(env.archivedSet.has('session-old'))
    const asked = env.answer.calls.at(-1)
    assert.match(asked.questions[0].detail, /共 22 B/u)
    assert.equal(asked.questions[0].options[0].label, '归档')

    const deleted = await env.host.handleCommand(session, agent, ['delete'], signal)
    assert.equal(deleted.kind, 'success', deleted.text)
    assert.match(deleted.text, /已移入回收站 2 个会话/u)
    assert.match(env.answer.calls.at(-1).questions[0].detail, /66 B/u)

    const trashCmd = await env.host.handleCommand(session, agent, ['trash'], signal)
    assert.match(trashCmd.text, /回收站条目/u)
    const data = await env.snapshotData()
    const first = data.trash[0]
    const restored = await env.host.handleCommand(session, agent, ['restore', first.id], signal)
    assert.equal(restored.kind, 'success', restored.text)
    assert.match(restored.text, /已恢复会话/u)

    const purgeCmd = await env.host.handleCommand(session, agent, ['purge', '--all'], signal)
    assert.equal(purgeCmd.kind, 'success', purgeCmd.text)
    assert.match(purgeCmd.text, /已永久清理 1 个回收站条目/u)
    assert.equal((await env.snapshotData()).trash.length, 0)
  })

  it('runAutoCheck：自动归档默认开、自动删除默认关；显式打开后移入回收站；到期回收站自动清理', async (t) => {
    const env = await makeEnv(t)
    await env.initState()
    const first = await env.host.runAutoCheck()
    assert.equal(first.ok, true)
    assert.equal(first.archived, 1)
    assert.equal(first.trashed, 0)
    assert.ok(env.archivedSet.has('session-old'))
    assert.equal(env.archivedSet.has('session-arch-old'), true)

    // 只改插件配置不再影响已保存策略（策略以 state.json 为准）
    env.config.tidyAutoDelete = true
    const ignored = await env.host.runAutoCheck()
    assert.equal(ignored.ok, true)
    assert.equal(ignored.trashed, 0)
    // 在设置页策略里打开自动删除后才生效
    const saved = await env.host.savePolicy(JSON.stringify({ global: { autoDelete: true } }))
    assert.equal(saved.ok, true)
    const second = await env.host.runAutoCheck()
    assert.equal(second.ok, true)
    assert.equal(second.trashed, 2)
    let data = await env.snapshotData()
    assert.equal(data.trash.length, 2)
    const audit = await readTidyAudit(env.dataDir, 10)
    assert.ok(audit.some(entry => entry.actor === 'auto' && entry.action === 'trash-batch'))

    // 把两个回收站条目的 trashedAt 改到 8 天前 → 自动检查清理到期条目
    for (const item of data.trash) {
      const manifestPath = path.join(env.dataDir, 'trash', item.id, 'manifest.json')
      const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'))
      manifest.trashedAt = Date.now() - 8 * DAY_MS
      await fs.writeFile(manifestPath, JSON.stringify(manifest), 'utf8')
    }
    const third = await env.host.runAutoCheck()
    assert.equal(third.purged, 2)
    data = await env.snapshotData()
    assert.equal(data.trash.length, 0)
  })

  it('runAutoCheck 以已保存策略为准：全局/工作区 autoArchive 与 autoDelete 覆盖', async (t) => {
    const env = await makeEnv(t)
    await env.initState()
    // 全局关自动归档 → 不归档
    await env.host.savePolicy(JSON.stringify({ global: { autoArchive: false } }))
    const none = await env.host.runAutoCheck()
    assert.equal(none.archived, 0)
    assert.equal(none.trashed, 0)
    // 工作区覆盖开启自动归档 → 归档 1 个
    await env.host.savePolicy(JSON.stringify({ workspaces: { 'ws-1': { autoArchive: true } } }))
    const one = await env.host.runAutoCheck()
    assert.equal(one.archived, 1)
    assert.equal(env.archivedSet.has('session-old'), true)
    // 阈值降到 5 天但工作区覆盖关闭自动归档 → 不归档
    await env.host.savePolicy(JSON.stringify({ global: { archiveAfterDays: 5 }, workspaces: { 'ws-1': { autoArchive: false } } }))
    const second = await env.host.runAutoCheck()
    assert.equal(second.archived, 0)
    // 自动删除默认关 → 即使有已归档且超阈值的候选也不删
    await env.host.savePolicy(JSON.stringify({ global: { deleteAfterDays: 5 } }))
    const third = await env.host.runAutoCheck()
    assert.equal(third.trashed, 0)
    // 工作区覆盖打开自动删除 → 只移走已归档且超过阈值的 2 个（session-old 与 session-arch-old）
    await env.host.savePolicy(JSON.stringify({ workspaces: { 'ws-1': { autoDelete: true } } }))
    const fourth = await env.host.runAutoCheck()
    assert.equal(fourth.trashed, 2)
  })

  it('startAutoCheck 注册 effect 清理函数且不阻塞进程', async (t) => {
    const env = await makeEnv(t)
    await env.initState()
    env.host.startAutoCheck()
    env.host.startAutoCheck()
    assert.equal(env.disposers.length, 1)
    env.disposers[0]()
  })

  it('snapshot 只读标题缓存、不调用 sessionQuery；titles op 补全后候选标题与会话统计可用', async (t) => {
    const env = await makeEnv(t)
    await env.initState()
    let reads = 0
    const titles = {
      'session-old': '旧项目重构讨论',
      'session-arch-old': '已归档的超长标题：'.repeat(8) + '结尾',
      'session-protected': '受保护的核心会话',
    }
    const query = {
      async readTitle(id) {
        reads += 1
        if (id === 'session-protected') throw new Error('index locked')
        return titles[id] ?? ''
      },
    }
    env.ctx.get = (name) => (name === 'sessionQuery' ? query : name === 'workspaceRegistry' ? env.registry : name === 'sessionPersistence' ? env.persistence : undefined)
    const data = await env.snapshotData()
    assert.equal(reads, 0, 'snapshot 不再同步读取标题')
    assert.deepEqual(data.titles, {}, '缓存为空时 snapshot 不带标题')
    assert.equal(data.plan.archive.length, 1)
    assert.deepEqual(data.titleRequests.map(item => item.id), ['session-protected', 'session-old', 'session-arch-old'])
    const filled = await op(env.host, { op: 'titles', requests: data.titleRequests })
    assert.equal(filled.ok, true, filled.error)
    const filledTitles = JSON.parse(filled.json).titles
    assert.equal(filledTitles['session-old'], '旧项目重构讨论')
    assert.match(filledTitles['session-arch-old'], /结尾$/u)
    assert.equal(filledTitles['session-protected'], undefined)
    const again = await env.snapshotData()
    assert.equal(again.titles['session-old'], '旧项目重构讨论')
    assert.match(again.titles['session-arch-old'], /结尾$/u)
    assert.equal(again.plan.archive[0].title, '旧项目重构讨论')
    assert.equal(again.stats.total, env.specs.length)
    assert.equal(again.stats.archived, 2)
    assert.equal(again.stats.pinned, 1)
    assert.equal(again.stats.live, 1)
  })

  it('snapshot 不调用 readTitle/readTitleSnapshots；titleRequests 按 回收站→保护→审计→计划 排序', async (t) => {
    const env = await makeEnv(t)
    await env.initState()
    const calls = []
    const query = {
      async readTitle(id) { calls.push(['single', id]); return '' },
      async readTitleSnapshots(ids) { calls.push(['batch', [...ids]]); return [] },
    }
    env.ctx.get = (name) => (name === 'sessionQuery' ? query : name === 'workspaceRegistry' ? env.registry : name === 'sessionPersistence' ? env.persistence : undefined)
    // 先制造回收站条目与审计记录：session-arch-old 入站、session-old 归档。
    assert.equal((await op(env.host, { op: 'trash', sessionId: 'session-arch-old' })).ok, true)
    assert.equal((await op(env.host, { op: 'archive', sessionId: 'session-old' })).ok, true)
    const data = await env.snapshotData()
    assert.deepEqual(calls, [], 'snapshot 不触发任何标题读取')
    assert.deepEqual(data.titleRequests.map(item => item.id), ['session-arch-old', 'session-protected', 'session-old'])
  })

  it('titleRequests 上限 180 条：保护列表先占位，计划候选被截断', async (t) => {
    const env = await makeEnv(t)
    const protectedIds = Array.from({ length: 200 }, (_, i) => 'session-p' + String(i).padStart(3, '0'))
    await env.initState({ protectedSessionIds: protectedIds })
    const query = { async readTitleSnapshots() { throw new Error('snapshot 不应调用标题 API') } }
    env.ctx.get = (name) => (name === 'sessionQuery' ? query : name === 'workspaceRegistry' ? env.registry : name === 'sessionPersistence' ? env.persistence : undefined)
    const data = await env.snapshotData()
    assert.equal(data.titleRequests.length, 180)
    assert.deepEqual(data.titleRequests.map(item => item.id), protectedIds.slice(0, 180))
  })

  it('titles op：批量读取写缓存；相同请求命中缓存；revision 变化后重读', async (t) => {
    const env = await makeEnv(t)
    await env.initState()
    const calls = []
    const titles = { 'session-old': '旧项目', 'session-arch-old': '归档项目' }
    const query = {
      async readTitleSnapshots(ids) {
        calls.push([...ids])
        return ids.map(id => ({ status: 'fulfilled', value: { session: { id }, title: titles[id] ?? '' } }))
      },
    }
    env.ctx.get = (name) => (name === 'sessionQuery' ? query : name === 'workspaceRegistry' ? env.registry : name === 'sessionPersistence' ? env.persistence : undefined)
    const first = await op(env.host, { op: 'titles', requests: [{ id: 'session-old', revision: 'r1' }, { id: 'session-arch-old' }] })
    assert.equal(first.ok, true, first.error)
    assert.deepEqual(JSON.parse(first.json).titles, { 'session-old': '旧项目', 'session-arch-old': '归档项目' })
    assert.deepEqual(calls, [['session-old', 'session-arch-old']])
    const second = await op(env.host, { op: 'titles', requests: [{ id: 'session-old', revision: 'r1' }, { id: 'session-arch-old' }] })
    assert.equal(JSON.parse(second.json).titles['session-old'], '旧项目')
    assert.equal(calls.length, 1, '相同 revision 命中缓存')
    const third = await op(env.host, { op: 'titles', requests: [{ id: 'session-old', revision: 'r2' }] })
    assert.equal(JSON.parse(third.json).titles['session-old'], '旧项目')
    assert.deepEqual(calls[1], ['session-old'], 'revision 变化后重读')
    const fourth = await op(env.host, { op: 'titles', ids: ['session-old'] })
    assert.equal(JSON.parse(fourth.json).titles['session-old'], '旧项目')
    assert.equal(calls.length, 2, '未给 revision 时仍按 TTL 命中缓存')
  })

  it('snapshot 按 revision 失效标题缓存：revision 变化后旧标题不再展示，titles op 重新读取', async (t) => {
    const env = await makeEnv(t)
    await env.initState()
    const calls = []
    const query = {
      async readTitleSnapshots(ids) {
        calls.push([...ids])
        return ids.map(id => ({ status: 'fulfilled', value: { session: { id }, title: `标题-${id}-${calls.length}` } }))
      },
    }
    env.ctx.get = (name) => (name === 'sessionQuery' ? query : name === 'workspaceRegistry' ? env.registry : name === 'sessionPersistence' ? env.persistence : undefined)
    const snap = env.snapshots.find(item => String(item.header.id) === 'session-old')
    snap.revision = 'r1'
    let data = await env.snapshotData()
    assert.equal(data.titleRequests.find(item => item.id === 'session-old').revision, 'r1')
    await op(env.host, { op: 'titles', requests: data.titleRequests })
    data = await env.snapshotData()
    assert.equal(data.titles['session-old'], '标题-session-old-1')
    snap.revision = 'r2'
    data = await env.snapshotData()
    assert.equal(data.titles['session-old'], undefined, 'revision 变化后旧标题立即失效')
    assert.equal(calls.length, 1, '快照本身不读标题')
    await op(env.host, { op: 'titles', requests: data.titleRequests })
    assert.deepEqual(calls[1], ['session-old'], '只重读 revision 变化的 id')
    data = await env.snapshotData()
    assert.equal(data.titles['session-old'], '标题-session-old-2')
  })

  it('titles op：批量 rejected 的会话降级为空标题且不写缓存（下次只重试它）', async (t) => {
    const env = await makeEnv(t)
    await env.initState()
    const calls = []
    const query = {
      async readTitleSnapshots(ids) {
        calls.push([...ids])
        return ids.map(id => (id === 'session-protected'
          ? { status: 'rejected', reason: new Error('index locked') }
          : { status: 'fulfilled', value: { session: { id }, title: `标题-${id}` } }))
      },
    }
    env.ctx.get = (name) => (name === 'sessionQuery' ? query : name === 'workspaceRegistry' ? env.registry : name === 'sessionPersistence' ? env.persistence : undefined)
    const requests = [{ id: 'session-old' }, { id: 'session-protected' }, { id: 'session-arch-old' }]
    const first = await op(env.host, { op: 'titles', requests })
    assert.equal(first.ok, true, first.error)
    const firstTitles = JSON.parse(first.json).titles
    assert.equal(firstTitles['session-protected'], undefined)
    assert.equal(firstTitles['session-old'], '标题-session-old')
    await op(env.host, { op: 'titles', requests })
    assert.equal(calls.length, 2)
    assert.deepEqual(calls[1], ['session-protected'])
  })

  it('titles op 不占串行队列：慢标题读取不挡写操作', async (t) => {
    const env = await makeEnv(t)
    await env.initState()
    let release
    const gate = new Promise((resolve) => { release = resolve })
    const query = {
      async readTitleSnapshots(ids) {
        await gate
        return ids.map(id => ({ status: 'fulfilled', value: { session: { id }, title: `标题-${id}` } }))
      },
    }
    env.ctx.get = (name) => (name === 'sessionQuery' ? query : name === 'workspaceRegistry' ? env.registry : name === 'sessionPersistence' ? env.persistence : undefined)
    const titlesCall = op(env.host, { op: 'titles', requests: [{ id: 'session-old' }] })
    const protect = await op(env.host, { op: 'protect', sessionId: 'session-old' })
    assert.equal(protect.ok, true, '写操作不被标题读取挡住')
    release()
    const titles = await titlesCall
    assert.equal(titles.ok, true, titles.error)
  })

  it('titles op：非法入参被拒绝', async (t) => {
    const env = await makeEnv(t)
    await env.initState()
    assert.equal((await op(env.host, { op: 'titles' })).ok, false)
    assert.equal((await op(env.host, { op: 'titles', requests: 'nope' })).ok, false)
    assert.equal((await op(env.host, { op: 'titles', requests: [null] })).ok, false)
    assert.equal((await op(env.host, { op: 'titles', requests: [{ id: '' }] })).ok, false)
    assert.equal((await op(env.host, { op: 'titles', ids: [42] })).ok, false)
    assert.equal((await op(env.host, { op: 'titles', requests: Array.from({ length: 2001 }, (_, i) => 's' + i) })).ok, false)
    assert.equal((await op(env.host, { op: 'titles', requests: Array.from({ length: 2000 }, (_, i) => 's' + i) })).ok, true)
  })

  it('titles op 放宽到 2000 条（250 条可用），并从回收站本地日志补全 sessionQuery 读不到的真实标题', async (t) => {
    const env = await makeEnv(t)
    await env.initState()
    const trashId = 'trash-real-log'
    const sessionId = 'session-in-trash-local'
    const entryDir = path.join(env.dataDir, 'trash', trashId)
    await fs.mkdir(path.join(entryDir, 'session'), { recursive: true })
    await fs.writeFile(path.join(entryDir, 'manifest.json'), JSON.stringify({
      version: 1,
      id: trashId,
      sessionId,
      title: '',
      originalPath: path.join(env.sessionsRoot, 'proj-a', sessionId),
      trashedAt: Date.now(),
    }))
    const logLines = [
      JSON.stringify({ type: 'user/message', seq: 10, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '回收站首句提问' }] } }),
      JSON.stringify({ type: 'session/title', seq: 25, data: { title: '回收站里的真实会话标题' } }),
      '',
    ].join('\n')
    await fs.writeFile(path.join(entryDir, 'session', 'session.v4.jsonl.zstd'), zstdCompressSync(logLines))

    const query = {
      async readTitle() { throw new Error('session moved to trash') },
      async readTitleSnapshots() { throw new Error('session moved to trash') },
    }
    env.ctx.get = (name) => (name === 'sessionQuery' ? query : name === 'workspaceRegistry' ? env.registry : name === 'sessionPersistence' ? env.persistence : undefined)

    const before = await env.snapshotData()
    assert.equal(before.trash.find(item => item.sessionId === sessionId)?.title, '')

    const requests = [sessionId, ...Array.from({ length: 249 }, (_, i) => `normal-missing-${i}`)]
    const res = await op(env.host, { op: 'titles', requests })
    assert.equal(res.ok, true, res.error)
    assert.equal(JSON.parse(res.json).titles[sessionId], '回收站里的真实会话标题')

    const after = await env.snapshotData()
    assert.equal(after.trash.find(item => item.sessionId === sessionId)?.title, '回收站里的真实会话标题')
  })

  it('后台预热：5s timer unref、幂等只排一个、dispose 清理、预热后 snapshot 直接读到标题', async (t) => {
    const env = await makeEnv(t)
    await env.initState()
    const entryDir = path.join(env.dataDir, 'trash', 'trash-warm')
    await fs.mkdir(path.join(entryDir, 'session'), { recursive: true })
    await fs.writeFile(path.join(entryDir, 'manifest.json'), JSON.stringify({
      version: 1, id: 'trash-warm', sessionId: 'session-warm', title: '', originalPath: '/tmp/session-warm', trashedAt: Date.now(),
    }))
    await fs.writeFile(
      path.join(entryDir, 'session', 'session.v4.jsonl.zstd'),
      zstdCompressSync(JSON.stringify({ type: 'session/title', seq: 5, data: { title: '后台预热得到的标题' } }) + '\n'),
    )
    // 再放一个损坏日志目录，验证预热失败静默、不刷 warn
    const badDir = path.join(env.dataDir, 'trash', 'trash-bad')
    await fs.mkdir(path.join(badDir, 'session'), { recursive: true })
    await fs.writeFile(path.join(badDir, 'manifest.json'), JSON.stringify({
      version: 1, id: 'trash-bad', sessionId: 'session-bad', title: '', originalPath: '/tmp/session-bad', trashedAt: Date.now(),
    }))
    await fs.writeFile(path.join(badDir, 'session', 'session.v4.jsonl.zstd'), Buffer.from('not-zstd'))

    const realSetTimeout = globalThis.setTimeout
    const realClearTimeout = globalThis.clearTimeout
    const fakes = new Set()
    const timers5s = []
    t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
      if (ms !== 5000) return realSetTimeout(fn, ms, ...args)
      const fake = { args, cleared: false, fn, unrefCalled: false, unref() { this.unrefCalled = true; return this } }
      fakes.add(fake)
      timers5s.push(fake)
      return fake
    })
    t.mock.method(globalThis, 'clearTimeout', (handle) => {
      if (fakes.has(handle)) { handle.cleared = true; return }
      realClearTimeout(handle)
    })

    env.host.startAutoCheck()
    env.host.startAutoCheck() // 幂等：不重复排 timer
    assert.equal(timers5s.length, 2, '只应排一个预热 timer + 一个自动检查 timer')
    const warmTimer = timers5s[0]
    assert.equal(warmTimer.unrefCalled, true, '预热 timer 必须 unref')

    warmTimer.fn(...warmTimer.args)
    const deadline = Date.now() + 3000
    let snap = await env.snapshotData()
    while (snap.trash.find(item => item.sessionId === 'session-warm')?.title !== '后台预热得到的标题' && Date.now() < deadline) {
      await new Promise(resolve => realSetTimeout(resolve, 20))
      snap = await env.snapshotData()
    }
    assert.equal(snap.trash.find(item => item.sessionId === 'session-warm')?.title, '后台预热得到的标题')
    assert.deepEqual(env.warns, [], '预热损坏日志失败应静默，不刷 warn')

    for (const dispose of env.disposers.splice(0)) dispose()
    assert.equal(warmTimer.cleared, true, 'dispose 必须 clearTimeout 预热 timer')
    assert.equal(timers5s[1].cleared, true, 'dispose 同时清理自动检查 timer')
  })
})

async function writeManualTrashEntry(env, { trashId, sessionId, workspaceId, trashedAt, title = '', logTitle = '' }) {
  const entryDir = path.join(env.dataDir, 'trash', trashId)
  await fs.mkdir(path.join(entryDir, 'session'), { recursive: true })
  await fs.writeFile(path.join(entryDir, 'manifest.json'), JSON.stringify({
    version: 1,
    id: trashId,
    sessionId,
    workspaceId,
    title,
    originalPath: path.join(env.sessionsRoot, 'proj-a', sessionId),
    trashedAt,
  }))
  if (logTitle !== '') {
    await fs.writeFile(
      path.join(entryDir, 'session', 'session.v4.jsonl.zstd'),
      zstdCompressSync(JSON.stringify({ type: 'session/title', seq: 1, data: { title: logTitle } }) + '\n'),
    )
  }
  return entryDir
}

describe('tidy 审计修复（#5 / #7 / #28）', () => {
  it('#7 全局 autoDelete=false + 工作区 W=true：只清 W，X 不删', async (t) => {
    const env = await makeEnv(t)
    await env.initState({ workspaces: { 'ws-w': { autoDelete: true } } })
    const old = Date.now() - 30 * DAY_MS
    await writeManualTrashEntry(env, { trashId: 'trash-w', sessionId: 's-w', workspaceId: 'ws-w', trashedAt: old })
    await writeManualTrashEntry(env, { trashId: 'trash-x', sessionId: 's-x', workspaceId: 'ws-x', trashedAt: old })
    const result = await env.host.purgeExpiredEntries('test')
    assert.equal(result.ok, true)
    assert.deepEqual(result.purged.map(item => item.trashId), ['trash-w'])
    const left = await env.snapshotData()
    assert.deepEqual(left.trash.map(item => item.id), ['trash-x'])
  })

  it('#7 全局 autoDelete=true + 工作区 W=false：W 不删，其余按全局清理', async (t) => {
    const env = await makeEnv(t)
    await env.initState({ global: { autoDelete: true }, workspaces: { 'ws-w': { autoDelete: false } } })
    const old = Date.now() - 30 * DAY_MS
    await writeManualTrashEntry(env, { trashId: 'trash-w', sessionId: 's-w', workspaceId: 'ws-w', trashedAt: old })
    await writeManualTrashEntry(env, { trashId: 'trash-x', sessionId: 's-x', workspaceId: 'ws-x', trashedAt: old })
    const result = await env.host.purgeExpiredEntries('test')
    assert.equal(result.ok, true)
    assert.deepEqual(result.purged.map(item => item.trashId), ['trash-x'])
    const left = await env.snapshotData()
    assert.deepEqual(left.trash.map(item => item.id), ['trash-w'])
  })

  it('#28 Go CLI 返回 ok 但 purged 为空：回退 JS 清理并返回 purged', async (t) => {
    const env = await makeEnv(t)
    await env.initState()
    const trashed = await op(env.host, { op: 'trash', sessionId: 'session-arch-old' }, 'ui')
    assert.equal(trashed.ok, true, trashed.error)
    const { trashId } = JSON.parse(trashed.json).item
    const fakeGo = path.join(env.root, 'fake-go-empty.sh')
    await fs.writeFile(fakeGo, '#!/bin/sh\nprintf \'%s\\n\' \'{"purged":[],"bytesFreed":0}\'\n')
    await fs.chmod(fakeGo, 0o755)
    env.config.goCliPath = fakeGo
    const result = await op(env.host, { op: 'purge', trashId }, 'ui')
    assert.equal(result.ok, true, result.error)
    const parsed = JSON.parse(result.json)
    assert.deepEqual(parsed.purged.map(item => item.trashId), [trashId])
    assert.deepEqual(parsed.errors, [])
    await assert.rejects(() => fs.stat(path.join(env.dataDir, 'trash', trashId)), { code: 'ENOENT' })
    assert.ok(env.warns.some(message => /empty purged/u.test(message)))
  })

  it('#28 多 id 清理：部分失败不吞错，ok=false 且同时返回 purged 与 errors', async (t) => {
    const env = await makeEnv(t)
    await env.initState({ global: { autoDelete: true, trashRetentionDays: 1 } })
    const old = Date.now() - 10 * DAY_MS
    const first = await writeManualTrashEntry(env, { trashId: 'trash-a', sessionId: 's-a', workspaceId: 'ws-1', trashedAt: old })
    await writeManualTrashEntry(env, { trashId: 'trash-b', sessionId: 's-b', workspaceId: 'ws-1', trashedAt: old })
    const fakeGo = path.join(env.root, 'fake-go-break.sh')
    await fs.writeFile(fakeGo, `#!/bin/sh\nrm -f '${path.join(first, 'manifest.json')}'\nprintf '%s\\n' '{"purged":[],"bytesFreed":0}'\n`)
    await fs.chmod(fakeGo, 0o755)
    env.config.goCliPath = fakeGo
    const result = await op(env.host, { op: 'purgeExpired' }, 'ui')
    assert.equal(result.ok, false)
    const parsed = JSON.parse(result.json)
    assert.deepEqual(parsed.purged.map(item => item.trashId), ['trash-b'])
    assert.equal(parsed.errors.length, 1)
    assert.equal(parsed.errors[0].trashId, 'trash-a')
    assert.match(result.error, /trash-a/u)
    await assert.rejects(() => fs.stat(path.join(env.dataDir, 'trash', 'trash-b')), { code: 'ENOENT' })
  })

  it('#5 单条归档与批量一致：受保护会话不可归档', async (t) => {
    const env = await makeEnv(t)
    await env.initState()
    const refused = await op(env.host, { op: 'archive', sessionId: 'session-protected' }, 'ui')
    assert.equal(refused.ok, false)
    assert.match(refused.error, /受保护/u)
    assert.equal(env.archivedSet.has('session-protected'), false)
  })

  it('#5 buildInventory 带标题，归档审计记录标题', async (t) => {
    const env = await makeEnv(t)
    await env.initState()
    const query = {
      async readTitleSnapshots(ids) {
        return ids.map(id => ({ status: 'fulfilled', value: { session: { id }, title: id === 'session-old' ? '旧项目' : '' } }))
      },
    }
    env.ctx.get = (name) => (name === 'sessionQuery' ? query : name === 'workspaceRegistry' ? env.registry : name === 'sessionPersistence' ? env.persistence : undefined)
    const filled = await op(env.host, { op: 'titles', requests: [{ id: 'session-old' }] })
    assert.equal(filled.ok, true, filled.error)
    const inventory = await env.host.buildInventory()
    assert.equal(inventory.sessions.find(item => item.sessionId === 'session-old').title, '旧项目')
    const archived = await op(env.host, { op: 'archive', sessionId: 'session-old' }, 'ui')
    assert.equal(archived.ok, true, archived.error)
    const audit = await readTidyAudit(env.dataDir, 10)
    const entry = audit.find(item => item.action === 'archive')
    assert.equal(entry.items[0].title, '旧项目')
  })

  it('#5 快照复用回收站标题内存副本：缓存文件被删后仍能显示', async (t) => {
    const env = await makeEnv(t)
    await env.initState()
    await writeManualTrashEntry(env, { trashId: 'trash-mem', sessionId: 'session-mem', workspaceId: 'ws-1', trashedAt: Date.now(), logTitle: '内存里的标题' })
    const query = {
      async readTitleSnapshots() { throw new Error('session moved to trash') },
    }
    env.ctx.get = (name) => (name === 'sessionQuery' ? query : name === 'workspaceRegistry' ? env.registry : name === 'sessionPersistence' ? env.persistence : undefined)
    const filled = await op(env.host, { op: 'titles', requests: [{ id: 'session-mem' }] })
    assert.equal(JSON.parse(filled.json).titles['session-mem'], '内存里的标题')
    await fs.rm(path.join(env.dataDir, 'tidy', 'trash-titles-cache.json'), { force: true })
    const data = await env.snapshotData()
    assert.equal(data.trash.find(item => item.sessionId === 'session-mem')?.title, '内存里的标题')
  })

  it('#5 回收站预热 in-flight 按 host 实例隔离', async (t) => {
    const env1 = await makeEnv(t)
    const env2 = await makeEnv(t)
    await env1.initState()
    await env2.initState()
    await writeManualTrashEntry(env1, { trashId: 'trash-w1', sessionId: 'session-w1', workspaceId: 'ws-1', trashedAt: Date.now(), logTitle: '一号标题' })
    await writeManualTrashEntry(env2, { trashId: 'trash-w2', sessionId: 'session-w2', workspaceId: 'ws-1', trashedAt: Date.now(), logTitle: '二号标题' })
    const realSetTimeout = globalThis.setTimeout
    const realClearTimeout = globalThis.clearTimeout
    const fakes = new Set()
    const timers5s = []
    t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
      if (ms !== 5000) return realSetTimeout(fn, ms, ...args)
      const fake = { args, cleared: false, fn, unref() { return this } }
      fakes.add(fake)
      timers5s.push(fake)
      return fake
    })
    t.mock.method(globalThis, 'clearTimeout', (handle) => {
      if (fakes.has(handle)) { handle.cleared = true; return }
      realClearTimeout(handle)
    })
    env1.host.startAutoCheck()
    env2.host.startAutoCheck()
    assert.equal(timers5s.length, 4)
    // 同时触发两个 host 的预热：模块级全局标志会让第二个 host 直接跳过
    timers5s[0].fn(...timers5s[0].args)
    timers5s[2].fn(...timers5s[2].args)
    const deadline = Date.now() + 3000
    let snap2 = await env2.snapshotData()
    while (snap2.trash.find(item => item.sessionId === 'session-w2')?.title !== '二号标题' && Date.now() < deadline) {
      await new Promise(resolve => realSetTimeout(resolve, 20))
      snap2 = await env2.snapshotData()
    }
    assert.equal(snap2.trash.find(item => item.sessionId === 'session-w2')?.title, '二号标题')
    for (const dispose of [...env1.disposers, ...env2.disposers]) dispose()
  })
})
