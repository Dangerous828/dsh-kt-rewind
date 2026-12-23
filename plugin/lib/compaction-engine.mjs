// lib/compaction-engine.mjs — 接管宿主原生压缩（BasicCompactionEngine）的 summarize 钩子。
//
// 宿主 dsh-compaction-basic 公开说明：`summarize()` 是唯一的子类定制钩子，压力/保留/锁/
// 区域事务/token 计量仍由原生引擎负责。插件不替换引擎、不改宿主文件：启动后在已加载的
// 压缩引擎实例上包装 summarize；开关（compactReplaceNative）打开时用压缩指南文档生成摘要，
// 关闭时原样调用原生 summarize。原生自动压缩、溢出恢复与 /compact 都走这个钩子。

import { pruneOldToolResults } from './tool-prune.mjs'

const PATCH_MARK = Symbol.for('dsh-kt-rewind.compaction-engine-patch')

/**
 * 枚举当前 Cordis 注册表里所有压缩引擎实例（覆盖各 agent preset / 隔离作用域）。
 * @param {any} ctx - 插件上下文。
 * @returns {any[]} 去重后的引擎实例。
 */
export function discoverCompactionEngines(ctx, _warn) {
  const found = []
  const seen = new Set()
  const add = (candidate) => {
    if (!candidate || (typeof candidate !== 'object' && typeof candidate !== 'function')) return
    if (seen.has(candidate)) return
    if (typeof candidate.summarize !== 'function') return
    seen.add(candidate)
    found.push(candidate)
  }

  // 1) Cordis ReflectService.store：覆盖各 isolate symbol 下的原始引擎实例（不包 Proxy）
  try {
    const store = ctx?.reflect?.store
    if (store !== null && typeof store === 'object') {
      for (const key of Reflect.ownKeys(store)) {
        let impl
        try { impl = store[key] } catch { continue }
        add(impl?.value)
      }
    }
  } catch { /* reflect.store 不可读时继续走其它来源 */ }

  // 2) 注册表各 fiber 视角下的 compaction 服务（覆盖子作用域）
  try {
    const registry = ctx?.registry
    if (registry && typeof registry.values === 'function') {
      for (const runtime of registry.values()) {
        const fibers = runtime?.fibers
        if (!fibers || typeof fibers[Symbol.iterator] !== 'function') continue
        for (const fiber of fibers) {
          let engine
          try { engine = fiber?.ctx?.get?.('compaction') } catch { engine = undefined }
          add(engine)
        }
      }
    }
  } catch { /* 注册表遍历异常时保留已发现的实例 */ }

  // 3) 当前上下文可解析到的 compaction 服务兜底
  try { add(ctx?.get?.('compaction')) } catch { /* 根上下文隔离时无服务，忽略 */ }

  return found
}

/**
 * 读取合法的压缩触发阈值百分比（1–99 的整数；0/其他视为不使用本插件控制，走宿主原生阈值）。
 * @param {unknown} value - 配置值。
 * @returns {number} 0 或 1–99。
 */
export function effectiveThresholdPercent(value) {
  let n
  if (typeof value === 'number') n = value
  else if (typeof value === 'string' && /^\d+$/.test(value.trim())) n = Number(value.trim())
  else return 0
  return Number.isInteger(n) && n >= 1 && n <= 99 ? n : 0
}

/** 摘要输出安全上限：调阈值时绝不能把摘要请求本身撑爆上下文。 */
export const SAFE_SUMMARY_MAX_TOKENS = 8192
/** 压缩余量：给摘要调用预留 输出上限(8192) + 指南/指令文本(~4096) 的空间。 */
export const SAFE_COMPACTION_HEADROOM_TOKENS = 12288

function stableMessageKey(message) {
  if (!message || typeof message !== 'object') return ''
  return JSON.stringify(message, (key, value) => key === 'id' && typeof value === 'string' ? value : value)
}

/**
 * 把宿主 buildSummarizationInput 生成的 input.messages 反推回当前 surface 上连续的被压缩 seq 切片。
 * 宿主用 shadowedSeqs.map(seq => deriveEventMessage(eventAt(seq))) 组装，可能头部多带一条 system 消息。
 * @param {any} session - 会话。
 * @param {any} input - 宿主传入 summarize 的输入。
 * @returns {number[] | null} 与 input.messages 对应的连续 surface seq 切片，匹配不到返回 null。
 */
export function resolveShadowedSeqsFromInput(session, input) {
  if (!session || !Array.isArray(session.surface?.nodes) || !Array.isArray(input?.messages)) return null
  const nodes = [...session.surface.nodes]
  let msgs = input.messages
  if (msgs.length > 0 && msgs[0]?.role === 'system') {
    const firstEvent = session.eventAt(nodes[0])
    if (firstEvent?.type === 'system/message') msgs = msgs.slice(1)
  }
  if (msgs.length === 0) return null
  const targetKeys = msgs.map(stableMessageKey)
  const keyToSeqs = nodes.map(seq => stableMessageKey(session.deriveEventMessage(session.eventAt(seq))))
  for (let i = 0; i + targetKeys.length <= keyToSeqs.length; i += 1) {
    let match = true
    for (let j = 0; j < targetKeys.length; j += 1) {
      if (keyToSeqs[i + j] !== targetKeys[j]) { match = false; break }
    }
    if (match) return nodes.slice(i, i + targetKeys.length)
  }
  return null
}

/**
 * 取某处配置的摘要 maxTokens 上限：不超过原值，也不超过安全上限。
 * @param {unknown} value - 原 maxTokens。
 * @returns {number} 1..8192。
 */
function cappedSummaryMaxTokens(value) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.min(Math.trunc(n), SAFE_SUMMARY_MAX_TOKENS) : SAFE_SUMMARY_MAX_TOKENS
}

/**
 * 按用户填写的百分比构造调整后的压缩引擎配置（仅内存副本，不改宿主冻结的原配置）。
 * - thresholdRatio = percent/100；
 * - headroomTokens = 12288（安全余量）：比宿主默认 65536 小，避免过早把阈值压低，同时给摘要调用留出
 *   输出上限(≤8192) + 指南文本(~4096) 的空间，避免调高百分比后摘要请求自己超出上下文窗口；
 * - maxTokens 上限压到 ≤8192（保留用户更小的显式值），modelPolicies 同样处理；
 * - 保留尾部比例降到 min(原 retainRatio, ratio/2)，并去掉绝对 retainTokens，保证 retain < threshold（例如 10% → 保留最近 5%）；
 * - modelPolicies 中的阈值/余量/保留/摘要上限逐项同步覆盖，其余字段（summarization 等）原样保留。
 * 实际触发阈值仍由宿主公式 floor(min(W×ratio, W−输出预留−headroomTokens)) 计算，
 * 因此填得过高时会先顶到 (W−输出预留−12288)/W 的安全上限。
 * @param {Record<string, any>} config - 原 ResolvedConfig。
 * @param {number} percent - 1–99 的整数。
 * @returns {Record<string, any>} 调整后的配置副本。
 */
export function buildThresholdAdjustedConfig(config, percent) {
  const ratio = percent / 100
  const baseRetain = typeof config?.retainRatio === 'number' ? config.retainRatio : 0.16
  const safeRetain = Math.min(baseRetain, ratio / 2)
  const { retainTokens: _ignoredRetainTokens, ...rest } = config ?? {}
  const adjustPolicy = (policy) => {
    if (policy === null || typeof policy !== 'object') return policy
    const policyRetainBase = typeof policy.retainRatio === 'number' ? policy.retainRatio : baseRetain
    const { retainTokens: _policyRetainTokens, ...policyRest } = policy
    return {
      ...policyRest,
      thresholdRatio: ratio,
      headroomTokens: SAFE_COMPACTION_HEADROOM_TOKENS,
      retainRatio: Math.min(policyRetainBase, ratio / 2),
      maxTokens: cappedSummaryMaxTokens(policy.maxTokens ?? config?.maxTokens),
    }
  }
  return {
    ...rest,
    thresholdRatio: ratio,
    headroomTokens: SAFE_COMPACTION_HEADROOM_TOKENS,
    retainRatio: safeRetain,
    maxTokens: cappedSummaryMaxTokens(config?.maxTokens),
    ...(Array.isArray(config?.modelPolicies) ? { modelPolicies: config.modelPolicies.map(adjustPolicy) } : {}),
  }
}

/**
 * 安装压缩接管：给所有当前及之后发现的压缩引擎包装 summarize；动态读取开关。
 * @param {{ctx: any, getLive: () => any, dataDirOf: () => string, warn: (message: string) => void, runProgressSummaryImpl?: Function, buildDocument?: Function, precompact?: any, precompactTick?: Function}} deps - 依赖。
 * @returns {{sync: () => number, restore: () => void, count: () => number, dispose: () => void}} 控制句柄。
 */
export function installCompactionOverride({ ctx, getLive, dataDirOf, warn, runProgressSummaryImpl, buildDocument, precompact, precompactTick }) {
  /** @type {Map<any, any>} */
  const patched = new Map()
  let tokenMeterRef
  let warnedNoEngine = false
  const warnNoEngineOnce = (message) => {
    if (warnedNoEngine) return
    warnedNoEngine = true
    warn(message)
  }

  function getTokenMeter() {
    if (tokenMeterRef !== undefined && typeof tokenMeterRef.estimateMessage === 'function') return tokenMeterRef
    try {
      const candidate = ctx.get?.('tokenMeter')
      if (candidate !== undefined && typeof candidate.estimateMessage === 'function') tokenMeterRef = candidate
    } catch { /* 不可用 */ }
    return typeof tokenMeterRef?.estimateMessage === 'function' ? tokenMeterRef : undefined
  }

  function readLiveConfig() {
    try { return getLive?.() ?? {} } catch { return {} }
  }

  function readContextWindow(session) {
    try {
      const tm = getTokenMeter()
      const pressure = tm?.contextPressure?.(session)
      if (pressure && Number.isFinite(pressure.contextWindow) && pressure.contextWindow > 0) return pressure.contextWindow
    } catch { /* 不可用则走未封顶默认 */ }
    return undefined
  }

  async function runKernel(args) {
    if (typeof runProgressSummaryImpl === 'function') return runProgressSummaryImpl(args)
    const hostMod = await import('./compaction-host.mjs')
    return hostMod.runProgressSummary(args)
  }

  // 自动工具裁剪由 autoPruneToolResults 独立控制（默认 true，仅显式 false 关闭），与 compactReplaceNative 解耦；
  // keepRecent 取活配置 toolPruneKeepRecent（默认 25，由 pruneOldToolResults 统一校验回退）。
  function pruneAfterCompaction(engine, session) {
    const live = readLiveConfig()
    if (live.autoPruneToolResults === false) return
    if (session === undefined || session === null) return
    let meter
    try { meter = engine?.ctx?.get?.('tokenMeter') ?? getTokenMeter() } catch { meter = getTokenMeter() }
    try {
      const result = pruneOldToolResults({
        session, tokenMeter: meter,
        keepRecent: live.toolPruneKeepRecent,
        keepTokens: live.toolPruneKeepTokens,
        minPruneTokens: live.toolPruneMinPruneTokens,
        modelContextWindow: readContextWindow(session),
        warn,
      })
      if (result.pruned > 0) warn(`kt-rewind: cleared ${result.pruned} old tool outputs (${result.charsRemoved} chars) after compaction`)
    } catch (error) {
      warn(`kt-rewind: post-compaction tool prune failed: ${error && typeof error.message === 'string' ? error.message : String(error)}`)
    }
  }

  function wrapCompactionMethod(engine, methodName, methodPatches) {
    const original = engine[methodName]
    if (typeof original !== 'function') return
    const hadOwn = Object.prototype.hasOwnProperty.call(engine, methodName)
    const wrapped = async function (...args) {
      const result = await original.apply(this, args)
      if (!(methodName === 'compactNow' && result === null)) {
        let session
        for (const arg of args) {
          if (arg !== null && typeof arg === 'object' && arg.session !== undefined) { session = arg.session; break }
        }
        pruneAfterCompaction(this, session)
      }
      return result
    }
    engine[methodName] = wrapped
    methodPatches.push({ methodName, original, wrapped, hadOwn })
  }

  function sync() {
    for (const engine of discoverCompactionEngines(ctx, warnNoEngineOnce)) {
      if (patched.has(engine) || engine[PATCH_MARK] !== undefined) continue
      if (tokenMeterRef === undefined) {
        try {
          const meter = engine?.ctx?.get?.('tokenMeter')
          if (meter !== undefined && typeof meter.estimateMessage === 'function') tokenMeterRef = meter
        } catch { /* tokenMeter 需由引擎上下文注入；不可读时留待后续 */ }
      }
      const hadOwn = Object.prototype.hasOwnProperty.call(engine, 'summarize')
      const original = engine.summarize
      if (typeof original !== 'function') continue
      const wrapper = async function (input, agent, signal) {
        if (readLiveConfig().compactReplaceNative === true) {
          const session = agent?.session
          const shadowedSeqs = resolveShadowedSeqsFromInput(session, input)
          if (shadowedSeqs && shadowedSeqs.length > 0) {
            const live = readLiveConfig()
            const sessionId = String(session.id)
            try {
              let progressMarkdown = ''
              let meta = {}
              if (live.precompactBackground !== false && precompact) {
                const draft = await precompact.takeMatching({ sessionId, shadowedSeqs, timeoutMs: 90_000 })
                if (draft && typeof draft.markdown === 'string' && draft.markdown.trim() !== '') {
                  progressMarkdown = draft.markdown
                  meta = draft
                }
              }
              if (!progressMarkdown) {
                const summaryRes = await runKernel({
                  ctx,
                  dataDir: dataDirOf(),
                  sessionId,
                  events: session.snapshotEvents(),
                  plan: { shadowedSeqs, turnSplit: null },
                  focus: '',
                  timeoutMs: 180_000,
                  batchTokens: live.compactSummaryBatchTokens,
                  modelContextWindow: readContextWindow(session),
                  signal,
                  warn,
                })
                if (summaryRes?.ok !== true || typeof summaryRes.markdown !== 'string' || summaryRes.markdown.trim() === '') {
                  const errText = String(summaryRes?.error ?? '进度摘要为空')
                  if (/max-tokens|截断/u.test(errText)) {
                    const err = new Error(`guide 压缩摘要未完整生成：${errText}`)
                    err.noFallback = true
                    throw err
                  }
                  throw new Error(errText)
                }
                progressMarkdown = summaryRes.markdown
                meta = summaryRes
              }
              const finalText = typeof buildDocument === 'function'
                ? await buildDocument({ session, progressMarkdown, focus: '', enginePath: true })
                : progressMarkdown
              // 注意宿主 frameSummary 会自行包裹 <compacted-summary>，这里只返回正文不重复套标签。
              precompact?.noteCompactionSucceeded?.(sessionId)
              return {
                summary: [{ type: 'text', text: finalText }],
                rawOutput: [{ type: 'text', text: progressMarkdown }],
                llmStreamCall: true,
                ...(meta.provider ? { provider: meta.provider } : {}),
                ...(meta.model ? { model: meta.model } : {}),
                maxTokens: meta.maxTokens ?? SAFE_SUMMARY_MAX_TOKENS,
                ...(meta.usage ? { usage: meta.usage } : {}),
              }
            } catch (error) {
              if (signal?.aborted === true || error?.name === 'AbortError') throw error
              if (error?.noFallback === true) throw error
              warn(`kt-rewind: 共享摘要内核未产出结果，交回原生压缩: ${error && typeof error.message === 'string' ? error.message : String(error)}`)
            }
          } else {
            warn('kt-rewind: 未能将宿主压缩输入映射到当前 surface 区间，交回原生压缩')
          }
        }
        return original.call(this, input, agent, signal)
      }
      // 触发阈值控制：把实例的 config 属性换成动态 getter（原配置对象冻结不动），
      // 百分比 > 0 时返回调整后的副本（thresholdRatio/headroomTokens/retainRatio）；0 时返回原配置。
      let baseConfig = engine.config
      let configCache = { percent: 0, config: baseConfig }
      const readAdjustedConfig = () => {
        const percent = effectiveThresholdPercent(getLive().compactThresholdPercent)
        if (percent <= 0) return baseConfig
        if (configCache.percent !== percent || configCache.base !== baseConfig) {
          configCache = { percent, base: baseConfig, config: buildThresholdAdjustedConfig(baseConfig, percent) }
        }
        return configCache.config
      }
      const configDescriptor = Object.getOwnPropertyDescriptor(engine, 'config')
      let configOverridden = false
      try {
        Object.defineProperty(engine, 'config', {
          configurable: true,
          enumerable: true,
          get: readAdjustedConfig,
          set(value) { baseConfig = value },
        })
        configOverridden = true
      } catch (error) {
        warn(`kt-rewind: wrap compaction config failed: ${error && typeof error.message === 'string' ? error.message : String(error)}`)
      }
      const methodPatches = []
      try {
        engine.summarize = wrapper
        engine[PATCH_MARK] = wrapper
        wrapCompactionMethod(engine, 'compactRegion', methodPatches)
        wrapCompactionMethod(engine, 'compactNow', methodPatches)
        patched.set(engine, { original, wrapper, hadOwn, configDescriptor, configOverridden, methodPatches })
      } catch (error) {
        try {
          if (engine.summarize === wrapper) {
            if (hadOwn) engine.summarize = original
            else delete engine.summarize
          }
          if (engine[PATCH_MARK] === wrapper) delete engine[PATCH_MARK]
        } catch { /* noop */ }
        for (const patch of methodPatches) {
          try {
            if (engine[patch.methodName] === patch.wrapped) {
              if (patch.hadOwn) engine[patch.methodName] = patch.original
              else delete engine[patch.methodName]
            }
          } catch { /* noop */ }
        }
        if (configOverridden) {
          try {
            if (configDescriptor !== undefined) Object.defineProperty(engine, 'config', configDescriptor)
            else delete engine.config
          } catch { /* noop */ }
        }
        warn(`kt-rewind: wrap compaction engine failed: ${error && typeof error.message === 'string' ? error.message : String(error)}`)
      }
    }
    return patched.size
  }

  function restore() {
    for (const [engine, entry] of patched) {
      try {
        if (engine[PATCH_MARK] === entry.wrapper) {
          if (entry.hadOwn) engine.summarize = entry.original
          else delete engine.summarize
          if (entry.configOverridden) {
            if (entry.configDescriptor !== undefined) Object.defineProperty(engine, 'config', entry.configDescriptor)
            else delete engine.config
          }
          for (const patch of entry.methodPatches ?? []) {
            try {
              if (engine[patch.methodName] === patch.wrapped) {
                if (patch.hadOwn) engine[patch.methodName] = patch.original
                else delete engine[patch.methodName]
              }
            } catch { /* noop */ }
          }
          delete engine[PATCH_MARK]
        }
      } catch {
        // 引擎可能已销毁；忽略恢复失败
      }
    }
    patched.clear()
  }

  sync()
  let scheduledSyncs = 0
  const scheduledSync = () => {
    sync()
    scheduledSyncs += 1
    if (scheduledSyncs >= 3 && patched.size === 0) warnNoEngineOnce('kt-rewind: 未发现压缩引擎，接管未生效')
  }
  const timers = [
    setTimeout(scheduledSync, 0),
    setTimeout(scheduledSync, 500),
    setTimeout(scheduledSync, 2500),
  ]
  for (const timer of timers) timer.unref?.()
  // preset 引擎可能懒挂载（新开会话/预设重建在 2.5s 之后），15s 周期兜底补挂未接管实例；dispose 时一并清理。
  const interval = setInterval(() => {
    try { sync() } catch { /* noop */ }
  }, 15000)
  interval.unref?.()
  let disposeService
  try {
    disposeService = ctx.on('internal/service', (name) => {
      if (name === 'compaction') sync()
    }, { global: true })
  } catch {
    disposeService = undefined
  }
  let disposePreStep
  try {
    disposePreStep = ctx.on('agent/pre-step', async (payload, next) => {
      try {
        const session = payload?.agent?.session
        const meter = getTokenMeter()
        // 与替代原生压缩开关解耦：只要未显式设 autoPruneToolResults: false 就在步前裁剪（协作工具豁免）。
        const live = readLiveConfig()
        if (live.autoPruneToolResults !== false && session !== undefined && session !== null) {
          const result = pruneOldToolResults({
            session, tokenMeter: meter,
            keepRecent: live.toolPruneKeepRecent,
            keepTokens: live.toolPruneKeepTokens,
            minPruneTokens: live.toolPruneMinPruneTokens,
            modelContextWindow: readContextWindow(session),
            warn,
          })
          if (result.pruned > 0) warn(`kt-rewind: cleared ${result.pruned} old tool outputs (${result.charsRemoved} chars) before step`)
        }
      } catch (error) {
        warn(`kt-rewind: pre-step tool prune failed: ${error && typeof error.message === 'string' ? error.message : String(error)}`)
      }
      try { precompactTick?.(payload?.agent) } catch { /* 预写后台草稿绝不阻塞主对话 */ }
      return typeof next === 'function' ? next() : undefined
    }, { prepend: true })
  } catch {
    disposePreStep = undefined
  }
  let disposed = false
  const dispose = () => {
    if (disposed) return
    disposed = true
    for (const timer of timers) clearTimeout(timer)
    clearInterval(interval)
    try { disposeService?.() } catch { /* noop */ }
    try { disposePreStep?.() } catch { /* noop */ }
    restore()
  }
  try {
    ctx.effect?.(() => dispose, 'kt-rewind.compaction.override')
  } catch {
    // 测试/精简上下文没有 effect：调用方仍可手动 dispose
  }
  return { sync, restore, count: () => patched.size, dispose, getTokenMeter }
}
