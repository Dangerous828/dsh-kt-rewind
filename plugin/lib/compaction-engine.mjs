// lib/compaction-engine.mjs — 接管宿主原生压缩（BasicCompactionEngine）的 summarize 钩子。
//
// 宿主 dsh-compaction-basic 公开说明：`summarize()` 是唯一的子类定制钩子，压力/保留/锁/
// 区域事务/token 计量仍由原生引擎负责。插件不替换引擎、不改宿主文件：启动后在已加载的
// 压缩引擎实例上包装 summarize；开关（compactReplaceNative）打开时用压缩指南文档生成摘要，
// 关闭时原样调用原生 summarize。原生自动压缩、溢出恢复与 /compact 都走这个钩子。

import { summarizeEngineWithGuide } from './compaction-host.mjs'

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
        if (typeof engine.summarize !== 'function' || typeof engine.compactNow !== 'function') continue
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
 * 安装压缩接管：给所有当前及之后发现的压缩引擎包装 summarize；动态读取开关。
 * @param {{ctx: any, getLive: () => any, dataDirOf: () => string, warn: (message: string) => void}} deps - 依赖。
 * @returns {{sync: () => number, restore: () => void, count: () => number, dispose: () => void}} 控制句柄。
 */
export function installCompactionOverride({ ctx, getLive, dataDirOf, warn }) {
  /** @type {Map<any, {original: any, wrapper: any, hadOwn: boolean}>} */
  const patched = new Map()

  function sync() {
    for (const engine of discoverCompactionEngines(ctx)) {
      if (patched.has(engine) || engine[PATCH_MARK] !== undefined) continue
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
      try {
        engine.summarize = wrapper
        engine[PATCH_MARK] = wrapper
        patched.set(engine, { original, wrapper, hadOwn })
      } catch (error) {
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
          delete engine[PATCH_MARK]
        }
      } catch {
        // 引擎可能已销毁；忽略恢复失败
      }
    }
    patched.clear()
  }

  const first = sync()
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
  let disposed = false
  const dispose = () => {
    if (disposed) return
    disposed = true
    for (const timer of timers) clearTimeout(timer)
    try { disposeService?.() } catch { /* noop */ }
    restore()
  }
  try {
    ctx.effect?.(() => dispose, 'kt-rewind.compaction.override')
  } catch {
    // 测试/精简上下文没有 effect：调用方仍可手动 dispose
  }
  if (first === 0 && patched.size === 0) {
    // 可能晚于插件加载：不告警刷屏；定时器与 internal/service 会继续补齐
  }
  return { sync, restore, count: () => patched.size, dispose }
}
