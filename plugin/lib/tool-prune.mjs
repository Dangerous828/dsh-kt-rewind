// lib/tool-prune.mjs — 工具输出老化（参考用户给 Alma 提的 issue 与 Alma 0.4.1551 原生做法）。
//
// 问题不是单条工具输出太大，而是「调用次数 × 每份输出都完整留在上下文」：几百次小输出累积后
// 很快顶爆上下文，压缩保留的最近消息里仍然塞满旧工具输出。这里在压缩后（以及普通步骤前
// 工具输出总量超过阈值时）把旧工具输出替换成占位符：
//   - 始终保留最新 20 条工具输出完整；
//   - 更旧的、替换后确实更短的工具输出替换为一行占位符（带原 seq，可用 kt_recall 查原文；不设 600 下限，500 字小输出也会清）；
//   - 不删除原始事件：追加 replace（tool/result）并紧邻 compaction/prune 影子价格事件；
//   - 压缩后强制清理（force=true），普通步骤只在总工具输出字符 > 300000 时触发。
// 只处理 role=tool 的 tool/result surface 节点，不动用户/助手消息、工具调用配对与日志。

import { freezeMessage } from '@deepseek-ai/dsh-llm'

export const TOOL_OUTPUT_PRUNE_TRIGGER_CHARS = 300_000
export const TOOL_OUTPUT_PRUNE_KEEP_RECENT = 20

/**
 * 计算消息里所有 text 块的 Unicode 码点总长度（images 等非文本块不计）。
 * @param {unknown} content - 消息 content。
 * @returns {number} 字符数。
 */
export function textCharsOfContent(content) {
  if (typeof content === 'string') return Array.from(content).length
  if (!Array.isArray(content)) return 0
  let total = 0
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') total += Array.from(block.text).length
  }
  return total
}

/**
 * 用占位符替换消息里的所有文本块（保留第一处位置与非文本块）；没有文本块返回 null。
 * @param {any} message - ToolResultMessage。
 * @param {string} placeholder - 占位文本。
 * @returns {{content: any[]} | null} 新内容。
 */
export function clearedToolContent(message, placeholder) {
  if (!Array.isArray(message?.content)) return null
  let inserted = false
  const content = []
  for (const block of message.content) {
    if (block && block.type === 'text' && typeof block.text === 'string') {
      if (!inserted) {
        content.push({ ...block, text: placeholder })
        inserted = true
      }
      continue
    }
    content.push(block)
  }
  return inserted ? { content } : null
}

/**
 * 清理过旧工具输出（surface replace；不改原事件/日志）。
 * @param {{session: any, tokenMeter: {estimateMessage: (message: any) => number}, force?: boolean, triggerChars?: number, keepRecent?: number, minChars?: number, warn?: (message: string) => void}} options - 参数。
 * @returns {{pruned: number, charsRemoved: number, totalBefore: number, totalAfter: number, skipped?: string}} 结果。
 */
export function pruneOldToolResults({ session, tokenMeter, force = false, triggerChars = TOOL_OUTPUT_PRUNE_TRIGGER_CHARS, keepRecent = TOOL_OUTPUT_PRUNE_KEEP_RECENT, warn }) {
  const empty = { pruned: 0, charsRemoved: 0, totalBefore: 0, totalAfter: 0 }
  if (!session || !Array.isArray(session.surface?.nodes) || typeof session.eventAt !== 'function' || typeof session.append !== 'function' || typeof session.deriveEventMessage !== 'function') {
    return { ...empty, skipped: 'session API 不可用' }
  }
  if (!tokenMeter || typeof tokenMeter.estimateMessage !== 'function') return { ...empty, skipped: 'tokenMeter 不可用' }
  const candidates = []
  for (const seq of session.surface.nodes) {
    const event = session.eventAt(seq)
    if (event?.type !== 'tool/result') continue
    let message
    try { message = session.deriveEventMessage(event) } catch { continue }
    if (!message || message.role !== 'tool') continue
    const chars = textCharsOfContent(message.content)
    candidates.push({ seq, event, message, chars })
  }
  const totalBefore = candidates.reduce((sum, item) => sum + item.chars, 0)
  if (!force && totalBefore <= triggerChars) return { ...empty, totalBefore, totalAfter: totalBefore }
  let totalAfter = totalBefore
  if (candidates.length <= keepRecent) return { ...empty, totalBefore, totalAfter }
  const cutoff = candidates.length - keepRecent
  let pruned = 0
  let charsRemoved = 0
  for (let index = 0; index < cutoff; index += 1) {
    const item = candidates[index]
    const placeholder = `[tool output cleared to save context: ${item.chars} chars; original at 〔seq:${item.seq}〕; use kt_recall to inspect]`
    // 不设固定 600 字符下限：几百次 500 字小输出才是累积元凶；只要求替换后确实更短。
    if (item.chars <= Array.from(placeholder).length) continue
    const cleared = clearedToolContent(item.message, placeholder)
    if (cleared === null) continue
    const message = freezeMessage({ ...item.message, content: cleared.content })
    try {
      session.append('compaction/prune', {
        shadowedRange: { start: item.seq, end: item.seq },
        shadowedSeqs: [item.seq],
        shadowedTokenCount: tokenMeter.estimateMessage(item.message),
      })
      session.append('tool/result', { ...item.event.data, message }, {
        surfaceOp: { op: 'replace', startSeq: item.seq, endSeq: item.seq },
        sourceEventSeqs: [item.seq],
      })
      const afterChars = Array.from(placeholder).length
      pruned += 1
      charsRemoved += item.chars - afterChars
      totalAfter -= item.chars - afterChars
    } catch (error) {
      warn?.(`kt-rewind: clear old tool output 〔seq:${item.seq}〕 failed: ${error && typeof error.message === 'string' ? error.message : String(error)}`)
    }
  }
  return { pruned, charsRemoved, totalBefore, totalAfter }
}
