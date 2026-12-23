// lib/tidy-host.mjs — 对话整理宿主实现（策略/扫描/归档/回收站/审计/自动检查）。
//
// 只调用公开服务：workspaceRegistry（官方归档/取消归档 + 置顶/已归档集合）、
// sessionPersistence（会话列表与产物路径）、ctx.sessions（是否 live）。
// Go CLI（tidy-scan / tidy-purge-trash）可用时优先，失败或缺失回退 JS。

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { messageOf } from './errors.mjs'
import { confirmRewind } from './gate.mjs'
import {
  effectiveTidyPolicy,
  formatBytes,
  normalizePolicy,
  normalizeSessionIds,
  normalizeTidyState,
  normalizeWorkspaceOverride,
  planTidy,
  planTrashExpiry,
  tidyPolicyDefaults,
} from './tidy.mjs'
import {
  appendTidyAudit,
  directoryStats,
  listTrashEntries,
  loadTidyState,
  purgeTrashEntry,
  readTidyAudit,
  restoreTrashEntry,
  saveTidyState,
  sessionsRootFromArtifactPath,
  trashRoot,
  moveSessionToTrash,
} from './tidy-store.mjs'
import { resolveGoCliPath, runTidyScanGo, runTidyPurgeTrashGo } from './go-cli.mjs'

function expandHome(value, homedir) {
  if (value === '~') return homedir
  if (value.startsWith('~/') || value.startsWith('~\\')) return path.join(homedir, value.slice(2))
  return value
}

/** 兜底会话根：$DSH_HOME/sessions 或 ~/.dsh/sessions。 */
export function fallbackSessionsRoot(env = process.env, homedir = os.homedir()) {
  const envHome = typeof env?.DSH_HOME === 'string' ? env.DSH_HOME.trim() : ''
  const base = envHome !== '' ? path.resolve(expandHome(envHome, homedir)) : path.join(homedir, '.dsh')
  return path.join(base, 'sessions')
}

/**
 * @param {{ ctx: any, getLive: () => any, warn: (message: string) => void, dataDirOf: () => string }} deps - 依赖。
 */
export function createTidyHost(deps) {
  const { ctx, getLive, warn, dataDirOf } = deps
  let autoStarted = false
  let autoTimer
  let autoInterval
  let autoKick = () => {}
  let cliCache = { key: '', value: undefined }
  let serial = Promise.resolve()
  const runSerial = (fn) => {
    const run = serial.then(fn, fn)
    serial = run.then(() => undefined, () => undefined)
    return run
  }

  function policyDefaults() {
    return tidyPolicyDefaults(getLive())
  }

  /** 自动检查间隔以已保存的 state.global.checkIntervalMinutes 为准（缺 state 时退回配置默认）。 */
  async function savedIntervalMinutes() {
    let minutes = 60
    try {
      const state = await loadState()
      minutes = state.global.checkIntervalMinutes
    } catch {
      const live = getLive()
      minutes = Number.isFinite(live.tidyCheckIntervalMinutes) ? live.tidyCheckIntervalMinutes : 60
    }
    return Math.max(1, Math.trunc(minutes))
  }

  async function loadState() {
    return loadTidyState(dataDirOf(), policyDefaults())
  }

  async function goCli() {
    const live = getLive()
    const key = `${String(live.goCliPath ?? '')}|${dataDirOf()}`
    if (cliCache.key !== key) {
      const value = await resolveGoCliPath({ configured: live.goCliPath, dataDir: dataDirOf() })
      cliCache = { key, value }
    }
    return cliCache.value
  }

  /** 收集会话目录统计（Go 优先，JS 兜底）。 */
  async function collectStats(snapshots) {
    const dirs = new Map()
    let root
    for (const snap of snapshots) {
      const locPath = snap?.location?.path
      if (typeof locPath !== 'string' || locPath === '') continue
      const dir = path.resolve(path.dirname(locPath))
      dirs.set(dir, locPath)
      if (root === undefined) root = sessionsRootFromArtifactPath(locPath)
    }
    const byDir = new Map()
    let scanSource = 'js'
    const cli = await goCli()
    if (cli !== undefined && root !== undefined) {
      const go = await runTidyScanGo(cli.path, root)
      if (go.ok) {
        scanSource = 'go'
        for (const item of go.result.sessions) {
          byDir.set(path.resolve(item.dir), { bytes: Math.max(0, item.bytes), lastActivity: item.lastActivityMs })
        }
      } else {
        warn(`go tidy-scan failed, falling back to JS: ${go.error}`)
      }
    }
    for (const [dir, file] of dirs) {
      if (byDir.has(dir)) continue
      try {
        const stats = await directoryStats(dir)
        byDir.set(dir, { bytes: stats.bytes, lastActivity: stats.lastActivity })
      } catch {
        try {
          const st = await fs.stat(file)
          byDir.set(dir, { bytes: st.size, lastActivity: st.mtimeMs })
        } catch {
          // 会话产物不可读：跳过统计（不阻止列表）
        }
      }
    }
    return { byDir, sessionsRoot: root, scanSource, goCliPath: cli?.path }
  }

  /** 建 inventory：工作区成员 + 每个会话的归档/置顶/存活/大小/时间。 */
  async function buildInventory(now = Date.now()) {
    const registry = ctx.get('workspaceRegistry')
    if (registry === undefined || typeof registry.list !== 'function') {
      throw new Error('workspaceRegistry 服务不可用，无法整理会话')
    }
    const persistence = ctx.get('sessionPersistence')
    if (persistence === undefined || typeof persistence.list !== 'function') {
      throw new Error('sessionPersistence 服务不可用，无法读取会话列表')
    }
    const snapshots = await persistence.list()
    const list = Array.isArray(snapshots) ? snapshots : []
    const stats = await collectStats(list)
    const byId = new Map()
    for (const snap of list) {
      const id = String(snap?.header?.id ?? '')
      if (id !== '') byId.set(id, snap)
    }
    const archived = new Set((registry.archivedSessionIds ?? []).map(String))
    const pinned = new Set((registry.pinnedSessionIds ?? []).map(String))
    const workspaces = []
    const sessions = []
    const seen = new Set()
    for (const ws of registry.list()) {
      const workspaceId = String(ws.id)
      workspaces.push({
        id: workspaceId,
        title: String(ws.title ?? ''),
        path: String(ws.path ?? ''),
        count: Array.isArray(ws.sessionIds) ? ws.sessionIds.length : 0,
      })
      for (const rawId of Array.isArray(ws.sessionIds) ? ws.sessionIds : []) {
        const id = String(rawId)
        if (seen.has(id)) continue
        seen.add(id)
        const snap = byId.get(id)
        const locPath = typeof snap?.location?.path === 'string' ? snap.location.path : undefined
        const dir = locPath !== undefined ? path.resolve(path.dirname(locPath)) : undefined
        const st = dir !== undefined ? stats.byDir.get(dir) : undefined
        let live = false
        try { live = ctx.sessions?.get?.(id) !== undefined } catch { live = false }
        sessions.push({
          sessionId: id,
          title: '',
          workspaceId,
          archived: archived.has(id),
          pinned: pinned.has(id),
          live,
          protected: false,
          bytes: st !== undefined ? st.bytes : (Number.isFinite(snap?.sizeBytes) ? snap.sizeBytes : 0),
          lastActivity: st !== undefined ? st.lastActivity : 0,
          formatStatus: snap?.formatStatus,
          hasLocation: locPath !== undefined,
        })
      }
    }
    return {
      sessions,
      workspaces,
      snapshotsById: byId,
      sessionsRoot: stats.sessionsRoot ?? fallbackSessionsRoot(),
      rootsDerived: stats.sessionsRoot !== undefined,
      scanSource: stats.scanSource,
      goCliPath: stats.goCliPath,
      now,
    }
  }

  async function trashPlan(state, now) {
    const entries = await listTrashEntries(dataDirOf())
    const plan = planTrashExpiry({ entries, state, now })
    const byId = new Map(entries.map(entry => [entry.id, entry]))
    const items = entries.map((entry) => ({
      id: entry.id,
      sessionId: entry.sessionId,
      title: typeof entry.title === 'string' ? entry.title : '',
      bytes: Number.isFinite(entry.bytes) ? entry.bytes : 0,
      trashedAt: entry.trashedAt,
      workspaceId: entry.workspaceId,
      originalPath: entry.originalPath,
      expired: plan.expired.some(item => item.id === entry.id),
    }))
    return { items, expired: plan.expired, kept: plan.kept, bytes: items.reduce((sum, item) => sum + item.bytes, 0), byId }
  }

  async function getSnapshotData() {
    const state = await loadState()
    const now = Date.now()
    const inv = await buildInventory(now)
    const plan = planTidy({ state, now, sessions: inv.sessions })
    const trash = await trashPlan(state, now)
    const audit = await readTidyAudit(dataDirOf(), 30)
    const titleIds = []
    const pushId = (value) => {
      if (typeof value === 'string' && value !== '' && titleIds.length < 180 && !titleIds.includes(value)) {
        titleIds.push(value)
      }
    }
    for (const item of plan.archive.slice(0, 60)) pushId(item.sessionId)
    for (const item of plan.delete.slice(0, 60)) pushId(item.sessionId)
    for (const item of trash.items.slice(0, 60)) pushId(item.sessionId)
    for (const id of state.protectedSessionIds) pushId(id)
    for (const entry of audit.slice(0, 30)) {
      if (Array.isArray(entry?.items)) {
        for (const item of entry.items.slice(0, 10)) pushId(item?.sessionId)
      }
    }
    const titles = await readSessionTitles(titleIds, inv)
    const withTitle = (item) => (item.title ? item : { ...item, title: titles[item.sessionId] || '' })
    let archived = 0
    let pinned = 0
    let live = 0
    for (const session of inv.sessions) {
      if (session.archived === true) archived += 1
      if (session.pinned === true) pinned += 1
      if (session.live === true) live += 1
    }
    return {
      state,
      workspaces: inv.workspaces,
      plan: {
        ...plan,
        archive: plan.archive.map(withTitle),
        delete: plan.delete.map(withTitle),
      },
      trash: trash.items.map(withTitle),
      audit,
      titles,
      stats: {
        total: inv.sessions.length,
        active: Math.max(0, inv.sessions.length - archived),
        archived,
        pinned,
        live,
      },
      scanSource: inv.scanSource,
      goCliPath: inv.goCliPath,
      now,
    }
  }

  /** 批量读取会话标题（只查快照将展示的少量会话；任何失败都静默降级为空标题）。 */
  async function readSessionTitles(ids, inv) {
    const out = {}
    const query = ctx.get('sessionQuery')
    const list = Array.isArray(ids) ? ids : []
    let cursor = 0
    async function worker() {
      while (cursor < list.length) {
        const id = list[cursor++]
        let title = ''
        if (query && typeof query.readTitle === 'function') {
          try {
            const result = await query.readTitle(id)
            if (typeof result === 'string') title = result
            else if (result && typeof result.title === 'string') title = result.title
          } catch {
            title = ''
          }
        }
        if (title === '') {
          try {
            const liveTitle = ctx.sessions?.get?.(id)?.header?.title
            const snapTitle = inv?.snapshotsById?.get?.(id)?.header?.title
            if (typeof liveTitle === 'string' && liveTitle !== '') title = liveTitle
            else if (typeof snapTitle === 'string' && snapTitle !== '') title = snapTitle
          } catch {
            // 标题是辅助信息，读取失败留空
          }
        }
        if (title !== '') out[id] = title
      }
    }
    const workers = []
    for (let i = 0; i < Math.min(8, list.length); i++) workers.push(worker())
    await Promise.all(workers)
    return out
  }

  async function snapshot() {
    try {
      return { ok: true, json: JSON.stringify(await getSnapshotData()) }
    } catch (error) {
      return { ok: false, error: messageOf(error) }
    }
  }

  async function savePolicy(policyJson) {
    return runSerial(async () => {
      try {
        let parsed
        try {
          parsed = JSON.parse(String(policyJson ?? ''))
        } catch (error) {
          return { ok: false, error: `策略 JSON 解析失败：${messageOf(error)}` }
        }
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return { ok: false, error: '策略必须是 JSON 对象' }
        }
        const state = await loadState()
        const nextGlobal = parsed.global !== undefined
          ? normalizePolicy(parsed.global, state.global)
          : state.global
        const nextWorkspaces = { ...state.workspaces }
        if (parsed.workspaces !== undefined) {
          if (parsed.workspaces === null || typeof parsed.workspaces !== 'object' || Array.isArray(parsed.workspaces)) {
            return { ok: false, error: 'workspaces 必须是对象' }
          }
          for (const [workspaceId, patch] of Object.entries(parsed.workspaces)) {
            if (workspaceId === '') return { ok: false, error: 'workspaceId 必须是非空字符串' }
            if (patch === null) { delete nextWorkspaces[workspaceId]; continue }
            const override = normalizeWorkspaceOverride(patch)
            if (Object.keys(override).length === 0) delete nextWorkspaces[workspaceId]
            else nextWorkspaces[workspaceId] = override
          }
        }
        const next = normalizeTidyState({
          version: 1,
          global: nextGlobal,
          workspaces: nextWorkspaces,
          protectedSessionIds: state.protectedSessionIds,
          updatedAt: Date.now(),
        }, policyDefaults())
        await saveTidyState(dataDirOf(), next)
        await appendTidyAudit(dataDirOf(), { action: 'policy', actor: 'ui', global: next.global, workspaceOverrides: Object.keys(next.workspaces).length })
        await rescheduleAutoInterval()
        return { ok: true, json: JSON.stringify({ state: next }) }
      } catch (error) {
        return { ok: false, error: messageOf(error) }
      }
    })
  }

  function protectedSetOf(state) {
    return new Set(state.protectedSessionIds)
  }

  async function audit(dataDir, record) {
    try {
      await appendTidyAudit(dataDir, record)
    } catch (error) {
      warn(`tidy audit append failed: ${messageOf(error)}`)
    }
  }

  /** 单会话归档（手动）。opts.silent=true 时不单独写审计（批量路径统一写一条）。 */
  async function archiveOne(sessionId, inv, actor, opts = {}) {
    const registry = ctx.get('workspaceRegistry')
    const archived = (registry.archivedSessionIds ?? []).map(String)
    if (archived.includes(sessionId)) return { ok: false, error: '该对话已归档' }
    if ((registry.pinnedSessionIds ?? []).map(String).includes(sessionId)) return { ok: false, error: '置顶对话不可归档（请先取消置顶）' }
    if (ctx.sessions?.get?.(sessionId) !== undefined) return { ok: false, error: '会话正在使用中，不能归档' }
    const inventory = inv ?? await buildInventory()
    const info = inventory.sessions.find(item => item.sessionId === sessionId)
    await registry.archiveSession(sessionId)
    const item = { sessionId, title: info?.title ?? '', bytes: info?.bytes ?? 0, workspaceId: info?.workspaceId }
    if (opts.silent !== true) await audit(dataDirOf(), { action: 'archive', actor, items: [item], count: 1, bytes: item.bytes })
    return { ok: true, item }
  }

  async function unarchiveOne(sessionId, inv, actor) {
    const registry = ctx.get('workspaceRegistry')
    const archived = (registry.archivedSessionIds ?? []).map(String)
    if (!archived.includes(sessionId)) return { ok: false, error: '该对话未归档' }
    await registry.unarchiveSession(sessionId)
    const inventory = inv ?? await buildInventory()
    const info = inventory.sessions.find(item => item.sessionId === sessionId)
    const item = { sessionId, title: info?.title ?? '', bytes: info?.bytes ?? 0 }
    await audit(dataDirOf(), { action: 'unarchive', actor, items: [item], count: 1, bytes: item.bytes })
    return { ok: true, item }
  }

  /** 单会话移入回收站（软删；护栏：live / 置顶 / 保护 拒绝）。opts.silent=true 时不单独写审计。 */
  async function trashOne(sessionId, inv, state, actor, extra = {}, opts = {}) {
    const registry = ctx.get('workspaceRegistry')
    if (ctx.sessions?.get?.(sessionId) !== undefined) return { ok: false, error: '会话正在使用中，不能删除' }
    if ((registry?.pinnedSessionIds ?? []).map(String).includes(sessionId)) return { ok: false, error: '置顶对话不可删除（请先取消置顶）' }
    if (protectedSetOf(state).has(sessionId)) return { ok: false, error: '受保护的对话永不删除（请先取消保护）' }
    const inventory = inv ?? await buildInventory()
    const snap = inventory.snapshotsById.get(sessionId)
    const locPath = typeof snap?.location?.path === 'string' ? snap.location.path : undefined
    if (locPath === undefined) return { ok: false, error: '找不到该对话的持久化产物路径，无法移入回收站' }
    const sessionDir = path.dirname(locPath)
    const info = inventory.sessions.find(item => item.sessionId === sessionId)
    try {
      const manifest = await moveSessionToTrash(dataDirOf(), {
        sessionDir,
        sessionsRoot: inventory.sessionsRoot,
        sessionId,
        workspaceId: info?.workspaceId,
        title: typeof extra.title === 'string' && extra.title !== '' ? extra.title : (info?.title ?? ''),
        cwd: snap?.header?.cwd,
        now: Date.now(),
      })
      const item = { sessionId, title: manifest.title ?? '', bytes: manifest.bytes, trashId: manifest.id, workspaceId: info?.workspaceId }
      if (opts.silent !== true) await audit(dataDirOf(), { action: 'trash', actor, items: [item], count: 1, bytes: item.bytes })
      return { ok: true, item }
    } catch (error) {
      return { ok: false, error: messageOf(error) }
    }
  }

  async function batchArchive(sessionIds, inv, actor) {
    const state = await loadState()
    const inventory = inv ?? await buildInventory()
    const plan = planTidy({ state, now: inventory.now, sessions: inventory.sessions })
    const allowed = new Map(plan.archive.map(item => [item.sessionId, item]))
    const archived = []
    const skipped = []
    let bytes = 0
    for (const sessionId of normalizeSessionIds(sessionIds)) {
      const candidate = allowed.get(sessionId)
      if (candidate === undefined) { skipped.push({ sessionId, reason: '不在当前归档候选内（已归档/受保护/置顶/正在使用/未到阈值）' }); continue }
      const result = await archiveOne(sessionId, inventory, actor, { silent: true })
      if (result.ok) {
        archived.push({ sessionId, title: candidate.title, bytes: candidate.bytes, workspaceId: candidate.workspaceId })
        bytes += candidate.bytes
      } else {
        skipped.push({ sessionId, reason: result.error })
      }
    }
    if (archived.length > 0 || skipped.length > 0) {
      await audit(dataDirOf(), { action: 'archive-batch', actor, items: archived, count: archived.length, bytes, ...(skipped.length > 0 ? { skipped } : {}) })
    }
    return { ok: true, action: 'archive', archived, skipped, count: archived.length, bytes }
  }

  async function batchTrash(sessionIds, inv, state, actor) {
    const inventory = inv ?? await buildInventory()
    const currentState = state ?? await loadState()
    const plan = planTidy({ state: currentState, now: inventory.now, sessions: inventory.sessions })
    const allowed = new Map(plan.delete.map(item => [item.sessionId, item]))
    const trashed = []
    const skipped = []
    let bytes = 0
    for (const sessionId of normalizeSessionIds(sessionIds)) {
      const candidate = allowed.get(sessionId)
      if (candidate === undefined) { skipped.push({ sessionId, reason: '不在当前删除候选内（未归档/受保护/置顶/正在使用/未到阈值）' }); continue }
      const result = await trashOne(sessionId, inventory, currentState, actor, { title: candidate.title }, { silent: true })
      if (result.ok) {
        trashed.push({ ...result.item, bytes: result.item.bytes })
        bytes += result.item.bytes
      } else {
        skipped.push({ sessionId, reason: result.error })
      }
    }
    if (trashed.length > 0 || skipped.length > 0) {
      await audit(dataDirOf(), { action: 'trash-batch', actor, items: trashed, count: trashed.length, bytes, ...(skipped.length > 0 ? { skipped } : {}) })
    }
    return { ok: true, action: 'trash', trashed, skipped, count: trashed.length, bytes }
  }

  async function restoreOne(trashId, inv, actor) {
    try {
      const sessionsRoot = inv?.sessionsRoot ?? (await buildInventory().then(x => x.sessionsRoot).catch(() => fallbackSessionsRoot()))
      const manifest = await restoreTrashEntry(dataDirOf(), trashId, { sessionsRoot })
      const item = { trashId, sessionId: manifest.sessionId, title: manifest.title ?? '', bytes: manifest.bytes ?? 0 }
      await audit(dataDirOf(), { action: 'restore', actor, items: [item], count: 1, bytes: item.bytes })
      return { ok: true, item }
    } catch (error) {
      return { ok: false, error: messageOf(error) }
    }
  }

  async function purgeIds(ids, actor) {
    if (ids.length === 0) return { ok: true, purged: [], bytesFreed: 0 }
    const cli = await goCli()
    let purged = []
    let bytesFreed = 0
    if (cli !== undefined) {
      const go = await runTidyPurgeTrashGo(cli.path, trashRoot(dataDirOf()), { trashIds: ids })
      if (go.ok) {
        purged = go.result.purged.map(item => ({ trashId: item.trashId, sessionId: item.sessionId, bytes: item.bytes ?? 0, trashedAt: item.trashedAt ?? 0 }))
        bytesFreed = go.result.bytesFreed ?? purged.reduce((sum, item) => sum + item.bytes, 0)
      } else {
        warn(`go tidy-purge-trash failed, falling back to JS: ${go.error}`)
      }
    }
    if (purged.length === 0) {
      for (const id of ids) {
        try {
          const manifest = await purgeTrashEntry(dataDirOf(), id)
          purged.push({ trashId: id, sessionId: manifest.sessionId, bytes: manifest.bytes ?? 0, trashedAt: manifest.trashedAt })
          bytesFreed += manifest.bytes ?? 0
        } catch (error) {
          if (ids.length === 1) return { ok: false, error: messageOf(error) }
        }
      }
    }
    if (purged.length > 0) {
      await audit(dataDirOf(), { action: 'purge', actor, items: purged, count: purged.length, bytes: bytesFreed })
    }
    return { ok: true, purged, bytesFreed }
  }

  async function purgeExpiredEntries(actor) {
    const state = await loadState()
    const now = Date.now()
    const trash = await trashPlan(state, now)
    const ids = trash.expired.map(entry => entry.id)
    if (ids.length === 0) return { ok: true, purged: [], bytesFreed: 0 }
    return purgeIds(ids, actor)
  }

  /** Remote `tidyCall(opJson)` 的统一分发。 */
  async function callOp(opJson, actor = 'ui') {
    return runSerial(async () => {
      try {
        let op
        try {
          op = JSON.parse(String(opJson ?? ''))
        } catch (error) {
          return { ok: false, error: `op JSON 解析失败：${messageOf(error)}` }
        }
        if (op === null || typeof op !== 'object' || Array.isArray(op)) return { ok: false, error: 'op 必须是 JSON 对象' }
        const name = op.op
        if (name === 'protect' || name === 'unprotect') {
          const sessionId = String(op.sessionId ?? '')
          if (sessionId === '') return { ok: false, error: 'sessionId 必须是非空字符串' }
          const state = await loadState()
          const set = new Set(state.protectedSessionIds)
          if (name === 'protect') set.add(sessionId)
          else set.delete(sessionId)
          const next = normalizeTidyState({ ...state, protectedSessionIds: [...set].sort(), updatedAt: Date.now() }, policyDefaults())
          await saveTidyState(dataDirOf(), next)
          return { ok: true, json: JSON.stringify({ sessionId, protected: next.protectedSessionIds.includes(sessionId) }) }
        }
        if (name === 'sessionInfo') {
          const sessionId = String(op.sessionId ?? '')
          const state = await loadState()
          const registry = ctx.get('workspaceRegistry')
          let live = false
          try { live = ctx.sessions?.get?.(sessionId) !== undefined } catch { live = false }
          let bytes = 0
          let origin
          try {
            const persistence = ctx.get('sessionPersistence')
            const snapshots = persistence !== undefined && typeof persistence.list === 'function' ? await persistence.list() : []
            const snapshot = snapshots.find(item => String(item?.header?.id ?? '') === sessionId)
            origin = snapshot?.header?.origin
            const location = typeof snapshot?.location?.path === 'string' ? snapshot.location.path : undefined
            if (location !== undefined) {
              try {
                bytes = (await directoryStats(path.dirname(location))).bytes
              } catch {
                bytes = Number.isFinite(snapshot?.sizeBytes) ? snapshot.sizeBytes : 0
              }
            }
          } catch {
            bytes = 0
          }
          return {
            ok: true,
            json: JSON.stringify({
              sessionId,
              protected: state.protectedSessionIds.includes(sessionId),
              archived: (registry?.archivedSessionIds ?? []).map(String).includes(sessionId),
              pinned: (registry?.pinnedSessionIds ?? []).map(String).includes(sessionId),
              live,
              bytes,
              origin: typeof origin === 'string' ? origin : undefined,
            }),
          }
        }
        if (name === 'archive') {
          const inventory = await buildInventory()
          return toJsonResult(await archiveOne(String(op.sessionId ?? ''), inventory, actor))
        }
        if (name === 'unarchive') {
          const inventory = await buildInventory()
          return toJsonResult(await unarchiveOne(String(op.sessionId ?? ''), inventory, actor))
        }
        if (name === 'trash') {
          const state = await loadState()
          const inventory = await buildInventory()
          const result = await trashOne(String(op.sessionId ?? ''), inventory, state, actor, { title: typeof op.title === 'string' ? op.title : undefined })
          return toJsonResult(result)
        }
        if (name === 'restore') {
          const inventory = await buildInventory().catch(() => undefined)
          return toJsonResult(await restoreOne(String(op.trashId ?? ''), inventory, actor))
        }
        if (name === 'purge') {
          const trashId = String(op.trashId ?? '')
          return toJsonResult(await purgeIds([trashId], actor))
        }
        if (name === 'purgeExpired') {
          return toJsonResult(await purgeExpiredEntries(actor))
        }
        if (name === 'batchArchive') {
          const result = await batchArchive(op.sessionIds, undefined, actor)
          return { ok: true, json: JSON.stringify(result) }
        }
        if (name === 'batchTrash') {
          const result = await batchTrash(op.sessionIds, undefined, await loadState(), actor)
          return { ok: true, json: JSON.stringify(result) }
        }
        return { ok: false, error: `未知整理操作：${String(name)}` }
      } catch (error) {
        return { ok: false, error: messageOf(error) }
      }
    })
  }

  function toJsonResult(result) {
    if (!result?.ok) return { ok: false, error: result?.error ?? '操作失败' }
    const { ok: _ok, ...rest } = result
    return { ok: true, json: JSON.stringify(rest) }
  }

  async function confirmTidy(text, agent, signal) {
    const verdict = await confirmRewind({
      ctx,
      confirmVia: getLive().confirmVia,
      summary: text.summary,
      question: text.question,
      approveLabel: text.approveLabel,
      approveDescription: text.approveDescription,
      cancelLabel: '取消',
    }, agent, signal)
    return verdict
  }

  function policyLine(policy) {
    return `归档阈值 ${policy.archiveAfterDays} 天 · 删除阈值 ${policy.deleteAfterDays} 天 · 回收站保留 ${policy.trashRetentionDays} 天 · 自动归档 ${policy.autoArchive ? '开' : '关'} · 自动删除 ${policy.autoDelete ? '开' : '关'} · 检查间隔 ${policy.checkIntervalMinutes} 分钟`
  }

  function formatPlanList(items, limit = 12) {
    if (items.length === 0) return '  （无）'
    const lines = []
    for (const item of items.slice(0, limit)) {
      const title = item.title ? `  ${item.title}` : ''
      lines.push(`  - ${item.sessionId}${title}  idle ${item.idleDays.toFixed(1)}d  ${formatBytes(item.bytes)}`)
    }
    if (items.length > limit) lines.push(`  … 其余 ${items.length - limit} 个`)
    return lines.join('\n')
  }

  async function handleCommand(session, agent, args, signal) {
    const tokens = Array.isArray(args) ? args : []
    const sub = tokens[0] ?? 'preview'
    const abortSignal = signal ?? new AbortController().signal
    try {
      if (sub === 'preview' || sub === '') {
        const data = await getSnapshotData()
        const lines = [
          `kt-rewind tidy 策略：${policyLine(data.state.global)}`,
          `待归档：${data.plan.archive.length} 个（${formatBytes(data.plan.archiveBytes)}）；待删除：${data.plan.delete.length} 个（${formatBytes(data.plan.deleteBytes)}）；回收站：${data.trash.length} 个`,
          '待归档明细：',
          formatPlanList(data.plan.archive),
          '待删除明细（已归档且超过删除阈值）：',
          formatPlanList(data.plan.delete),
          '操作：/kt-rewind tidy archive | delete | trash | restore <trashId> | purge [--all] | protect <sessionId> | unprotect <sessionId> | policy',
        ]
        return { kind: 'success', text: lines.join('\n') }
      }
      if (sub === 'policy') {
        const state = await loadState()
        const lines = [`kt-rewind tidy 全局策略：${policyLine(state.global)}`]
        const overrides = Object.entries(state.workspaces)
        if (overrides.length === 0) lines.push('工作区覆盖：（无）')
        else {
          lines.push('工作区覆盖：')
          for (const [id, patch] of overrides) lines.push(`  - ${id}: ${JSON.stringify(patch)}`)
        }
        if (state.protectedSessionIds.length > 0) lines.push(`受保护的会话（${state.protectedSessionIds.length}）：${state.protectedSessionIds.join(', ')}`)
        return { kind: 'success', text: lines.join('\n') }
      }
      if (sub === 'archive') {
        const data = await getSnapshotData()
        if (data.plan.archive.length === 0) return { kind: 'success', text: 'kt-rewind tidy: 没有待归档的候选会话。' }
        const ids = data.plan.archive.map(item => item.sessionId)
        const verdict = await confirmTidy({
          question: `归档这 ${ids.length} 个对话？`,
          summary: `将调用 DSH 官方归档：${ids.length} 个会话（共 ${formatBytes(data.plan.archiveBytes)}）。归档后侧栏默认隐藏、可随时取消归档，不删除日志。`,
          approveLabel: '归档',
          approveDescription: '调用官方归档（可恢复）。',
        }, agent, abortSignal)
        if (!verdict.allowed) return { kind: 'error', text: `kt-rewind tidy: 未归档（${verdict.reason ?? 'confirmation denied'}）` }
        const result = await runSerial(() => batchArchive(ids, undefined, 'command'))
        return { kind: 'success', text: `kt-rewind tidy: 已归档 ${result.count} 个会话（${formatBytes(result.bytes)}）${result.skipped.length > 0 ? `；跳过 ${result.skipped.length} 个` : ''}。` }
      }
      if (sub === 'delete') {
        const data = await getSnapshotData()
        if (data.plan.delete.length === 0) return { kind: 'success', text: 'kt-rewind tidy: 没有待删除的候选会话（已归档且超过删除阈值，并排除保护/置顶/使用中）。' }
        const ids = data.plan.delete.map(item => item.sessionId)
        const verdict = await confirmTidy({
          question: `把这 ${ids.length} 个对话移入回收站？`,
          summary: `共 ${ids.length} 个已归档会话（${formatBytes(data.plan.deleteBytes)}）。移入回收站后可在 ${data.state.global.trashRetentionDays} 天内恢复，到期后自动物理清理。`,
          approveLabel: '移入回收站',
          approveDescription: '软删除到插件回收站（可恢复）。',
        }, agent, abortSignal)
        if (!verdict.allowed) return { kind: 'error', text: `kt-rewind tidy: 未删除（${verdict.reason ?? 'confirmation denied'}）` }
        const result = await runSerial(() => batchTrash(ids, undefined, data.state, 'command'))
        return { kind: 'success', text: `kt-rewind tidy: 已移入回收站 ${result.count} 个会话（${formatBytes(result.bytes)}）${result.skipped.length > 0 ? `；跳过 ${result.skipped.length} 个` : ''}。` }
      }
      if (sub === 'trash') {
        const data = await getSnapshotData()
        if (data.trash.length === 0) return { kind: 'success', text: 'kt-rewind tidy: 回收站为空。' }
        const lines = ['回收站条目：']
        for (const item of data.trash) {
          lines.push(`  - ${item.id}  session ${item.sessionId}  ${formatBytes(item.bytes)}  ${new Date(item.trashedAt).toISOString()}${item.expired ? '  [已到期]' : ''}${item.title ? `  ${item.title}` : ''}`)
        }
        return { kind: 'success', text: lines.join('\n') }
      }
      if (sub === 'restore') {
        const trashId = tokens[1]
        if (typeof trashId !== 'string' || trashId === '') return { kind: 'error', text: 'kt-rewind tidy: 用法：/kt-rewind tidy restore <trashId>' }
        const inventory = await buildInventory().catch(() => undefined)
        const result = await runSerial(() => restoreOne(trashId, inventory, 'command'))
        if (!result.ok) return { kind: 'error', text: `kt-rewind tidy: 恢复失败：${result.error}` }
        return { kind: 'success', text: `kt-rewind tidy: 已恢复会话 ${result.item.sessionId}（${formatBytes(result.item.bytes)}）。` }
      }
      if (sub === 'purge') {
        const all = tokens.includes('--all') || tokens.includes('all')
        const now = Date.now()
        const trash = await trashPlan(await loadState(), now)
        const selected = all ? trash.items : trash.items.filter(item => item.expired)
        if (selected.length === 0) return { kind: 'success', text: all ? 'kt-rewind tidy: 回收站为空。' : 'kt-rewind tidy: 回收站没有到期条目（用 purge --all 清理全部）。' }
        const bytes = selected.reduce((sum, item) => sum + item.bytes, 0)
        const verdict = await confirmTidy({
          question: `永久清理这 ${selected.length} 个回收站条目？`,
          summary: `共 ${selected.length} 个条目（${formatBytes(bytes)}）。物理删除回收站目录后无法恢复。`,
          approveLabel: '永久删除',
          approveDescription: '物理删除，无法恢复。',
        }, agent, abortSignal)
        if (!verdict.allowed) return { kind: 'error', text: `kt-rewind tidy: 未清理（${verdict.reason ?? 'confirmation denied'}）` }
        const result = await runSerial(() => purgeIds(selected.map(item => item.id), 'command'))
        if (!result.ok) return { kind: 'error', text: `kt-rewind tidy: 清理失败：${result.error}` }
        return { kind: 'success', text: `kt-rewind tidy: 已永久清理 ${result.purged.length} 个回收站条目（释放 ${formatBytes(result.bytesFreed)}）。` }
      }
      if (sub === 'protect' || sub === 'unprotect') {
        const sessionId = tokens[1]
        if (typeof sessionId !== 'string' || sessionId === '') return { kind: 'error', text: `kt-rewind tidy: 用法：/kt-rewind tidy ${sub} <sessionId>` }
        const result = await callOp(JSON.stringify({ op: sub, sessionId }), 'command')
        if (!result.ok) return { kind: 'error', text: `kt-rewind tidy: ${result.error}` }
        const data = JSON.parse(result.json)
        return { kind: 'success', text: `kt-rewind tidy: 会话 ${sessionId} ${data.protected ? '已受保护' : '已取消保护'}。` }
      }
      return { kind: 'error', text: 'kt-rewind tidy: 用法：/kt-rewind tidy [preview | archive | delete | trash | restore <trashId> | purge [--all] | protect <sessionId> | unprotect <sessionId> | policy]' }
    } catch (error) {
      return { kind: 'error', text: `kt-rewind tidy: ${messageOf(error)}` }
    }
  }

  /** 按已保存策略重排定时器（startAutoCheck 后与策略保存后调用）。 */
  async function rescheduleAutoInterval() {
    if (!autoStarted) return
    const minutes = await savedIntervalMinutes()
    if (autoInterval !== undefined) clearInterval(autoInterval)
    autoInterval = setInterval(() => { autoKick() }, minutes * 60_000)
    autoInterval.unref?.()
  }

  /** 自动检查：启动后一次 + 定时；自动归档默认开、自动删除默认关。timer unref。 */
  function startAutoCheck() {
    if (autoStarted) return
    autoStarted = true
    autoKick = () => { void runAutoCheck().catch((error) => warn(`auto tidy failed: ${messageOf(error)}`)) }
    autoTimer = setTimeout(autoKick, 5_000)
    autoTimer.unref?.()
    void rescheduleAutoInterval()
    ctx.effect(() => () => {
      clearTimeout(autoTimer)
      if (autoInterval !== undefined) clearInterval(autoInterval)
    }, 'kt-rewind.tidy.auto')
  }

  async function runAutoCheck(now = Date.now()) {
    const registry = ctx.get('workspaceRegistry')
    const persistence = ctx.get('sessionPersistence')
    if (registry === undefined || persistence === undefined) return { ok: false, error: 'tidy 服务依赖缺失' }
    const state = await loadState()
    const inventory = await buildInventory(now)
    const plan = planTidy({ state, now, sessions: inventory.sessions })
    const summary = { ok: true, archived: 0, trashed: 0, purged: 0, actor: 'auto' }
    const archiveIds = plan.archive
      .filter(item => effectiveTidyPolicy(state, item.workspaceId).autoArchive === true)
      .map(item => item.sessionId)
    if (archiveIds.length > 0) {
      const result = await runSerial(() => batchArchive(archiveIds, inventory, 'auto'))
      summary.archived = result.count
    }
    const deleteIds = plan.delete
      .filter(item => effectiveTidyPolicy(state, item.workspaceId).autoDelete === true)
      .map(item => item.sessionId)
    if (deleteIds.length > 0) {
      const result = await runSerial(() => batchTrash(deleteIds, inventory, state, 'auto'))
      summary.trashed = result.count
    }
    // 自动删除默认关：没有任一生效策略开启 autoDelete 时，不自动物理清理回收站（手动清理/恢复仍可用）。
    const anyAutoDelete = state.global?.autoDelete === true
      || Object.values(state.workspaces ?? {}).some(policy => policy?.autoDelete === true)
    if (anyAutoDelete) {
      const purged = await runSerial(() => purgeExpiredEntries('auto'))
      summary.purged = purged.ok ? purged.purged.length : 0
    }
    return summary
  }

  return {
    getSnapshotData,
    snapshot,
    savePolicy,
    callOp,
    handleCommand,
    startAutoCheck,
    runAutoCheck,
    loadState,
    buildInventory,
    batchArchive,
    batchTrash,
    purgeExpiredEntries,
  }
}
