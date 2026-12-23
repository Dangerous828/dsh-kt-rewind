// test/tidy-host.test.mjs — 对话整理宿主（fake 服务 + 真实临时目录）。

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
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

  it('snapshot 附带真实会话标题映射、候选标题与会话统计（读取失败优雅降级）', async (t) => {
    const env = await makeEnv(t)
    await env.initState()
    const titles = {
      'session-old': '旧项目重构讨论',
      'session-arch-old': '已归档的超长标题：'.repeat(8) + '结尾',
      'session-protected': '受保护的核心会话',
    }
    const query = {
      async readTitle(id) {
        if (id === 'session-protected') throw new Error('index locked')
        return titles[id] ?? ''
      },
    }
    env.ctx.get = (name) => (name === 'sessionQuery' ? query : name === 'workspaceRegistry' ? env.registry : name === 'sessionPersistence' ? env.persistence : undefined)
    const data = await env.snapshotData()
    assert.equal(data.plan.archive.length, 1)
    assert.equal(data.plan.archive[0].title, '旧项目重构讨论')
    assert.equal(data.titles['session-old'], '旧项目重构讨论')
    assert.match(data.titles['session-arch-old'], /结尾$/u)
    assert.equal(data.titles['session-protected'], undefined)
    assert.equal(data.stats.total, env.specs.length)
    assert.equal(data.stats.archived, 2)
    assert.equal(data.stats.pinned, 1)
    assert.equal(data.stats.live, 1)
  })
})
