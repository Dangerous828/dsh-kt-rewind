// test/tidy.test.mjs — lib/tidy.mjs 纯函数（策略、候选规划、回收站过期）。

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  DAY_MS,
  effectiveTidyPolicy,
  formatBytes,
  normalizePolicy,
  normalizeSessionIds,
  normalizeTidyState,
  normalizeWorkspaceOverride,
  planTidy,
  planTrashExpiry,
  tidyPolicyDefaults,
} from '../lib/tidy.mjs'

describe('policy / state 归一化', () => {
  it('tidyPolicyDefaults 读取 Config 默认与覆盖，非法值抛错', () => {
    const d = tidyPolicyDefaults({})
    assert.deepEqual(d, {
      archiveAfterDays: 30,
      deleteAfterDays: 30,
      trashRetentionDays: 7,
      autoArchive: true,
      autoDelete: false,
      checkIntervalMinutes: 60,
    })
    const custom = tidyPolicyDefaults({ tidyArchiveAfterDays: 10, tidyAutoDelete: true, tidyCheckIntervalMinutes: 5 })
    assert.equal(custom.archiveAfterDays, 10)
    assert.equal(custom.autoDelete, true)
    assert.equal(custom.checkIntervalMinutes, 5)
    assert.throws(() => tidyPolicyDefaults({ tidyArchiveAfterDays: 0 }), /tidyArchiveAfterDays/u)
    assert.throws(() => tidyPolicyDefaults({ tidyAutoArchive: 'yes' }), /tidyAutoArchive/u)
    assert.throws(() => tidyPolicyDefaults({ tidyCheckIntervalMinutes: 2000 }), /tidyCheckIntervalMinutes/u)
  })

  it('normalizePolicy / workspace override 只接受已知字段并校验边界', () => {
    const base = tidyPolicyDefaults({})
    const merged = normalizePolicy({ archiveAfterDays: 12, autoDelete: true, unknownField: 1 }, base)
    assert.equal(merged.archiveAfterDays, 12)
    assert.equal(merged.autoDelete, true)
    assert.equal(Object.hasOwn(merged, 'unknownField'), false)
    assert.throws(() => normalizePolicy({ archiveAfterDays: 12.5 }, base), /archiveAfterDays/u)
    assert.throws(() => normalizePolicy('nope', base), /policy 必须是对象/u)
    assert.deepEqual(normalizeWorkspaceOverride({ trashRetentionDays: 3, bogus: true }), { trashRetentionDays: 3 })
    assert.throws(() => normalizeWorkspaceOverride({ autoArchive: 1 }), /autoArchive/u)
  })

  it('normalizeTidyState 补齐默认、校验版本、去重保护列表、保留最小覆盖', () => {
    const defaults = tidyPolicyDefaults({})
    const state = normalizeTidyState({
      global: { archiveAfterDays: 15 },
      workspaces: { 'ws-1': { archiveAfterDays: 7 }, 'ws-2': {} },
      protectedSessionIds: ['session-b', 'session-a', 'session-b'],
    }, defaults)
    assert.equal(state.version, 1)
    assert.equal(state.global.archiveAfterDays, 15)
    assert.equal(state.global.deleteAfterDays, 30)
    assert.deepEqual(state.workspaces, { 'ws-1': { archiveAfterDays: 7 } })
    assert.deepEqual(state.protectedSessionIds, ['session-a', 'session-b'])
    assert.throws(() => normalizeTidyState({ version: 2 }, defaults), /version/u)
    assert.throws(() => normalizeTidyState({ protectedSessionIds: 'x' }, defaults), /protectedSessionIds/u)
    assert.throws(() => normalizeTidyState({ workspaces: [] }, defaults), /workspaces/u)
    assert.deepEqual(normalizeTidyState(undefined, defaults).global, defaults)
  })

  it('effectiveTidyPolicy 合并全局默认与工作区覆盖', () => {
    const defaults = tidyPolicyDefaults({})
    const state = normalizeTidyState({ workspaces: { w1: { archiveAfterDays: 5, autoArchive: false } } }, defaults)
    assert.equal(effectiveTidyPolicy(state, 'w1').archiveAfterDays, 5)
    assert.equal(effectiveTidyPolicy(state, 'w1').autoArchive, false)
    assert.equal(effectiveTidyPolicy(state, 'w1').deleteAfterDays, 30)
    assert.deepEqual(effectiveTidyPolicy(state, 'w-other'), state.global)
    assert.deepEqual(effectiveTidyPolicy(state, undefined), state.global)
  })
})

describe('planTidy', () => {
  const now = 1_800_000_000_000
  const daysAgo = (days) => now - days * DAY_MS
  const baseState = () => normalizeTidyState({
    protectedSessionIds: ['session-protected'],
    workspaces: { 'ws-fast': { archiveAfterDays: 5, deleteAfterDays: 10 } },
  }, tidyPolicyDefaults({}))

  it('按阈值分归档/删除候选，排除 live/pinned/protected/current/migration', () => {
    const sessions = [
      { sessionId: 'session-recent', workspaceId: 'ws-a', archived: false, lastActivity: daysAgo(1), bytes: 10 },
      { sessionId: 'session-old', workspaceId: 'ws-a', archived: false, lastActivity: daysAgo(31), bytes: 20 },
      { sessionId: 'session-arch-old', workspaceId: 'ws-a', archived: true, lastActivity: daysAgo(31), bytes: 30 },
      { sessionId: 'session-arch-recent', workspaceId: 'ws-a', archived: true, lastActivity: daysAgo(5), bytes: 40 },
      { sessionId: 'session-live', workspaceId: 'ws-a', archived: false, live: true, lastActivity: daysAgo(100), bytes: 50 },
      { sessionId: 'session-pinned', workspaceId: 'ws-a', archived: false, pinned: true, lastActivity: daysAgo(100), bytes: 60 },
      { sessionId: 'session-protected', workspaceId: 'ws-a', archived: false, lastActivity: daysAgo(100), bytes: 70 },
      { sessionId: 'session-current', workspaceId: 'ws-a', archived: false, lastActivity: daysAgo(100), bytes: 80 },
      { sessionId: 'session-migrate', workspaceId: 'ws-a', archived: false, lastActivity: daysAgo(100), bytes: 90, formatStatus: 'migration-required' },
    ]
    const plan = planTidy({ state: baseState(), now, sessions, currentSessionId: 'session-current' })
    assert.deepEqual(plan.archive.map(item => item.sessionId), ['session-old'])
    assert.deepEqual(plan.delete.map(item => item.sessionId), ['session-arch-old'])
    assert.equal(plan.archiveBytes, 20)
    assert.equal(plan.deleteBytes, 30)
    assert.equal(plan.skipped.live, 1)
    assert.equal(plan.skipped.pinned, 1)
    assert.equal(plan.skipped.protected, 1)
    assert.equal(plan.skipped.current, 1)
    assert.equal(plan.skipped.migration, 1)
    assert.equal(plan.archive[0].idleDays > 30, true)
  })

  it('每工作区覆盖阈值生效；候选按 lastActivity 从旧到新排序', () => {
    const sessions = [
      { sessionId: 'session-b', workspaceId: 'ws-fast', archived: false, lastActivity: daysAgo(6), bytes: 1 },
      { sessionId: 'session-c', workspaceId: 'ws-fast', archived: false, lastActivity: daysAgo(8), bytes: 2 },
      { sessionId: 'session-a', workspaceId: 'ws-a', archived: false, lastActivity: daysAgo(12), bytes: 3 },
      { sessionId: 'session-fast-arch', workspaceId: 'ws-fast', archived: true, lastActivity: daysAgo(11), bytes: 4 },
    ]
    const plan = planTidy({ state: baseState(), now, sessions })
    assert.deepEqual(plan.archive.map(item => item.sessionId), ['session-c', 'session-b'])
    assert.deepEqual(plan.delete.map(item => item.sessionId), ['session-fast-arch'])
  })

  it('非法输入项被忽略；空列表返回空计划', () => {
    const plan = planTidy({ state: baseState(), now, sessions: [null, { sessionId: 's' }] })
    assert.deepEqual(plan.archive, [])
    assert.deepEqual(plan.delete, [])
    assert.equal(plan.skipped.live, 0)
  })
})

describe('planTrashExpiry / formatBytes / normalizeSessionIds', () => {
  it('回收站过期按工作区策略判定', () => {
    const now = 1_800_000_000_000
    const state = normalizeTidyState({ global: { autoDelete: true }, workspaces: { w1: { trashRetentionDays: 2 } } }, tidyPolicyDefaults({}))
    const entries = [
      { id: 'old-default', workspaceId: 'w2', bytes: 10, trashedAt: now - 8 * DAY_MS },
      { id: 'fresh-default', workspaceId: 'w2', bytes: 20, trashedAt: now - 3 * DAY_MS },
      { id: 'old-override', workspaceId: 'w1', bytes: 30, trashedAt: now - 3 * DAY_MS },
      { id: 'fresh-override', workspaceId: 'w1', bytes: 40, trashedAt: now - 1 * DAY_MS },
    ]
    const plan = planTrashExpiry({ entries, state, now })
    assert.deepEqual(plan.expired.map(item => item.id), ['old-default', 'old-override'])
    assert.deepEqual(plan.kept.map(item => item.id), ['fresh-default', 'fresh-override'])
    assert.equal(plan.expiredBytes, 40)
  })

  it('全局 autoDelete=false + 工作区 W=true：只清 W，X 不删', () => {
    const now = 1_800_000_000_000
    const state = normalizeTidyState({ workspaces: { w: { autoDelete: true } } }, tidyPolicyDefaults({}))
    assert.equal(state.global.autoDelete, false)
    const entries = [
      { id: 'w-old', workspaceId: 'w', bytes: 10, trashedAt: now - 30 * DAY_MS },
      { id: 'x-old', workspaceId: 'x', bytes: 20, trashedAt: now - 30 * DAY_MS },
    ]
    const plan = planTrashExpiry({ entries, state, now })
    assert.deepEqual(plan.expired.map(item => item.id), ['w-old'])
    assert.deepEqual(plan.kept.map(item => item.id), ['x-old'])
  })

  it('全局 autoDelete=true + 工作区 W=false：W 不删，其余按全局清理', () => {
    const now = 1_800_000_000_000
    const state = normalizeTidyState({ global: { autoDelete: true }, workspaces: { w: { autoDelete: false } } }, tidyPolicyDefaults({}))
    assert.equal(state.global.autoDelete, true)
    const entries = [
      { id: 'w-old', workspaceId: 'w', bytes: 10, trashedAt: now - 30 * DAY_MS },
      { id: 'x-old', workspaceId: 'x', bytes: 20, trashedAt: now - 30 * DAY_MS },
    ]
    const plan = planTrashExpiry({ entries, state, now })
    assert.deepEqual(plan.expired.map(item => item.id), ['x-old'])
    assert.deepEqual(plan.kept.map(item => item.id), ['w-old'])
  })

  it('formatBytes 与 normalizeSessionIds', () => {
    assert.equal(formatBytes(0), '0 B')
    assert.equal(formatBytes(1024), '1.0 KB')
    assert.equal(formatBytes(10 * 1024 * 1024), '10.0 MB')
    assert.deepEqual(normalizeSessionIds(['a', 'a', 'b']), ['a', 'b'])
    assert.throws(() => normalizeSessionIds('a'), /数组/u)
    assert.throws(() => normalizeSessionIds(['']), /非空字符串/u)
    assert.throws(() => normalizeSessionIds([1]), /非空字符串/u)
  })
})
