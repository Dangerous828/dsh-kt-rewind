// lib/squad-mode.mjs — 小队模式（Squad Mode）注入与 Host 层约束控制器。
//
// 职责：
// 1. 预设注册：通过 ctx.inject(['agentPresets']) 调官方 agentPresets.register 注入 squad 预设，
//    卸载/关闭 squadModeEnabled（支持 settings/document-updated 热改）时注销；
//    注册前按名册可用预设裁剪子代理 allowedAgentPresets，注册后延迟做 broken 诊断（防「假注册成功」）。
// 2. Host 层叶子约束与人设兜底（必须挂在 Host 层，不能挂在 squad preset 插件里）：
//    tools/pre-execute 用 scopeTarget(this.tools, exec.agent) 按作用域祖先链过滤监听器；
//    指定 agentPreset: engineer 的子代理挂在 engineer 作用域下，收不到 squad 预设插件里的监听，
//    而 Host 层监听器无 scope 标签（scopeOf(ctx) === undefined），会收到全部 agent 调用。
//    因此在这里拦截「小队家族子代理再派 subagent」并兜底替换意外继承 squad persona 的子代理。

import { SETTINGS_NS } from './constants.mjs'
import { SQUAD_PRESET_ID, buildSquadPresetDefinition } from './squad-preset.mjs'

const LEAF_TOOLS = new Set(['subagent', 'subagent_fork'])
const PERSONA_PREFIX_SECTION = 'deployment:persona-prefix'
const DEFAULT_VERIFY_DELAY_MS = 1500

const EXECUTOR_PERSONA = [
  'You are a leaf execution subagent powered by {{model}}.',
  '你不是队长，不要派单、不要等待别人给你派活，直接动手完成上一条消息给你的工单：',
  '读代码、改代码、跑命令、跑测试验证都自己做完（你是叶子节点，禁止再调用 subagent 派子代理）。',
  '不要直接找用户对话，不要向用户提问；有阻塞、歧义或需要决策的事写进最终回报由上级转达。',
  '完成工单全部要求并跑过验收检查后再收尾，最终一次性回报：改了哪些文件、跑了哪些验证命令及结果、遗留问题或风险。',
].join('\n')

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

function depthOf(agent, header) {
  const h = Number.isSafeInteger(header?.delegationDepth) ? header.delegationDepth : 0
  const r = Number.isSafeInteger(agent?.options?.subagentDepth) ? agent.options.subagentDepth : 0
  return Math.max(h, r)
}

function currentPresetId(ctx, agent) {
  try {
    const presets = ctx.get('agentPresets')
    return presets && typeof presets.composedPreset === 'function'
      ? presets.composedPreset(agent.ctx)
      : undefined
  } catch {
    return undefined
  }
}

/** 按 session id 查 session header（优先 live agents，其次 sessions 服务兜底，全部防御式）。 */
function makeHeaderLookup(ctx) {
  return (sessionId) => {
    if (typeof sessionId !== 'string' || !sessionId) return undefined
    try {
      const agents = ctx.get('agents')
      const direct = agents?.get?.(sessionId)
      if (direct?.session?.header) return direct.session.header
      if (typeof agents?.list === 'function') {
        for (const a of agents.list()) {
          if (a?.session?.header?.id === sessionId) return a.session.header
        }
      }
    } catch { /* try sessions fallback */ }
    try {
      const sessions = ctx.get('sessions')
      const s = sessions?.get?.(sessionId)
      if (s?.header) return s.header
    } catch { /* ignore */ }
    return undefined
  }
}

/**
 * 判断一个调用者是否属于「小队家族子代理」（不可再派 subagent 的叶子节点）：
 * - 非根代理本身继承了 squad（workflow 子代理等）；或
 * - 沿 parentSession 向上追溯，祖先 session 的 header.agentPreset === 'squad'。
 * 注意：普通 engineer 根会话派出的子代理（父 session 预设为 engineer）不属于小队家族，不拦截。
 */
export function isSquadDescendant(ctx, agent, lookupHeader = makeHeaderLookup(ctx)) {
  const header = agent?.session?.header
  if (!agent || !header) return false
  const isNonRoot = depthOf(agent, header) > 0 || Boolean(header.parentSession)
  if (!isNonRoot) return false
  if (currentPresetId(ctx, agent) === SQUAD_PRESET_ID) return true

  let pid = header.parentSession
  const seen = new Set()
  for (let hop = 0; pid && !seen.has(pid) && hop < 16; hop++) {
    seen.add(pid)
    const ph = lookupHeader(pid)
    if (!ph) break
    if (ph.agentPreset === SQUAD_PRESET_ID) return true
    pid = ph.parentSession
  }
  return false
}

/**
 * @param {object} deps
 * @param {import('@deepseek-ai/cordis').Context} deps.ctx - Cordis 上下文。
 * @param {() => Record<string, any>} [deps.getLive] - 读取活配置（读取 squadModeEnabled）。
 * @param {(message: string) => void} [deps.warn] - 告警回调。
 * @param {(service: any, definition: object) => Promise<() => Promise<void>|void>} [deps.registerOverride] - 测试用注入点。
 * @param {number} [deps.verifyDelayMs] - 注册后 broken 诊断延迟毫秒数（默认 1500，避开插件自身 activation 帧）。
 */
export function createSquadMode({ ctx, getLive, warn, registerOverride, verifyDelayMs = DEFAULT_VERIFY_DELAY_MS } = {}) {
  const logWarn = typeof warn === 'function' ? warn : () => {}

  let disposed = false
  let mountSeq = 0
  let activeMount = null // { seq, unregister, ready, closed, verifyTimer }
  let currentScopeService = null
  const brokenBySeq = new Map()
  const handledAgents = new WeakSet()
  // 子代理 systemPrompt 段注册句柄：宿主只保留「最近注册的同名段」，
  // 不 dispose 的话插件热重载/关闭后旧段会一直压住新段（同 name 双注册）。
  const sectionDisposers = new Set()

  function isEnabledByConfig() {
    try {
      if (typeof getLive === 'function') return getLive()?.squadModeEnabled !== false
    } catch { /* 保持默认开启 */ }
    return true
  }

  // ---- Host 层全局叶子约束与去队长化人设兜底 ----
  const removePreExecute = ctx.on('tools/pre-execute', (exec, next) => {
    try {
      if (leafGuardAllowedCall(exec)) return next()
      return {
        kind: 'deny',
        reason: '小队叶子节点约束：小队派出的执行子代理不得再调用 subagent 往下派活。请你自己直接读码、改码、跑验证完成当前工单。',
      }
    } catch (error) {
      ctx.logger?.warn?.(`squad-mode: leaf guard failed: ${messageOf(error)}`)
      return next()
    }
  })

  function leafGuardAllowedCall(exec) {
    if (!exec || !LEAF_TOOLS.has(exec.name)) return true
    const agent = exec.agent
    if (!agent || !agent.session || !agent.session.header) return true
    return !isSquadDescendant(ctx, agent)
  }

  const removeAgentCreated = ctx.on('agent/created', ({ agent }) => {
    queueMicrotask(() => {
      if (disposed || !agent || handledAgents.has(agent)) return
      const header = agent.session?.header
      if (!header || (depthOf(agent, header) === 0 && !header.parentSession)) return
      if (currentPresetId(ctx, agent) !== SQUAD_PRESET_ID) return
      try {
        const systemPrompt = agent.ctx?.get?.('systemPrompt')
        if (!systemPrompt || typeof systemPrompt.section !== 'function') return
        handledAgents.add(agent)
        const removeSection = systemPrompt.section({
          name: PERSONA_PREFIX_SECTION,
          order: systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_PREFIX'),
          text: EXECUTOR_PERSONA,
        })
        if (typeof removeSection === 'function') sectionDisposers.add(removeSection)
      } catch (error) {
        logWarn(`squad-mode: 覆写子代理队长人设失败：${messageOf(error)}`)
      }
    })
  })

  function scheduleVerify(mount, service) {
    const timer = setTimeout(async () => {
      if (mount.closed || disposed || activeMount !== mount) return
      try {
        let broken
        if (typeof service.resolve === 'function') {
          const resolved = await service.resolve(SQUAD_PRESET_ID)
          broken = resolved?.broken
        } else if (typeof service.list === 'function') {
          const rows = await service.list()
          broken = (rows || []).find((r) => r?.id === SQUAD_PRESET_ID)?.broken
        }
        if (broken) {
          brokenBySeq.set(mount.seq, broken)
          logWarn(`squad-mode: ${SQUAD_PRESET_ID} 预设已注册但挂载诊断失败（预设列表可见但选中会报 invalid）：\n${broken}`)
        } else {
          brokenBySeq.delete(mount.seq)
        }
      } catch (error) {
        logWarn(`squad-mode: 预设健康诊断异常：${messageOf(error)}`)
      }
    }, Math.max(0, verifyDelayMs))
    timer.unref?.()
    mount.verifyTimer = timer
  }

  async function closeMount(mount) {
    if (!mount || mount.closed) return
    mount.closed = true
    if (mount.verifyTimer) clearTimeout(mount.verifyTimer)
    if (mount.ready) await mount.ready
    const fn = mount.unregister
    mount.unregister = null
    if (typeof fn !== 'function') return
    try {
      await fn()
    } catch (error) {
      logWarn(`squad-mode: 注销预设 ${SQUAD_PRESET_ID} 失败：${messageOf(error)}`)
    }
  }

  function startMount(service) {
    const hasRegister = typeof registerOverride === 'function' || (service && typeof service.register === 'function')
    if (!service || !hasRegister) {
      logWarn('squad-mode: 当前宿主缺少 agentPresets.register 服务接口，跳过小队模式注入')
      return null
    }
    const seq = ++mountSeq
    const mount = { seq, unregister: null, ready: null, closed: false, verifyTimer: null }

    mount.ready = (async () => {
      let availableSubagentPresets
      try {
        if (typeof service.list === 'function') {
          const rows = await service.list()
          availableSubagentPresets = (rows || [])
            .filter((r) => r && !r.broken && typeof r.id === 'string' && r.id !== SQUAD_PRESET_ID)
            .map((r) => r.id)
        }
      } catch {
        availableSubagentPresets = undefined // 名册读取失败时退回默认白名单
      }

      const definition = buildSquadPresetDefinition({ availableSubagentPresets })
      const unregister = await (typeof registerOverride === 'function'
        ? registerOverride(service, definition)
        : service.register(definition))

      if (mount.closed || disposed || activeMount !== mount) {
        if (typeof unregister === 'function') {
          try { await unregister() } catch { /* 迟到注销尽力清理 */ }
        }
        return
      }
      mount.unregister = typeof unregister === 'function' ? unregister : null
      scheduleVerify(mount, service)
    })().catch((error) => {
      if (!mount.closed && !disposed) {
        logWarn(`squad-mode: 注入小队预设失败（若存在同名静态 preset-squad 或其他插件的 squad 请先移除）：${messageOf(error)}`)
      }
    })

    return mount
  }

  function unmountActive() {
    const prev = activeMount
    activeMount = null
    return prev ? closeMount(prev) : Promise.resolve()
  }

  function reconcile() {
    if (disposed) return
    if (!isEnabledByConfig()) {
      void unmountActive()
      return
    }
    if (activeMount || !currentScopeService) return
    activeMount = startMount(currentScopeService)
  }

  if (ctx && typeof ctx.inject === 'function') {
    ctx.inject(['agentPresets'], (scope) => {
      const service = scope?.agentPresets ?? (typeof ctx.get === 'function' ? ctx.get('agentPresets') : undefined)
      currentScopeService = service
      reconcile()
      return () => {
        if (currentScopeService === service) currentScopeService = null
        void unmountActive()
      }
    })
  } else {
    logWarn('squad-mode: ctx.inject 不可用，未注册小队模式预设')
  }

  // 设置面板热改 squadModeEnabled 时立即收敛（settings/document-updated 第一个参数为命名空间）。
  const removeSettingsWatch = typeof ctx.on === 'function'
    ? ctx.on('settings/document-updated', (namespace) => {
      if (namespace === SETTINGS_NS || namespace === undefined) reconcile()
    })
    : null

  return {
    get isRegistered() {
      return Boolean(activeMount && !activeMount.closed && activeMount.unregister)
    },
    get broken() {
      return activeMount ? brokenBySeq.get(activeMount.seq) : undefined
    },
    refresh() {
      reconcile()
    },
    async dispose() {
      disposed = true
      if (typeof removePreExecute === 'function') removePreExecute()
      if (typeof removeAgentCreated === 'function') removeAgentCreated()
      if (typeof removeSettingsWatch === 'function') removeSettingsWatch()
      for (const removeSection of sectionDisposers) {
        sectionDisposers.delete(removeSection)
        try {
          removeSection()
        } catch { /* 释放尽力而为，单个失败不挡其余 */ }
      }
      await unmountActive()
    },
  }
}
