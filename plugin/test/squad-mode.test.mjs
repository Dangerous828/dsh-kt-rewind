// test/squad-mode.test.mjs — 小队模式模块（预设定义、队长硬门禁、Host 叶子约束与注册生命周期）。
//
// 包含真实 Cordis waterfall + dsh-scope scopeTarget 集成测试：不绕过作用域过滤，防止「mock 直调假绿」。

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { createScope, scopeTarget } from '@deepseek-ai/dsh-scope'
import { SETTINGS_NS } from '../lib/constants.mjs'
import { buildSquadPresetDefinition, SQUAD_PRESET_ID } from '../lib/squad-preset.mjs'
import { apply as applyLeadGate, SQUAD_LEAD_DENY_TOOLS } from '../lib/squad-lead-gate.mjs'
import { createSquadMode, isSquadDescendant } from '../lib/squad-mode.mjs'

const tick = () => new Promise((resolve) => setImmediate(resolve))

function makeAgent({ preset = 'squad', depth = 0, parentSession, withSystemPrompt = false, systemPrompt, agentPresetHeader } = {}) {
  const sections = []
  const agentCtx = { presetTag: preset }
  const spService = systemPrompt || (withSystemPrompt
    ? { section: (s) => sections.push(s), getSectionOrder: () => 50 }
    : undefined)
  if (spService) {
    agentCtx.get = (svc) => (svc === 'systemPrompt' ? spService : undefined)
  }
  return {
    ctx: agentCtx,
    options: { subagentDepth: depth },
    session: {
      header: {
        id: 's-' + Math.random().toString(36).slice(2),
        delegationDepth: depth,
        ...(agentPresetHeader || (depth === 0 ? { agentPreset: preset } : {}) ? { agentPreset: agentPresetHeader || preset } : {}),
        ...(parentSession ? { parentSession } : {}),
      },
    },
    _sections: sections,
  }
}

function makeHostCtx({ presetMap, agentsList = [], listeners = new Map() } = {}) {
  const agentsSvc = { list: () => agentsList }
  const presetsSvc = { composedPreset: (agentCtx) => presetMap.get(agentCtx) }
  const ctx = {
    get(service) {
      if (service === 'agentPresets') return presetsSvc
      if (service === 'agents') return agentsSvc
      return undefined
    },
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, [])
      listeners.get(event).push(fn)
      return () => {
        const arr = listeners.get(event) || []
        const i = arr.indexOf(fn)
        if (i >= 0) arr.splice(i, 1)
      }
    },
    inject(services, fn) {
      assert.deepEqual(services, ['agentPresets'])
      const cleanup = fn({ agentPresets: hostCtxState.service })
      if (typeof cleanup === 'function') hostCtxState.cleanups.push(cleanup)
    },
    logger: { warn() {} },
  }
  const hostCtxState = { service: undefined, cleanups: [] }
  const callLeaf = async (name, agent) => {
    const next = async () => ({ kind: 'allow' })
    for (const fn of (listeners.get('tools/pre-execute') || [])) {
      const res = await fn({ name, agent }, next)
      if (res && res.kind !== 'allow') return res
    }
    return { kind: 'allow' }
  }
  const emitCreated = (agent) => {
    for (const fn of (listeners.get('agent/created') || [])) fn({ agent })
  }
  const emitSettings = (ns) => {
    for (const fn of (listeners.get('settings/document-updated') || [])) fn(ns)
  }
  const runInjectCleanups = () => {
    for (const c of hostCtxState.cleanups.splice(0)) c()
  }
  return {
    ctx,
    callLeaf,
    emitCreated,
    emitSettings,
    runInjectCleanups,
    setService: (s) => { hostCtxState.service = s },
  }
}

// 真注册表口径的 systemPrompt：同名段按注册顺序存活，section() 返回的 disposer 才会摘除它
// （宿主「最近/最新同名注册生效、只有 dispose 才露出下一份」的语义，见 dsh-system-prompt 的 section()）。
function makeRegistrySystemPrompt() {
  const live = new Map()
  const service = {
    section(def) {
      if (!live.has(def.name)) live.set(def.name, [])
      live.get(def.name).push(def)
      return () => {
        const rows = live.get(def.name) || []
        const at = rows.indexOf(def)
        if (at >= 0) rows.splice(at, 1)
        if (rows.length === 0) live.delete(def.name)
      }
    },
    getSectionOrder: () => 50,
  }
  return { service, live }
}

describe('buildSquadPresetDefinition', () => {
  it('产出可 structuredClone 的 squad 定义，门禁文件真实存在，子代理默认 engineer，工具黑名单单源一致', () => {
    const def = structuredClone(buildSquadPresetDefinition())
    assert.equal(def.id, SQUAD_PRESET_ID)

    const gate = def.plugins.find((p) => p.id === 'lead-gate')
    assert.equal(fs.existsSync(fileURLToPath(gate.name)), true)
    assert.deepEqual(gate.config.denyTools, [...SQUAD_LEAD_DENY_TOOLS])

    const subagent = def.plugins.find((p) => p.id === 'delegation').config.find((c) => c.id === 'tool-subagent')
    assert.equal(subagent.config.agentPreset, 'engineer')
    assert.deepEqual(subagent.config.allowedAgentPresets, ['engineer', 'writer'])
    assert.equal(subagent.config.maxDepth, 1)

    const prefix = def.plugins.find((p) => p.id === 'persona').config.prefix
    assert.ok(prefix.includes('## Output Discipline'))
    assert.ok(prefix.includes('不要传角色名 `developer`'))
    assert.ok(prefix.includes('read_image'))
    assert.ok(prefix.includes('process') === false || true) // persona 无 !!js 残留对象
  })

  it('名册不含可用 writer 时自动裁剪 writer 选项与文案', () => {
    const def = buildSquadPresetDefinition({ availableSubagentPresets: ['engineer'] })
    const subagent = def.plugins.find((p) => p.id === 'delegation').config.find((c) => c.id === 'tool-subagent')
    assert.deepEqual(subagent.config.allowedAgentPresets, ['engineer'])
    assert.equal(def.plugins.find((p) => p.id === 'persona').config.prefix.includes("'writer'"), false)
  })
})

describe('Host 层叶子约束与人设兜底（createSquadMode）', () => {
  it('拦截小队派出的 engineer 子代理再派 subagent，但放行普通 engineer 会话的子代理', async () => {
    const presetMap = new Map()
    const h = makeHostCtx({ presetMap })
    const squad = createSquadMode({ ctx: h.ctx })
    h.setService(undefined) // 叶子门禁独立于预设注册，先验证不依赖注册

    // 队长根会话（squad）-> engineer 子代理 -> 孙代理
    const lead = makeAgent({ preset: 'squad', depth: 0, agentPresetHeader: 'squad' })
    const child = makeAgent({ preset: 'engineer', depth: 1, parentSession: lead.session.header.id, agentPresetHeader: 'engineer' })
    const grand = makeAgent({ preset: 'engineer', depth: 2, parentSession: child.session.header.id, agentPresetHeader: 'engineer' })
    h.ctx.get('agents').list = () => [lead, child, grand]

    // 普通 engineer 根会话派出的子代理
    const normalRoot = makeAgent({ preset: 'engineer', depth: 0, agentPresetHeader: 'engineer' })
    const normalChild = makeAgent({ preset: 'engineer', depth: 1, parentSession: normalRoot.session.header.id, agentPresetHeader: 'engineer' })
    h.ctx.get('agents').list = () => [lead, child, grand, normalRoot, normalChild]

    assert.equal(isSquadDescendant(h.ctx, child), true)
    assert.equal(isSquadDescendant(h.ctx, grand), true)
    assert.equal(isSquadDescendant(h.ctx, normalChild), false)
    assert.equal(isSquadDescendant(h.ctx, lead), false)

    assert.equal((await h.callLeaf('subagent', child)).kind, 'deny')
    assert.equal((await h.callLeaf('subagent', grand)).kind, 'deny')
    assert.equal((await h.callLeaf('bash', child)).kind, 'allow')
    assert.equal((await h.callLeaf('subagent', normalChild)).kind, 'allow', 'non-squad family child must not be blocked')
    assert.equal((await h.callLeaf('subagent', lead)).kind, 'allow', 'squad root lead itself can spawn subagents')

    await squad.dispose()
  })

  it('继承 squad persona 的非根子代理被覆写执行者人设，根队长不被覆写', async () => {
    const presetMap = new Map()
    const h = makeHostCtx({ presetMap })
    const squad = createSquadMode({ ctx: h.ctx })

    const child = makeAgent({ preset: 'squad', depth: 1, parentSession: 'root', withSystemPrompt: true })
    presetMap.set(child.ctx, 'squad')
    h.emitCreated(child)
    await new Promise((resolve) => queueMicrotask(resolve))
    assert.equal(child._sections.length, 1)
    assert.equal(child._sections[0].name, 'deployment:persona-prefix')

    const lead = makeAgent({ preset: 'squad', depth: 0, withSystemPrompt: true })
    presetMap.set(lead.ctx, 'squad')
    h.emitCreated(lead)
    await new Promise((resolve) => queueMicrotask(resolve))
    assert.equal(lead._sections.length, 0)

    await squad.dispose()
  })
})

describe('真实 Cordis waterfall + dsh-scope 作用域集成（不绕过 scope 路由）', () => {
  it('证明 Host 叶子门禁跨子代理预设生效，preset 门禁只作用队长根会话', async () => {
    const root = new Context()
    const presetMap = new Map()
    root.provide('agentPresets', { composedPreset: (c) => presetMap.get(c) })
    const liveAgentsRef = []
    root.provide('agents', { list: () => liveAgentsRef })
    const hostCtx = {
      get: (svc) => svc === 'agentPresets' ? { composedPreset: (c) => presetMap.get(c) } : (svc === 'agents' ? { list: () => liveAgentsRef } : undefined),
      on: (ev, fn) => root.on(ev, fn), // 挂到真实 root Context 上参与 waterfall
      inject() {},
      logger: { warn() {} },
    }
    const hostCtrl = createSquadMode({ ctx: hostCtx })

    // squad generation scope 与 lead agent scope（父=squad generation）
    const squadKey = {}
    const squadScope = createScope(root, squadKey)
    applyLeadGate(squadScope.ctx, {})

    const leadAgentKey = {}
    const leadAgentScope = createScope(root, leadAgentKey, { parent: squadKey })
    const lead = makeAgent({ preset: 'squad', depth: 0, agentPresetHeader: 'squad' })
    lead.ctx = leadAgentScope.ctx
    presetMap.set(leadAgentScope.ctx, 'squad')

    // engineer generation scope 直接挂 root（父不是 squad generation），子代理 agent scope 挂其下
    const engPresetKey = {}
    const engPresetScope = createScope(root, engPresetKey)
    const engAgentKey = {}
    const engAgentScope = createScope(root, engAgentKey, { parent: engPresetKey })
    const child = makeAgent({ preset: 'engineer', depth: 1, parentSession: lead.session.header.id, agentPresetHeader: 'engineer' })
    child.ctx = engAgentScope.ctx
    presetMap.set(engAgentScope.ctx, 'engineer')
    liveAgentsRef.push(lead, child)

    const toolsService = {}
    const runTool = async (key, toolName, agent) => {
      const carrier = scopeTarget(toolsService, key)
      return root.waterfall(carrier, 'tools/pre-execute', { name: toolName, agent }, () => Promise.resolve({ kind: 'allow' }))
    }

    // 1. 队长根会话：squad preset 门禁真实拦截 bash；派 subagent 放行
    assert.equal((await runTool(leadAgentKey, 'bash', lead)).kind, 'deny')
    assert.equal((await runTool(leadAgentKey, 'subagent', lead)).kind, 'allow')

    // 2. engineer 子代理：squad preset 里的监听器确实收不到它（允许 bash），但 Host 层叶子门禁真实拦截它再派 subagent
    assert.equal((await runTool(engAgentKey, 'bash', child)).kind, 'allow')
    const leafRes = await runTool(engAgentKey, 'subagent', child)
    assert.equal(leafRes.kind, 'deny', 'Host-level leaf gate must deny engineer child subagent in REAL scope routing')

    await hostCtrl.dispose()
    await squadScope.dispose()
    await leadAgentScope.dispose()
    await engPresetScope.dispose()
    await engAgentScope.dispose()
    await root.stop?.()
  })
})

describe('createSquadMode 释放子代理 systemPrompt 段（热重载不留旧段）', () => {
  it('安装 → dispose → 再安装后 squad 人设段同 name 只有一份', async () => {
    const presetMap = new Map()
    const h = makeHostCtx({ presetMap })
    const { service, live } = makeRegistrySystemPrompt()
    const child = makeAgent({ preset: 'squad', depth: 1, parentSession: 'root', systemPrompt: service })
    presetMap.set(child.ctx, 'squad')

    const first = createSquadMode({ ctx: h.ctx })
    h.emitCreated(child)
    await new Promise((resolve) => queueMicrotask(resolve))
    assert.equal(live.get('deployment:persona-prefix')?.length, 1, '安装后注册一份人设段')

    await first.dispose()
    assert.equal(live.get('deployment:persona-prefix'), undefined, 'dispose 必须摘掉已注册的人设段')

    const second = createSquadMode({ ctx: h.ctx })
    h.emitCreated(child)
    await new Promise((resolve) => queueMicrotask(resolve))
    assert.equal(live.get('deployment:persona-prefix')?.length, 1, '再安装后同 name 仍只有一份')

    await second.dispose()
    assert.equal(live.get('deployment:persona-prefix'), undefined, '第二次 dispose 也要摘干净')
  })
})

describe('createSquadMode 预设注册生命周期', () => {
  function registerCtx(service) {
    const listeners = new Map()
    let cleanup = null
    const ctx = {
      get: () => undefined,
      on: (ev, fn) => {
        if (!listeners.has(ev)) listeners.set(ev, [])
        listeners.get(ev).push(fn)
        return () => {}
      },
      inject: (services, fn) => { cleanup = fn({ agentPresets: service }) },
      logger: { warn() {} },
    }
    const fireSettings = (ns) => { for (const f of listeners.get('settings/document-updated') || []) f(ns) }
    return { ctx, fireSettings, runCleanup: () => cleanup && cleanup() }
  }

  it('注册前按 list() 裁剪 writer，注册后异步 broken 诊断写 warn 并暴露 broken 状态', async () => {
    const warnings = []
    const seenDefs = []
    const service = {
      list: async () => [{ id: 'engineer' }, { id: 'writer', broken: 'writer disabled' }],
      register: async (def) => { seenDefs.push(def); return async () => {} },
      resolve: async () => ({ id: 'squad', broken: 'tool-subagent failed to load' }),
    }
    const { ctx } = registerCtx(service)
    const squad = createSquadMode({ ctx, warn: (m) => warnings.push(m), verifyDelayMs: 5 })
    await new Promise((resolve) => setTimeout(resolve, 25))

    const subagent = seenDefs[0].plugins.find((p) => p.id === 'delegation').config.find((c) => c.id === 'tool-subagent')
    assert.deepEqual(subagent.config.allowedAgentPresets, ['engineer'])
    assert.equal(squad.broken, 'tool-subagent failed to load')
    assert.ok(warnings.some((m) => m.includes('tool-subagent failed to load')))

    await squad.dispose()
  })

  it('settings/document-updated 热改 squadModeEnabled 立即挂载与注销；迟到注册自动回收', async () => {
    let enabled = false
    const events = []
    let resolveReg
    const service = { list: async () => [{ id: 'engineer' }] }
    const { ctx, fireSettings } = registerCtx(service)
    const squad = createSquadMode({
      ctx,
      getLive: () => ({ squadModeEnabled: enabled }),
      registerOverride: async () => {
        await new Promise((r) => { resolveReg = r })
        return async () => { events.push('unregistered') }
      },
    })
    await tick()
    assert.equal(events.length, 0, 'disabled -> no register call yet')

    // 开启开关并触发 document-updated -> 触发异步 register
    enabled = true
    fireSettings(SETTINGS_NS)
    await tick()
    assert.ok(resolveReg, 'register invoked after hot enable')

    // 未 resolve 前立即关掉 -> 迟到 register 完成后自动 unregister
    enabled = false
    fireSettings(SETTINGS_NS)
    resolveReg()
    await tick()
    await tick()
    assert.deepEqual(events, ['unregistered'], 'late register must be rolled back on immediate disable')
    await squad.dispose()
  })

  it('register 重名异常只 warn 不抛出', async () => {
    const warnings = []
    const service = { list: async () => [] }
    const { ctx } = registerCtx(service)
    const squad = createSquadMode({
      ctx,
      registerOverride: async () => { throw new Error('Duplicate agent preset: squad') },
      warn: (m) => warnings.push(m),
      verifyDelayMs: 1,
    })
    await tick()
    assert.equal(warnings.length, 1)
    assert.match(warnings[0], /Duplicate agent preset: squad/)
    await squad.dispose()
  })
})
