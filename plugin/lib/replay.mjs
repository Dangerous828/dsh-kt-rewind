// lib/replay.mjs — undo 的结构化重放规划（纯函数，零依赖）。
//
// 归档里保存的是被 replace 遮蔽的 surface 节点事件（user/message、assistant/message、
// tool/result、system/message 等）。直接把归档事件原样 append 回去会破坏日志的
// 轮次/步骤不变量（assistant/message 必须处于打开的 turn/step、tool/result 必须有
// 已声明的工具生命周期、turn 编号必须严格递增），持久化层在重载时会把这样的日志
// 判为 corrupt。因此撤销必须把归档消息重放进一个结构完整的新 turn：
//   turn/start(N) → step/start(1) → 消息… → step/end → turn/end
// - assistant/message 保留原 message/usage/stream（嵌入流与内容必须自洽），只改
//   turn/step；其 tool-call 块按顺序补出 tool/call，再配归档的 tool/result。
// - 工具调用没有配套结果的 assistant 消息降级为一条 user/message 文本摘要，
//   避免留下未解析的工具生命周期。
// - 宿主注入的 user/message（source.kind !== 'user'）不重放（每轮会重新注入）。
// - 新 turn 号 = 日志里已有 turn/start 的最大 turn + 1。

import { randomUUID } from 'node:crypto'
import { COMPACT_SOURCE_KIND } from './constants.mjs'

/**
 * @typedef {object} ReplayEvent
 * @property {string} type
 * @property {object} data
 * @property {Record<string, any>} opts
 */

/**
 * 规划 undo 的结构化重放。
 * @param {readonly {type: string, seq: number, data?: any}[]} existingEvents - 当前会话完整事件日志（用于算下一个 turn 号与 base seq）。
 * @param {readonly {type: string, seq: number, data?: any}[]} archivedEvents - 归档的 surface 节点事件（按 seq 升序）。
 * @returns {{ok: true, turn: number, events: ReplayEvent[], restored: number, skipped: number, degraded: number} | {ok: false, error: string}} 重放计划。
 */
export function planUndoReplay(existingEvents, archivedEvents) {
  if (!Array.isArray(archivedEvents)) return { ok: false, error: '归档事件不是数组' }
  const archived = archivedEvents
    .filter(event => event !== null && typeof event === 'object' && typeof event.type === 'string' && typeof event.seq === 'number')
    .sort((a, b) => a.seq - b.seq)
  let maxTurn = 0
  for (const event of existingEvents ?? []) {
    if (event?.type === 'turn/start' && Number.isInteger(event.data?.turn) && event.data.turn > maxTurn) maxTurn = event.data.turn
  }
  const turn = maxTurn + 1
  /** @type {ReplayEvent[]} */
  const out = []
  let step = 0
  let stepOpen = false
  let restored = 0
  let skipped = 0
  let degraded = 0
  /** @type {Map<string, {name: string, arguments: string}>} 当前步骤里已声明、尚未有结果的工具调用 */
  let pending = new Map()

  const openTurn = () => { out.push({ type: 'turn/start', data: { turn }, opts: {} }) }
  const openStep = () => {
    step += 1
    stepOpen = true
    out.push({ type: 'step/start', data: { turn, step }, opts: {} })
  }
  const closeStep = () => {
    if (!stepOpen) return
    out.push({ type: 'step/end', data: { turn, step }, opts: {} })
    stepOpen = false
    pending = new Map()
  }
  const ensureStep = () => { if (!stepOpen) openStep() }
  /** @param {string} text */
  const pushUserText = (text) => {
    ensureStep()
    out.push({
      type: 'user/message',
      data: {
        id: randomUUID(),
        role: 'user',
        content: [{ type: 'text', text }],
        source: { kind: 'user' },
      },
      opts: { surfaceOp: 'append' },
    })
    restored += 1
  }
  /** @param {any} message */
  const textOfAssistant = (message) => {
    const blocks = Array.isArray(message?.content) ? message.content : []
    const parts = []
    for (const block of blocks) {
      if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text)
      else if (block?.type === 'tool-call') parts.push(`[调用工具 ${String(block.name ?? '')}：${String(block.arguments ?? '')}]`)
    }
    return parts.join('\n')
  }

  openTurn()
  for (let index = 0; index < archived.length; index += 1) {
    const event = archived[index]
    const data = event.data ?? {}
    if (event.type === 'user/message') {
      const sourceKind = data.source?.kind
      // 真实用户消息 + 旧压缩交接文档（本插件或宿主原生 compact-checkpoint）都要重放；
      // 其余宿主每轮重新注入的上下文消息跳过。
      const replayable = sourceKind === 'user' || sourceKind === COMPACT_SOURCE_KIND || sourceKind === 'compact-checkpoint'
      if (!replayable) { skipped += 1; continue }
      ensureStep()
      out.push({
        type: 'user/message',
        data: {
          id: randomUUID(),
          role: 'user',
          content: Array.isArray(data.content) ? data.content : [],
          source: { kind: 'user' },
        },
        opts: { surfaceOp: 'append' },
      })
      restored += 1
      continue
    }
    if (event.type === 'assistant/message') {
      const message = data.message
      if (message === null || typeof message !== 'object') { skipped += 1; continue }
      // 预看：这条 assistant 的工具调用是否都能在本段归档里找到对应 tool/result。
      const toolCalls = (Array.isArray(message.content) ? message.content : []).filter(block => block?.type === 'tool-call')
      /** @type {Map<string, any>} */
      const results = new Map()
      let lookahead = index + 1
      while (lookahead < archived.length) {
        const next = archived[lookahead]
        if (next.type === 'assistant/message' || next.type === 'user/message') break
        if (next.type === 'tool/result') {
          const callId = next.data?.message?.source?.callId ?? next.data?.message?.toolCallId
          if (typeof callId === 'string') results.set(callId, next)
        }
        lookahead += 1
      }
      const complete = toolCalls.every(block => results.has(block.id))
      if (!complete) {
        // 降级：把这条 assistant 消息（含工具调用摘要）转成一条 user 文本消息，跳过它未配对的工具结果。
        closeStep()
        pushUserText(textOfAssistant(message))
        degraded += 1
        continue
      }
      // 每条 assistant 消息独占一个 step（工具调用 + 结果在同一 step 内闭合）。
      closeStep()
      openStep()
      /** @type {Record<string, any>} */
      const assistantData = { ...data, turn, step, message }
      if (!Array.isArray(assistantData.stream)) assistantData.stream = []
      out.push({ type: 'assistant/message', data: assistantData, opts: { surfaceOp: 'append' } })
      for (const block of toolCalls) {
        out.push({
          type: 'tool/call',
          data: { turn, step, callId: block.id, name: block.name, arguments: block.arguments },
          opts: {},
        })
        pending.set(block.id, { name: block.name, arguments: block.arguments })
      }
      restored += 1
      // 紧随其后的 tool/result 节点在本 step 内重放。
      for (let after = index + 1; after < lookahead; after += 1) {
        const next = archived[after]
        if (next.type !== 'tool/result') continue
        const callId = next.data?.message?.source?.callId ?? next.data?.message?.toolCallId
        if (typeof callId !== 'string' || !pending.has(callId)) { skipped += 1; continue }
        out.push({
          type: 'tool/result',
          data: { ...next.data, turn, step },
          opts: { surfaceOp: 'append' },
        })
        pending.delete(callId)
        restored += 1
      }
      index = lookahead - 1
      continue
    }
    if (event.type === 'tool/result') {
      // 没有紧邻 assistant 的孤立 tool/result：跳过（无法构成合法工具生命周期）。
      skipped += 1
      continue
    }
    if (event.type === 'system/message') {
      if (data.message === null || typeof data.message !== 'object') { skipped += 1; continue }
      ensureStep()
      out.push({ type: 'system/message', data: { ...data, turn, step }, opts: { surfaceOp: 'append' } })
      restored += 1
      continue
    }
    skipped += 1
  }
  closeStep()
  out.push({ type: 'turn/end', data: { turn, reason: { kind: 'completed' } }, opts: {} })
  return { ok: true, turn, events: out, restored, skipped, degraded }
}
