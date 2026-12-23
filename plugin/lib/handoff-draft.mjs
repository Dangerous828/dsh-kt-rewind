// lib/handoff-draft.mjs — 交接底稿后台预写与缓存管理（纯 JS，零 DSH/Node 依赖）。
//
// 安全不变量：
// 1. invalidate / dispose 递增 epoch 并中止在跑流，旧 epoch 或已 abort 的结果一律不写入 ready；
// 2. 所有内部 Promise 链都接住成功与失败，绝不产生未处理拒绝；
// 3. 草稿按 surface key 精确匹配且 peek 非消费式，可重复命中直到 surface 变化。

/**
 * 对当前可见 surface seq 数组做快速稳定哈希（FNV-1a 32bit，输入含长度与分隔符）。
 * @param {readonly number[]} seqs - 当前 surface 的 seq 列表。
 * @returns {string} 短 key。
 */
export function keyForSurfaceSeqs(seqs) {
  const list = Array.isArray(seqs) ? seqs : []
  const input = `${list.length}:${list.join(',')}`
  let hash = 0x811c9dc5
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return `${list.length.toString(36)}-${(hash >>> 0).toString(36)}`
}

/**
 * 创建交接底稿管理器。
 * @param {{
 *   getLive?: () => Record<string, any>,
 *   warn?: (message: string) => void,
 *   maxEntries?: number,
 *   maxBackgroundInflight?: number,
 *   maxConsecutiveFailures?: number,
 *   now?: () => number,
 * }} [deps] - 依赖与限制。
 */
export function createHandoffDraftManager({
  getLive,
  warn,
  maxEntries = 16,
  maxBackgroundInflight = 2,
  maxConsecutiveFailures = 2,
  now = () => Date.now(),
} = {}) {
  /** @type {Map<string, { epoch: number, ready: any, inflight: any, failCount: number }>} */
  const states = new Map()
  let disposed = false

  function prune() {
    while (states.size > maxEntries) {
      const oldestKey = states.keys().next().value
      const oldest = states.get(oldestKey)
      if (oldest?.inflight) {
        try { oldest.inflight.controller.abort(new Error('handoff draft evicted')) } catch { /* noop */ }
      }
      states.delete(oldestKey)
    }
  }

  function stateOf(sessionId) {
    const id = String(sessionId ?? '')
    let s = states.get(id)
    if (s) {
      states.delete(id)
      states.set(id, s)
      return s
    }
    s = { epoch: 1, ready: null, inflight: null, failCount: 0 }
    states.set(id, s)
    prune()
    return s
  }

  function status(sessionId, key) {
    const s = states.get(String(sessionId ?? ''))
    if (!s) return 'idle'
    if (s.ready && s.ready.key === key) return 'ready'
    if (s.inflight && s.inflight.key === key) return 'preparing'
    return 'idle'
  }

  function peek(sessionId, key) {
    const s = states.get(String(sessionId ?? ''))
    if (!s || !s.ready || s.ready.key !== key) return null
    return { markdown: s.ready.markdown, createdAt: s.ready.createdAt }
  }

  /** 冷会话无 live surface 时的兜底状态查询（按该 session 当前持有/在跑的 key）。 */
  function sessionStatus(sessionId) {
    const s = states.get(String(sessionId ?? ''))
    if (!s) return { status: 'idle' }
    if (s.inflight) return { status: 'preparing' }
    if (s.ready) return { status: 'ready', createdAt: s.ready.createdAt }
    return { status: 'idle' }
  }

  function ensure({ sessionId, key, generate, background = false, switchKey = 'handoffPrebuild'}) {
    if (disposed) return { started: false, status: 'idle', reason: 'disposed' }
    const s = stateOf(sessionId)
    if (s.ready && s.ready.key === key) return { started: false, status: 'ready' }
    if (s.inflight && s.inflight.key === key) return { started: false, status: 'preparing' }

    if (background) {
      let live
      try { live = typeof getLive === 'function' ? getLive() : undefined } catch { live = undefined }
      if (switchKey === 'handoffDialogPrebuild' ? live?.handoffDialogPrebuild !== true : live?.handoffPrebuild === false) return { started: false, status: status(sessionId, key), reason: 'disabled' }
      if (s.failCount >= maxConsecutiveFailures) return { started: false, status: status(sessionId, key), reason: 'max-failures' }
      let bgInflight = 0
      for (const item of states.values()) {
        if (item.inflight?.background) bgInflight += 1
      }
      if (bgInflight >= maxBackgroundInflight) return { started: false, status: status(sessionId, key), reason: 'busy' }
    }

    if (s.inflight) {
      try { s.inflight.controller.abort(new Error('superseded by newer handoff draft')) } catch { /* noop */ }
      s.inflight = null
    }

    const controller = new AbortController()
    const epochAtStart = s.epoch
    const record = { key, background: Boolean(background), controller, promise: null }

    const promise = Promise.resolve()
      .then(() => generate(controller.signal))
      .then(
        (res) => {
          const normalized = typeof res === 'string' ? { ok: true, markdown: res } : res
          if (controller.signal.aborted || s.epoch !== epochAtStart || s.inflight !== record) {
            return { ok: false, error: '交接底稿生成已作废或中止' }
          }
          s.inflight = null
          if (normalized && normalized.ok === true && typeof normalized.markdown === 'string' && normalized.markdown.trim() !== '') {
            s.failCount = 0
            s.ready = { key, markdown: normalized.markdown, createdAt: now() }
            return { ok: true, markdown: normalized.markdown }
          }
          s.failCount += 1
          return { ok: false, error: String(normalized?.error || '交接底稿为空') }
        },
        (error) => {
          if (!controller.signal.aborted && s.epoch === epochAtStart && s.inflight === record) {
            s.inflight = null
            s.failCount += 1
          }
          return { ok: false, error: String(error?.message || error || '交接底稿生成失败') }
        },
      )
      .catch((error) => {
        try { warn?.(`handoff draft internal error: ${String(error?.message || error)}`) } catch { /* noop */ }
        return { ok: false, error: String(error?.message || error || '交接底稿内部错误') }
      })

    record.promise = promise
    s.inflight = record
    return { started: true, status: 'preparing' }
  }

  async function ensureAndWait({ sessionId, key, generate, waitMs = 55_000 }) {
    const hit = peek(sessionId, key)
    if (hit) return { ok: true, markdown: hit.markdown, fromDraft: true }

    ensure({ sessionId, key, generate, background: false })
    const s = states.get(String(sessionId ?? ''))
    const inflight = s?.inflight
    if (!inflight || inflight.key !== key || !inflight.promise) {
      const after = peek(sessionId, key)
      if (after) return { ok: true, markdown: after.markdown, fromDraft: true }
      return { ok: false, error: '交接底稿生成未能启动' }
    }

    let timer
    const timeout = new Promise(resolve => {
      timer = setTimeout(() => resolve({ ok: false, timeout: true, error: '预写摘要超时' }), waitMs)
      timer.unref?.()
    })
    try {
      const res = await Promise.race([inflight.promise, timeout])
      if (res?.timeout === true) return { ok: false, timeout: true, error: res.error }
      if (res?.ok === true && typeof res.markdown === 'string') {
        return { ok: true, markdown: res.markdown, fromDraft: true }
      }
      return { ok: false, error: String(res?.error || '交接底稿生成失败') }
    } finally {
      clearTimeout(timer)
    }
  }

  function invalidate(sessionId) {
    const s = stateOf(sessionId)
    s.epoch += 1
    s.failCount = 0
    s.ready = null
    if (s.inflight) {
      try { s.inflight.controller.abort(new Error('handoff draft invalidated')) } catch { /* noop */ }
      s.inflight = null
    }
  }

  function dispose() {
    if (disposed) return
    disposed = true
    for (const s of states.values()) {
      s.epoch += 1
      if (s.inflight) {
        try { s.inflight.controller.abort(new Error('handoff draft disposed')) } catch { /* noop */ }
      }
    }
    states.clear()
  }

  return { status, peek, sessionStatus, ensure, ensureAndWait, invalidate, dispose }
}
