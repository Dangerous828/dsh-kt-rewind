// lib/compaction-engine.mjs — 接管宿主原生压缩（BasicCompactionEngine）的 summarize 钩子。
//
// 宿主 dsh-compaction-basic 公开说明：`summarize()` 是唯一的子类定制钩子，压力/保留/锁/
// 区域事务/token 计量仍由原生引擎负责。插件不替换引擎、不改宿主文件：启动后在已加载的
// 压缩引擎实例上包装 summarize；开关（compactReplaceNative）打开时用压缩指南文档生成摘要，
// 关闭时原样调用原生 summarize。原生自动压缩、溢出恢复与 /compact 都走这个钩子。

import { summarizeEngineWithGuide } from './compaction-host.mjs'
import { pruneOldToolResults } from './tool-prune.mjs'

const PATCH_MARK = Symbol.for('dsh-kt-rewind.compaction-engine-patch')

/**
 * 枚举当前 Cordis 注册表里所有压缩引擎实例（覆盖各 agent preset / 隔离作用域）。
 * @param {any} ctx - 插件上下文。
 * @returns {any[]} 去重后的引擎实例。
 */
export function discoverCompactionEngines(ctx) {
  const found = []
  const seen = new Set()
  try {
    const registry = ctx?.registry
    if (!registry || typeof registry.values !== 'function') return found
    for (const runtime of registry.values()) {
      const fibers = runtime?.fibers
      if (!fibers) continue
      for (const fiber of fibers) {
        let engine
        try { engine = fiber?.ctx?.get?.('compaction') } catch { engine = undefined }
        if (!engine || seen.has(engine)) continue
        if (typeof engine.summarize !== 'function') continue
        seen.add(engine)
        found.push(engine)
      }
    }
  } catch {
    // 注册表不可枚举时安静降级：不接管，原压缩继续工作
  }
  return found
}

/**
 * 读取合法的压缩触发阈值百分比（1–99 的整数；0/其他视为不使用本插件控制，走宿主原生阈值）。
 * @param {unknown} value - 配置值。
 * @returns {number} 0 或 1–99。
 */
export function effectiveThresholdPercent(value) {
  const n = typeof value === 'number' ? value : Number(value)
  return Number.isInteger(n) && n >= 1 && n <= 99 ? n : 0
}

/** 摘要输出安全上限：调阈值时绝不能把摘要请求本身撑爆上下文。 */
export const SAFE_SUMMARY_MAX_TOKENS = 8192
/** 压缩余量：给摘要调用预留 输出上限(8192) + 指南/指令文本(~4096) 的空间。 */
export const SAFE_COMPACTION_HEADROOM_TOKENS = 12288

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
 * @param {{ctx: any, getLive: () => any, dataDirOf: () => string, warn: (message: string) => void}} deps - 依赖。
 * @returns {{sync: () => number, restore: () => void, count: () => number, dispose: () => void}} 控制句柄。
 */
export function installCompactionOverride({ ctx, getLive, dataDirOf, warn }) {
  /** @type {Map<any, any>} */
  const patched = new Map()
  let tokenMeterRef

  function getTokenMeter() {
    if (tokenMeterRef !== undefined && typeof tokenMeterRef.estimateMessage === 'function') return tokenMeterRef
    try {
      const candidate = ctx.get?.('tokenMeter')
      if (candidate !== undefined && typeof candidate.estimateMessage === 'function') tokenMeterRef = candidate
    } catch { /* 不可用 */ }
    return typeof tokenMeterRef?.estimateMessage === 'function' ? tokenMeterRef : undefined
  }

  function pruneAfterCompaction(engine, session) {
    if (getLive().compactReplaceNative !== true) return
    if (session === undefined || session === null) return
    let meter
    try { meter = engine?.ctx?.get?.('tokenMeter') ?? getTokenMeter() } catch { meter = getTokenMeter() }
    if (meter === undefined) return
    try {
      const result = pruneOldToolResults({ session, tokenMeter: meter, force: true, warn })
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
    for (const engine of discoverCompactionEngines(ctx)) {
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
        if (getLive().compactReplaceNative === true) {
          try {
            const guided = await summarizeEngineWithGuide({
              ctx,
              engine: this,
              input,
              agent,
              signal,
              dataDir: dataDirOf(),
              warn,
            })
            if (guided.ok) return guided.result
            warn(`kt-rewind: guided compaction unavailable, using native summarizer: ${guided.error}`)
          } catch (error) {
            if (signal?.aborted === true) throw error
            warn(`kt-rewind: guided compaction failed, falling back to native summarizer: ${error && typeof error.message === 'string' ? error.message : String(error)}`)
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
  const timers = [
    setTimeout(() => { sync() }, 0),
    setTimeout(() => { sync() }, 500),
    setTimeout(() => { sync() }, 2500),
  ]
  for (const timer of timers) timer.unref?.()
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
        if (getLive().compactReplaceNative === true && session !== undefined && session !== null && meter !== undefined) {
          const result = pruneOldToolResults({ session, tokenMeter: meter, force: false, warn })
          if (result.pruned > 0) warn(`kt-rewind: cleared ${result.pruned} old tool outputs (${result.charsRemoved} chars) before step`)
        }
      } catch (error) {
        warn(`kt-rewind: pre-step tool prune failed: ${error && typeof error.message === 'string' ? error.message : String(error)}`)
      }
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
