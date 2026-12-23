// lib/tidy.mjs — 对话整理纯函数（策略归一化、候选规划、回收站过期）。
//
// 规则（docs/SPEC.md「老对话整理」，Q37–Q45）：
// - 归档候选：未归档、最后活动（mtime）超过 archiveAfterDays、非 live/置顶/保护/当前会话；
// - 删除候选：已归档、最后活动超过 deleteAfterDays，同样排除上述保护项；
// - 每工作区可用 Partial<Policy> 覆盖全局默认；任何校验失败都响亮抛错。

import { DEFAULTS, LIMITS } from './constants.mjs'

export const TIDY_STATE_VERSION = 1
export const POLICY_KEYS = Object.freeze([
  'archiveAfterDays',
  'deleteAfterDays',
  'trashRetentionDays',
  'autoArchive',
  'autoDelete',
  'checkIntervalMinutes',
])
export const DAY_MS = 86_400_000

/** @typedef {{archiveAfterDays: number, deleteAfterDays: number, trashRetentionDays: number, autoArchive: boolean, autoDelete: boolean, checkIntervalMinutes: number}} TidyPolicy */

/**
 * 从插件 Config 取全局默认策略。
 * @param {Record<string, any>} [config] - resolveConfig 之后的值（或原始 Config）。
 * @returns {TidyPolicy} 策略。
 */
export function tidyPolicyDefaults(config = {}) {
  return {
    archiveAfterDays: pickInt(config.tidyArchiveAfterDays, DEFAULTS.TIDY_ARCHIVE_AFTER_DAYS, 'tidyArchiveAfterDays', LIMITS.MIN_TIDY_DAYS, LIMITS.MAX_TIDY_DAYS),
    deleteAfterDays: pickInt(config.tidyDeleteAfterDays, DEFAULTS.TIDY_DELETE_AFTER_DAYS, 'tidyDeleteAfterDays', LIMITS.MIN_TIDY_DAYS, LIMITS.MAX_TIDY_DAYS),
    trashRetentionDays: pickInt(config.tidyTrashRetentionDays, DEFAULTS.TIDY_TRASH_RETENTION_DAYS, 'tidyTrashRetentionDays', LIMITS.MIN_TIDY_DAYS, LIMITS.MAX_TIDY_DAYS),
    autoArchive: pickBool(config.tidyAutoArchive, DEFAULTS.TIDY_AUTO_ARCHIVE, 'tidyAutoArchive'),
    autoDelete: pickBool(config.tidyAutoDelete, DEFAULTS.TIDY_AUTO_DELETE, 'tidyAutoDelete'),
    checkIntervalMinutes: pickInt(config.tidyCheckIntervalMinutes, DEFAULTS.TIDY_CHECK_INTERVAL_MINUTES, 'tidyCheckIntervalMinutes', LIMITS.MIN_TIDY_INTERVAL_MINUTES, LIMITS.MAX_TIDY_INTERVAL_MINUTES),
  }
}

function pickInt(value, fallback, label, min, max) {
  const actual = value === undefined || value === null ? fallback : value
  if (!Number.isInteger(actual) || actual < min || actual > max) {
    throw new Error(`kt-rewind tidy: ${label} must be an integer in [${min}, ${max}]`)
  }
  return actual
}

function pickBool(value, fallback, label) {
  const actual = value === undefined || value === null ? fallback : value
  if (typeof actual !== 'boolean') throw new Error(`kt-rewind tidy: ${label} must be a boolean`)
  return actual
}

/**
 * 校验一条策略字段。
 * @param {string} key - POLICY_KEYS 之一。
 * @param {unknown} value - 值。
 * @returns {number | boolean} 校验后的值。
 */
function validatePolicyValue(key, value) {
  if (key === 'autoArchive' || key === 'autoDelete') return pickBool(value, undefined, key)
  if (key === 'checkIntervalMinutes') {
    return pickInt(value, undefined, key, LIMITS.MIN_TIDY_INTERVAL_MINUTES, LIMITS.MAX_TIDY_INTERVAL_MINUTES)
  }
  return pickInt(value, undefined, key, LIMITS.MIN_TIDY_DAYS, LIMITS.MAX_TIDY_DAYS)
}

/**
 * 归一化完整策略：在 base 上叠加 patch（未知字段忽略）。
 * @param {Record<string, any> | undefined} patch - 部分策略。
 * @param {TidyPolicy} base - 基底。
 * @returns {TidyPolicy} 新策略。
 */
export function normalizePolicy(patch, base) {
  const out = { ...base }
  if (patch === undefined || patch === null) return out
  if (typeof patch !== 'object' || Array.isArray(patch)) throw new Error('kt-rewind tidy: policy 必须是对象')
  for (const key of POLICY_KEYS) {
    if (Object.hasOwn(patch, key) && patch[key] !== undefined) out[key] = /** @type {any} */ (validatePolicyValue(key, patch[key]))
  }
  return out
}

/**
 * 归一化工作区覆盖（只保留显式给出的字段，未来修改全局默认仍能生效）。
 * @param {unknown} patch - 部分策略。
 * @returns {Record<string, number | boolean>} 覆盖项。
 */
export function normalizeWorkspaceOverride(patch) {
  if (patch === undefined || patch === null) return {}
  if (typeof patch !== 'object' || Array.isArray(patch)) throw new Error('kt-rewind tidy: workspace override 必须是对象')
  const out = {}
  for (const key of POLICY_KEYS) {
    if (Object.hasOwn(patch, key) && patch[key] !== undefined) out[key] = validatePolicyValue(key, patch[key])
  }
  return out
}

/**
 * 归一化完整整理状态。
 * @param {unknown} raw - 从磁盘/请求读到的状态。
 * @param {TidyPolicy} defaults - 全局默认策略。
 * @returns {{version: 1, global: TidyPolicy, workspaces: Record<string, Record<string, number | boolean>>, protectedSessionIds: string[], updatedAt: number}} 状态。
 */
export function normalizeTidyState(raw, defaults) {
  const source = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? /** @type {Record<string, any>} */ (raw) : {}
  const version = source.version === undefined ? TIDY_STATE_VERSION : source.version
  if (version !== TIDY_STATE_VERSION) throw new Error(`kt-rewind tidy: 不支持的 state version ${String(version)}`)
  const global = normalizePolicy(source.global, defaults)
  const workspaces = {}
  if (source.workspaces !== undefined) {
    if (source.workspaces === null || typeof source.workspaces !== 'object' || Array.isArray(source.workspaces)) {
      throw new Error('kt-rewind tidy: workspaces 必须是对象')
    }
    for (const [workspaceId, patch] of Object.entries(source.workspaces)) {
      if (typeof workspaceId !== 'string' || workspaceId === '') throw new Error('kt-rewind tidy: workspaceId 必须是非空字符串')
      const normalized = normalizeWorkspaceOverride(patch)
      if (Object.keys(normalized).length > 0) workspaces[workspaceId] = normalized
    }
  }
  const protectedSessionIds = []
  if (source.protectedSessionIds !== undefined) {
    if (!Array.isArray(source.protectedSessionIds)) throw new Error('kt-rewind tidy: protectedSessionIds 必须是数组')
    for (const id of source.protectedSessionIds) {
      if (typeof id !== 'string' || id === '') throw new Error('kt-rewind tidy: protectedSessionIds 只能包含非空字符串')
      if (!protectedSessionIds.includes(id)) protectedSessionIds.push(id)
    }
    protectedSessionIds.sort()
  }
  return {
    version: TIDY_STATE_VERSION,
    global,
    workspaces,
    protectedSessionIds,
    updatedAt: typeof source.updatedAt === 'number' && Number.isFinite(source.updatedAt) ? source.updatedAt : 0,
  }
}

/**
 * 某工作区生效策略（全局默认 + 工作区覆盖）。
 * @param {{global: TidyPolicy, workspaces?: Record<string, Record<string, any>>}} state - 状态。
 * @param {string | undefined} workspaceId - 工作区 id。
 * @returns {TidyPolicy} 策略。
 */
export function effectiveTidyPolicy(state, workspaceId) {
  const override = workspaceId !== undefined && workspaceId !== null ? state.workspaces?.[workspaceId] : undefined
  return normalizePolicy(override, state.global)
}

/**
 * 整理计划：归档候选、删除候选与排除计数。
 * @param {{
 *   state: {global: TidyPolicy, workspaces?: Record<string, Record<string, any>>, protectedSessionIds?: string[]},
 *   now: number,
 *   sessions: Array<{sessionId: string, title?: string, workspaceId?: string, archived?: boolean, pinned?: boolean, live?: boolean, protected?: boolean, bytes?: number, lastActivity?: number, formatStatus?: string}>,
 *   currentSessionId?: string,
 * }} input - 输入。
 * @returns {{archive: any[], delete: any[], archiveBytes: number, deleteBytes: number, skipped: Record<string, number>}} 计划。
 */
export function planTidy(input) {
  const { state, now } = input
  const sessions = Array.isArray(input.sessions) ? input.sessions : []
  const protectedSet = new Set(Array.isArray(state.protectedSessionIds) ? state.protectedSessionIds : [])
  const skipped = { live: 0, pinned: 0, protected: 0, current: 0, migration: 0, unknown: 0 }
  const archive = []
  const del = []
  let archiveBytes = 0
  let deleteBytes = 0
  for (const session of sessions) {
    if (session === null || typeof session !== 'object' || typeof session.sessionId !== 'string') continue
    if (session.live === true) { skipped.live += 1; continue }
    if (session.pinned === true) { skipped.pinned += 1; continue }
    if (protectedSet.has(session.sessionId) || session.protected === true) { skipped.protected += 1; continue }
    if (input.currentSessionId !== undefined && session.sessionId === input.currentSessionId) { skipped.current += 1; continue }
    if (session.formatStatus === 'migration-required') { skipped.migration += 1; continue }
    if (!Number.isFinite(session.lastActivity) || session.lastActivity <= 0) { skipped.unknown += 1; continue }
    const policy = effectiveTidyPolicy(state, session.workspaceId)
    const lastActivity = session.lastActivity
    const bytes = Number.isFinite(session.bytes) ? Math.max(0, Math.trunc(session.bytes)) : 0
    const idleDays = Math.max(0, (now - lastActivity) / DAY_MS)
    const item = {
      sessionId: session.sessionId,
      title: typeof session.title === 'string' ? session.title : '',
      workspaceId: typeof session.workspaceId === 'string' ? session.workspaceId : undefined,
      bytes,
      lastActivity,
      idleDays,
    }
    if (session.archived === true) {
      if (idleDays >= policy.deleteAfterDays) {
        del.push(item)
        deleteBytes += bytes
      }
    } else if (idleDays >= policy.archiveAfterDays) {
      archive.push(item)
      archiveBytes += bytes
    }
  }
  const order = (a, b) => a.lastActivity - b.lastActivity || (a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0)
  archive.sort(order)
  del.sort(order)
  return { archive, delete: del, archiveBytes, deleteBytes, skipped }
}

/**
 * 回收站过期计划。
 * @param {{ entries: Array<{id: string, sessionId: string, workspaceId?: string, bytes?: number, trashedAt: number}>, state: {global: TidyPolicy, workspaces?: Record<string, Record<string, any>>}, now: number }} input - 输入。
 * @returns {{expired: any[], kept: any[], expiredBytes: number}} 过期计划。
 */
export function planTrashExpiry(input) {
  const entries = Array.isArray(input.entries) ? input.entries : []
  const expired = []
  const kept = []
  let expiredBytes = 0
  for (const entry of entries) {
    if (entry === null || typeof entry !== 'object') continue
    const policy = effectiveTidyPolicy(input.state, entry.workspaceId)
    const trashedAt = Number.isFinite(entry.trashedAt) ? entry.trashedAt : 0
    const age = Math.max(0, input.now - trashedAt)
    const item = { ...entry, expired: policy.autoDelete === true && age >= policy.trashRetentionDays * DAY_MS }
    if (item.expired) {
      expired.push(item)
      expiredBytes += Number.isFinite(entry.bytes) ? Math.max(0, Math.trunc(entry.bytes)) : 0
    } else {
      kept.push(item)
    }
  }
  return { expired, kept, expiredBytes }
}

/**
 * 人类可读字节数（用于命令输出/界面）。
 * @param {unknown} bytes - 字节数。
 * @returns {string} 形如 `12.3 MB`。
 */
export function formatBytes(bytes) {
  const value = Number.isFinite(Number(bytes)) ? Math.max(0, Number(bytes)) : 0
  if (value < 1024) return `${Math.trunc(value)} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let size = value / 1024
  let unit = 0
  while (size >= 1024 && unit < units.length - 1) { size /= 1024; unit += 1 }
  return `${size.toFixed(size >= 100 ? 0 : 1)} ${units[unit]}`
}

/**
 * 校验 sessionIds 数组（批量操作入参）。
 * @param {unknown} input - 入参。
 * @param {number} [max] - 上限。
 * @returns {string[]} 去重后的非空 sessionId 数组。
 */
export function normalizeSessionIds(input, max = 2000) {
  if (!Array.isArray(input)) throw new Error('sessionIds 必须是数组')
  if (input.length > max) throw new Error(`sessionIds 一次最多 ${max} 项`)
  const out = []
  for (const item of input) {
    if (typeof item !== 'string' || item.trim() === '') throw new Error('sessionIds 只能包含非空字符串')
    if (!out.includes(item)) out.push(item)
  }
  return out
}
