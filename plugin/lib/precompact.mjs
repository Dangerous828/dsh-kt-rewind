// lib/precompact.mjs — 自动压缩后台预写草稿管理（纯内存，不写会话事件/日志/归档）。
//
// 安全不变量：
// 1. 任何修改历史/可见上下文的动作调用 invalidate() 后，旧 epoch 的在跑结果和草稿一律作废；
// 2. 回退/删除/撤销类修改将 cooldown 置 true，直到下一次现场压缩成功 noteCompactionSucceeded() 才恢复；
// 3. takeMatching() 只在草稿的 shadowedSeqs 与调用方待压缩区间逐元素完全一致时交出；
// 4. 管理器内所有 Promise 链都被接住，绝不向外抛未处理拒绝。

/**
 * 判断两个 seq 数组是否逐元素完全一致。
 */
export function sameSeqList(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false
  return true
}

function withTimeout(promise, timeoutMs) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return promise
  let timer
  const timeout = new Promise(resolve => {
    timer = setTimeout(() => resolve({ ok: false, timeout: true }), timeoutMs)
    timer.unref?.()
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

/**
 * 创建后台预写草稿管理器。
 * @param {{
 *   getLive: () => Record<string, any>,
 *   generate: (args: { sessionId: string, signal: AbortSignal, shadowedSeqs: number[], batchTokens: number, modelContextWindow?: number }) => Promise<{ ok: true, markdown: string, provider?: string, model?: string } | { ok: false, error?: string }>,
 *   warn?: (message: string) => void,
 *   leadTokens?: number,
 *   maxConsecutiveFailures?: number,
 * }} deps - 依赖。
 */
export function createPrecompactManager({ getLive, generate, leadTokens = 60_000, maxConsecutiveFailures = 2 }) {
  /** @type {Map<string, { epoch: number, cooldown: boolean, failCount: number, runSeq: number, draft: any, inflight: any }>} */
  const states = new Map()

  function stateOf(sessionId) {
    const key = String(sessionId)
    let s = states.get(key)
    if (!s) {
      s = { epoch: 1, cooldown: false, failCount: 0, runSeq: 0, draft: null, inflight: null }
      states.set(key, s)
    }
    return s
  }

  function liveConfig() {
    try { return getLive?.() ?? {} } catch { return {} }
  }

  /**
   * 作废当前会话所有预写草稿与在跑任务。rewind=true（回退/删除/撤销）时进入冷静期直到下次现场压缩成功。
   */
  function invalidate(sessionId, { rewind = false, reason = 'history changed' } = {}) {
    const s = stateOf(sessionId)
    s.epoch += 1
    s.failCount = 0
    if (rewind) s.cooldown = true
    if (s.inflight) {
      try { s.inflight.controller.abort(new Error(`precompact invalidated: ${reason}`)) } catch { /* noop */ }
      s.inflight = null
    }
    s.draft = null
  }

  /** 压缩开始前的同步清理（递增 epoch、取消旧预写，不置回退冷静期）。 */
  function noteCompactionStarted(sessionId) {
    invalidate(sessionId, { rewind: false, reason: 'compaction started' })
  }

  /** 现场压缩（非预写草稿）成功完成后恢复后台预写资格。 */
  function noteCompactionSucceeded(sessionId) {
    const s = stateOf(sessionId)
    if (s.inflight) {
      try { s.inflight.controller.abort(new Error('compaction succeeded')) } catch { /* noop */ }
      s.inflight = null
    }
    s.epoch += 1
    s.cooldown = false
    s.failCount = 0
    s.draft = null
  }

  function status(sessionId) {
    const s = stateOf(sessionId)
    return { epoch: s.epoch, cooldown: s.cooldown, failCount: s.failCount, hasDraft: Boolean(s.draft), inflight: Boolean(s.inflight) }
  }

  /** 非消费式读取同 epoch、非冷静期的草稿（供交接底稿预写参考，不删除草稿、不改状态）。 */
  function peek(sessionId) {
    const s = states.get(String(sessionId))
    if (!s || s.cooldown || !s.draft || s.draft.epoch !== s.epoch) return null
    return {
      markdown: s.draft.markdown,
      shadowedSeqs: [...s.draft.shadowedSeqs],
      createdAt: s.draft.createdAt,
      provider: s.draft.provider,
      model: s.draft.model,
    }
  }

  /**
   * 满足条件时在后台启动一次预写（立即返回，不阻塞主对话）。
   */
  function maybeStart({ sessionId, contextTokens, triggerTokens, modelContextWindow, batchTokens = 80_000, shadowedSeqs, modelKey }) {
    const live = liveConfig()
    if (live.precompactBackground === false || live.compactReplaceNative !== true) return { started: false, reason: 'disabled' }
    const s = stateOf(sessionId)
    if (s.cooldown) return { started: false, reason: 'cooldown' }
    if (s.failCount >= maxConsecutiveFailures) return { started: false, reason: 'max-failures' }
    if (!Array.isArray(shadowedSeqs) || shadowedSeqs.length < 2) return { started: false, reason: 'empty-range' }
    if (!Number.isFinite(triggerTokens) || triggerTokens <= 0 || !Number.isFinite(contextTokens)) return { started: false, reason: 'no-pressure' }
    if (contextTokens < triggerTokens - leadTokens) return { started: false, reason: 'below-lead' }

    if (s.inflight) {
      if (s.inflight.epoch === s.epoch && sameSeqList(s.inflight.shadowedSeqs, shadowedSeqs)) return { started: false, reason: 'already-running' }
      try { s.inflight.controller.abort(new Error('superseded by newer precompact')) } catch { /* noop */ }
      s.inflight = null
    }
    if (s.draft && s.draft.epoch === s.epoch && sameSeqList(s.draft.shadowedSeqs, shadowedSeqs)) {
      return { started: false, reason: 'already-ready' }
    }

    const controller = new AbortController()
    const epochAtStart = s.epoch
    const runId = ++s.runSeq
    const seqsCopy = [...shadowedSeqs]

    const promise = Promise.resolve()
      .then(() => generate({ sessionId: String(sessionId), signal: controller.signal, shadowedSeqs: [...seqsCopy], batchTokens, modelContextWindow }))
      .then(
        (res) => {
          if (controller.signal.aborted || s.epoch !== epochAtStart || s.inflight?.runId !== runId) {
            return { ok: false, discarded: true }
          }
          s.inflight = null
          if (res && res.ok === true && typeof res.markdown === 'string' && res.markdown.trim() !== '') {
            s.failCount = 0
            s.draft = { markdown: res.markdown, shadowedSeqs: [...seqsCopy], epoch: epochAtStart, modelKey, provider: res.provider, model: res.model, createdAt: Date.now() }
            return { ok: true, markdown: res.markdown }
          }
          s.failCount += 1
          return { ok: false, error: String(res?.error || 'empty precompact draft') }
        },
        (error) => {
          if (!controller.signal.aborted && s.epoch === epochAtStart && s.inflight?.runId === runId) {
            s.inflight = null
            s.failCount += 1
          }
          return { ok: false, error: String(error && error.message ? error.message : error) }
        },
      )

    s.inflight = { runId, epoch: epochAtStart, shadowedSeqs: [...seqsCopy], modelKey, controller, promise }
    return { started: true }
  }

  /**
   * 在真正压缩路径取草稿：只接受同 epoch、非冷静期、shadowedSeqs 逐元素一致的草稿（在跑的同区间任务可限时等待）。
   */
  async function takeMatching({ sessionId, shadowedSeqs, modelKey, timeoutMs = 120_000 }) {
    const s = stateOf(sessionId)
    if (s.cooldown) return null

    if (s.draft && s.draft.epoch === s.epoch && sameSeqList(s.draft.shadowedSeqs, shadowedSeqs) && (modelKey === undefined || s.draft.modelKey === modelKey)) {
      const d = s.draft
      s.draft = null
      return { markdown: d.markdown, provider: d.provider, model: d.model, fromDraft: true }
    }

    if (s.inflight && s.inflight.epoch === s.epoch && sameSeqList(s.inflight.shadowedSeqs, shadowedSeqs) && (modelKey === undefined || s.inflight.modelKey === modelKey)) {
      const inflight = s.inflight
      const res = await withTimeout(inflight.promise, timeoutMs)
      if (s.cooldown || s.epoch !== inflight.epoch || controllerAborted(inflight)) return null
      if (s.draft && s.draft.epoch === s.epoch && sameSeqList(s.draft.shadowedSeqs, shadowedSeqs)) {
        const d = s.draft
        s.draft = null
        return { markdown: d.markdown, provider: d.provider, model: d.model, fromDraft: true }
      }
      if (res && res.ok === true && typeof res.markdown === 'string' && res.markdown.trim() !== '') {
        return { markdown: res.markdown, fromDraft: true }
      }
    }
    return null
  }

  function controllerAborted(inflight) {
    return inflight.controller?.signal?.aborted === true
  }

  function dispose() {
    for (const [, s] of states) {
      if (s.inflight) {
        try { s.inflight.controller.abort(new Error('precompact disposed')) } catch { /* noop */ }
      }
    }
    states.clear()
  }

  return { maybeStart, takeMatching, peek, invalidate, noteCompactionStarted, noteCompactionSucceeded, status, dispose }
}
