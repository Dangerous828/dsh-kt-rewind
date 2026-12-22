// lib/compaction.mjs — 上下文压缩交接文档（纯函数：记录提取、压缩规划、证据检索）。
//
// 设计依据（调研结论）：
// - ACON（arXiv:2510.00615）：压缩器使用一份独立的压缩指南文档，明确必须保留的状态；
// - SCH（arXiv:2611.24357）：状态与证据分离——上下文只留紧凑语义状态文档，原始证据归档并按需取回；
// - DSH 原生 compaction-basic 的内置提示词固定，本模块提供插件自己的「指南文档 + 状态文档 + 证据检索」。

import { COMPACT_SOURCE_KIND, MARKER_SOURCE_KIND } from './constants.mjs'
import { redactSecrets, truncateChars } from './handoff.mjs'

/** 默认保留最近几轮用户对话原文不压缩。 */
export const COMPACT_KEEP_TURNS = 2
/** 传给压缩模型的最大输入字符数。 */
export const COMPACT_MAX_INPUT_CHARS = 60000
/** 写入上下文的状态文档前缀说明。 */
export const COMPACT_PREAMBLE = [
  '以下是通过 /kt-rewind compact 压缩生成的上下文交接文档（语义状态），取代此前已归档的对话。',
  '文档中的〔seq:N〕是原始事件序号；需要原始细节时请调用 kt_recall 工具（或人工运行 /kt-rewind recall <seq|关键词>）取回对应证据。',
  '请把它当作已确认的背景继续工作，不要向用户复述本文档。',
].join('\n')

/**
 * 从 ContentBlock[] 取纯文本（text / kind=text）。
 * @param {unknown} content - 内容块数组。
 * @returns {string} 文本。
 */
function textFromBlocks(content) {
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    const item = /** @type {{type?: unknown, kind?: unknown, text?: unknown}} */ (block)
    if ((item.type === 'text' || item.kind === 'text') && typeof item.text === 'string') parts.push(item.text)
  }
  return parts.join('\n').trim()
}

/**
 * 单个事件 → 证据文本（不脱敏；不截断）。
 * @param {any} event - 会话事件。
 * @returns {{seq: number, type: string, role: string, text: string} | null} 证据；非对话/工具事件返回 null。
 */
export function evidenceOfEvent(event) {
  if (event === null || typeof event !== 'object') return null
  const seq = event.seq
  const type = event.type
  if (!Number.isInteger(seq) || typeof type !== 'string') return null
  if (event.ignorable === true) return null
  const data = event.data ?? {}
  if (type === 'user/message') {
    const text = textFromBlocks(data.content)
    if (text === '') return null
    const kind = data?.source?.kind
    return { seq, type, role: kind === 'user' || kind === undefined ? '用户' : `用户（${String(kind)}）`, text }
  }
  if (type === 'assistant/message') {
    const content = data?.message?.content ?? data.content
    if (!Array.isArray(content)) return null
    const parts = []
    for (const block of content) {
      if (block === null || typeof block !== 'object') continue
      if ((block.type === 'text' || block.kind === 'text') && typeof block.text === 'string') parts.push(block.text)
      else if ((block.type === 'tool-call' || block.type === 'tool_call') && typeof block.name === 'string') {
        const args = typeof block.arguments === 'string' ? block.arguments : JSON.stringify(block.arguments ?? '')
        parts.push(`[调用工具 ${block.name}] ${truncateChars(args, 400)}`)
      }
    }
    const text = parts.join('\n').trim()
    if (text === '') return null
    return { seq, type, role: '助手', text }
  }
  if (type === 'tool/result') {
    const content = data?.message?.content ?? data.content
    const text = textFromBlocks(content).trim()
    if (text === '') return null
    return { seq, type, role: '工具结果', text }
  }
  if (type === 'tool/call') {
    if (typeof data.name !== 'string') return null
    const args = typeof data.arguments === 'string' ? data.arguments : JSON.stringify(data.arguments ?? '')
    return { seq, type, role: '工具调用', text: `${data.name} ${truncateChars(args, 500)}`.trim() }
  }
  if (type === 'system/message') {
    const text = (textFromBlocks(data.content) || (typeof data.text === 'string' ? data.text : '')).trim()
    if (text === '') return null
    return { seq, type, role: '系统', text }
  }
  return null
}

/**
 * 取中间截断（保留头部 40% + 尾部 60%）。
 * @param {string} text - 原始文本。
 * @param {number} maxChars - 字符上限。
 * @returns {string} 截断后的文本。
 */
export function truncateMiddle(text, maxChars) {
  const source = String(text ?? '')
  const chars = Array.from(source)
  if (!Number.isFinite(maxChars) || maxChars <= 0) return ''
  if (chars.length <= maxChars) return source
  const headBudget = Math.max(0, Math.floor(maxChars * 0.4))
  const tailBudget = Math.max(0, maxChars - headBudget)
  const note = `\n\n…（中间省略约 ${chars.length - headBudget - tailBudget} 字符；原始证据仍在会话日志，可用 kt_recall 按 seq 取回）…\n\n`
  const noteChars = Array.from(note)
  if (headBudget + tailBudget <= noteChars.length) return truncateChars(source, maxChars)
  const head = chars.slice(0, Math.max(0, headBudget - Math.ceil(noteChars.length / 2))).join('')
  const tail = chars.slice(chars.length - Math.max(0, tailBudget - Math.floor(noteChars.length / 2))).join('')
  return `${head}${note}${tail}`
}

/**
 * 把被压缩范围的 surface 节点转成带 seq 标记的对话记录（含工具调用/结果摘要；已脱敏）。
 * @param {readonly any[]} events - 会话事件。
 * @param {readonly number[]} seqs - 被压缩的 surface 节点 seq（按 surface 顺序）。
 * @param {{maxChars?: number}} [options] - 选项。
 * @returns {string} 对话记录文本。
 */
export function transcriptForCompaction(events, seqs, options = {}) {
  const maxChars = Number.isFinite(options.maxChars) && options.maxChars > 0 ? options.maxChars : COMPACT_MAX_INPUT_CHARS
  const bySeq = new Map()
  for (const event of Array.isArray(events) ? events : []) {
    if (event && Number.isInteger(event.seq)) bySeq.set(event.seq, event)
  }
  const entries = []
  for (const seq of Array.isArray(seqs) ? seqs : []) {
    const event = bySeq.get(seq)
    if (event === undefined) continue
    // 回退分隔条只是标记，不进压缩输入；旧的压缩交接文档要保留（供合并更新）。
    if (event?.data?.source?.kind === MARKER_SOURCE_KIND) continue
    const evidence = evidenceOfEvent(event)
    if (evidence === null) continue
    const perLimit = evidence.type === 'tool/result' ? 900 : evidence.type === 'tool/call' ? 500 : 4000
    const body = truncateChars(redactSecrets(evidence.text), perLimit)
    entries.push(`### 〔seq:${evidence.seq}〕 ${evidence.role}\n${body}`)
  }
  if (entries.length === 0) return ''
  return truncateMiddle(entries.join('\n\n'), maxChars)
}

/**
 * 组装压缩模型调用：system = 指南文档，user = 压缩重点 + 对话记录。
 * @param {{guide: string, transcript: string, focus?: string}} input - 输入。
 * @returns {{system: string, user: string}} 提示词。
 */
export function buildCompactionPrompt({ guide, transcript, focus }) {
  const guideText = String(guide ?? '').trim()
  const focusText = typeof focus === 'string' && focus.trim() !== '' ? focus.trim() : '（无特别指定；按指南完整保留）'
  return {
    system: `${guideText}\n\n---\n\n输出要求：只输出一份中文 Markdown 交接文档（严格按指南模板的章节），不要用代码围栏包整篇文档，不要输出任何前言、后语或工具调用。`,
    user: `请把下面的对话记录压缩成交接文档。\n\n## 本次压缩重点\n${focusText}\n\n## 对话记录（每段前的 〔seq:N〕 是原始事件序号，可在文档里引用）\n${String(transcript ?? '').trim()}`,
  }
}

/**
 * 组装写入上下文的压缩交接文档消息文本。
 * @param {string} doc - 模型生成的交接文档。
 * @returns {string} 替换消息文本。
 */
export function composeCompactReplacement(doc) {
  return `${COMPACT_PREAMBLE}\n\n${String(doc ?? '').trim()}`
}

/**
 * 压缩规划：保留 surface 节点 0（system）与前导上下文，保留最近 keepTurns 个真实用户轮次原文，
 * 其余从第一个真实用户消息起的连续 surface 区间作为压缩范围（边界落在用户消息上，不会切开工具调用/结果组）。
 * @param {readonly any[]} events - 会话事件。
 * @param {readonly number[]} surface - 当前 surface 节点 seq（升序）。
 * @param {{keepTurns?: number}} [options] - 选项。
 * @returns {{ok: true, mode: 'compact', startSeq: number, endSeq: number, startIndex: number, endIndex: number, shadowedSeqs: number[], affected: number, keptTurns: number, totalTurns: number} | {ok: false, error: {code: string, message: string}}} 规划。
 */
export function planCompact(events, surface, options = {}) {
  const fail = (code, message) => ({ ok: false, error: { code, message } })
  if (!Array.isArray(surface) || surface.length === 0) return fail('EMPTY_SESSION', '当前会话没有可压缩的消息')
  const keepTurns = options.keepTurns === undefined ? COMPACT_KEEP_TURNS : options.keepTurns
  if (!Number.isInteger(keepTurns) || keepTurns < 0) return fail('BAD_KEEP', '保留轮数必须是非负整数')
  const bySeq = new Map()
  for (const event of Array.isArray(events) ? events : []) {
    if (event && Number.isInteger(event.seq)) bySeq.set(event.seq, event)
  }
  const unitIndices = []
  for (let index = 0; index < surface.length; index += 1) {
    const event = bySeq.get(surface[index])
    if (event?.type === 'user/message' && event?.data?.source?.kind === 'user') unitIndices.push(index)
  }
  const totalTurns = unitIndices.length
  if (totalTurns === 0) return fail('NOTHING_TO_COMPACT', '当前会话没有真实用户轮次可压缩')
  const keep = Math.min(keepTurns, totalTurns)
  if (totalTurns - keep <= 0) {
    return fail('NOTHING_TO_COMPACT', `当前会话只有 ${totalTurns} 轮，保留最近 ${keepTurns} 轮后没有更早的历史可压缩（可先用 /compact，或稍后再试）`)
  }
  let startIndex = unitIndices[0]
  // 若之前已压缩过（surface 前部留有旧的压缩交接文档），把它一起纳入压缩范围，避免旧文档越积越多；
  // 位于旧文档之前的 system/前导上下文仍然保留。
  for (let index = 1; index < startIndex; index += 1) {
    const predecessor = bySeq.get(surface[index])
    if (predecessor?.type === 'user/message'
      && predecessor?.data?.source?.kind === COMPACT_SOURCE_KIND
      && predecessor?.surfaceOp?.op === 'replace') {
      startIndex = index
      break
    }
  }
  if (startIndex <= 0) return fail('UNSUPPORTED_RANGE', '不能压缩 surface 节点 0（system prompt）')
  const endIndex = keep > 0 ? unitIndices[totalTurns - keep] - 1 : surface.length - 1
  if (endIndex < startIndex) return fail('EMPTY_RANGE', '没有可压缩的区间')
  const shadowedSeqs = surface.slice(startIndex, endIndex + 1)
  if (shadowedSeqs.length === 0) return fail('EMPTY_RANGE', '没有可压缩的区间')
  return {
    ok: true,
    mode: 'compact',
    startSeq: shadowedSeqs[0],
    endSeq: shadowedSeqs[shadowedSeqs.length - 1],
    startIndex,
    endIndex,
    shadowedSeqs: [...shadowedSeqs],
    affected: shadowedSeqs.length,
    keptTurns: keep,
    totalTurns,
  }
}

/**
 * 查询片段：围绕第一个命中词取窗口。
 * @param {string} text - 文本。
 * @param {string} term - 命中词（小写）。
 * @param {number} maxChars - 字符上限。
 * @returns {string} 片段。
 */
function snippetAround(text, term, maxChars) {
  const source = String(text ?? '')
  const lower = source.toLowerCase()
  const index = lower.indexOf(term)
  if (index < 0) return truncateChars(source, maxChars)
  const start = Math.max(0, index - Math.floor(maxChars / 3))
  const piece = Array.from(source.slice(start, start + maxChars)).join('')
  const prefix = start > 0 ? '…' : ''
  const suffix = start + piece.length < source.length ? '…' : ''
  return `${prefix}${piece}${suffix}`
}

/**
 * 按 seq 或关键词检索会话原始证据（含被回退/压缩隐藏的消息与工具结果；自动脱敏）。
 * @param {readonly any[]} events - 会话事件（完整日志）。
 * @param {{seq?: number, query?: string, limit?: number, maxChars?: number, surfaceSeqs?: readonly number[]}} [options] - 查询。
 * @returns {{ok: true, total: number, hits: Array<{seq: number, type: string, role: string, text: string, inContext?: boolean}>} | {ok: false, error: string}} 结果。
 */
export function searchEvidence(events, options = {}) {
  const list = Array.isArray(events) ? events : []
  const maxChars = Number.isFinite(options.maxChars) && options.maxChars > 0 ? Math.trunc(options.maxChars) : 1400
  const surfaceSet = Array.isArray(options.surfaceSeqs) ? new Set(options.surfaceSeqs) : undefined
  const annotate = (hit) => surfaceSet === undefined ? hit : { ...hit, inContext: surfaceSet.has(hit.seq) }
  if (Number.isInteger(options.seq)) {
    const event = list.find(item => item && item.seq === options.seq)
    const evidence = evidenceOfEvent(event)
    if (evidence === null) return { ok: false, error: `seq ${options.seq} 不是可检索的对话/工具事件` }
    return {
      ok: true,
      total: 1,
      hits: [annotate({
        seq: evidence.seq,
        type: evidence.type,
        role: evidence.role,
        text: truncateChars(redactSecrets(evidence.text), maxChars),
      })],
    }
  }
  const query = typeof options.query === 'string' ? options.query.trim() : ''
  if (query === '') return { ok: false, error: '需要提供 seq（整数）或 query（关键词）' }
  const terms = query.toLowerCase().split(/\s+/u).filter(Boolean)
  const limit = Number.isInteger(options.limit) ? Math.min(8, Math.max(1, options.limit)) : 3
  const hits = []
  let total = 0
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const evidence = evidenceOfEvent(list[index])
    if (evidence === null) continue
    const haystack = evidence.text.toLowerCase()
    if (!terms.every(term => haystack.includes(term))) continue
    total += 1
    if (hits.length >= limit) continue
    const redacted = redactSecrets(evidence.text)
    hits.push(annotate({
      seq: evidence.seq,
      type: evidence.type,
      role: evidence.role,
      text: snippetAround(redacted, terms[0], maxChars),
    }))
  }
  return { ok: true, total, hits }
}
