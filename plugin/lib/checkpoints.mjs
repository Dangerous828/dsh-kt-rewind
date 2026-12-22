// lib/checkpoints.mjs — 检查点纯函数：短号分配、预览、列表渲染、归档清理计划。

import { LIMITS } from './constants.mjs'

/**
 * 是否为正整数短号。
 * @param {unknown} value - 待判定值。
 * @returns {boolean} 是否正整数。
 */
export function isShortNumber(value) {
  return typeof value === 'number' && Number.isInteger(value) && value > 0
}

/**
 * 解析短号输入（仅十进制正整数，不含空白/符号）。
 * @param {unknown} input - 输入。
 * @returns {number | undefined} 短号或 undefined。
 */
export function parseShortNumber(input) {
  const text = typeof input === 'number' ? String(input) : typeof input === 'string' ? input.trim() : ''
  if (!/^[1-9]\d*$/u.test(text)) return undefined
  const value = Number(text)
  return Number.isSafeInteger(value) ? value : undefined
}

/**
 * 按 (time, seq, id) 升序排序（最旧优先）。
 * @template {{time: number, seq: number, id: string}} T
 * @param {T[]} records - 记录。
 * @returns {T[]} 升序副本。
 */
export function sortOldestFirst(records) {
  return [...records].sort((a, b) => a.time - b.time || a.seq - b.seq || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
}

/**
 * 短号分配计划：每会话从 1 递增、单调、不复用。已有 short 的记录保留原号；
 * 缺号记录按创建序补号；起点 = max(highWater, 现存最大短号)。
 * @param {Array<{id: string, time: number, seq: number, short?: number}>} records - 本会话记录。
 * @param {number} [highWater] - 已持久化的短号水位。
 * @returns {{assignments: Array<{id: string, short: number}>, high: number}} 分配计划与新高水位。
 */
export function planShortNumbers(records, highWater = 0) {
  let high = isShortNumber(highWater) ? highWater : 0
  for (const record of records) {
    if (isShortNumber(record.short) && record.short > high) high = record.short
  }
  const assignments = []
  for (const record of sortOldestFirst(records)) {
    if (isShortNumber(record.short)) continue
    high += 1
    assignments.push({ id: record.id, short: high })
  }
  return { assignments, high }
}

/**
 * 折叠空白并截断文本为至多 limit 个字符（按码点，避免劈开代理对）。
 * @param {unknown} text - 原文。
 * @param {number} [limit] - 上限（字符数）。
 * @returns {string} 预览。
 */
export function previewText(text, limit = LIMITS.PREVIEW_LENGTH) {
  const flat = String(text ?? '').replace(/\s+/gu, ' ').trim()
  const chars = Array.from(flat)
  if (chars.length <= limit) return flat
  if (limit <= 1) return chars.slice(0, Math.max(0, limit)).join('')
  return `${chars.slice(0, limit - 1).join('')}…`
}

/**
 * 从 user/message 的 data 中提取完整原文（text 块按换行拼接，供撤回重发回填）。
 * @param {unknown} data - user/message 事件载荷（UserMessage）。
 * @returns {string} 原文文本。
 */
export function extractUserMessageText(data) {
  const content = /** @type {{content?: unknown}} */ (data)?.content
  if (!Array.isArray(content)) return ''
  const texts = []
  for (const block of content) {
    if (block !== null && typeof block === 'object'
      && /** @type {{type?: unknown}} */ (block).type === 'text'
      && typeof /** @type {{text?: unknown}} */ (block).text === 'string') {
      texts.push(/** @type {{text: string}} */ (block).text)
    }
  }
  return texts.join('\n')
}

/**
 * 从 user/message 的 data 中提取文本块并生成预览。
 * @param {unknown} data - user/message 事件载荷（UserMessage）。
 * @param {number} [limit] - 预览字符上限（默认 80）。
 * @returns {string} 预览文本。
 */
export function previewOfUserMessage(data, limit = LIMITS.PREVIEW_LENGTH) {
  const content = /** @type {{content?: unknown}} */ (data)?.content
  if (!Array.isArray(content)) return ''
  const texts = []
  for (const block of content) {
    if (block !== null && typeof block === 'object'
      && /** @type {{type?: unknown}} */ (block).type === 'text'
      && typeof /** @type {{text?: unknown}} */ (block).text === 'string') {
      texts.push(/** @type {{text: string}} */ (block).text)
    }
  }
  return previewText(texts.join(' '), limit)
}

/**
 * 格式化时间（UTC，稳定可测）。
 * @param {number} time - 毫秒时间戳。
 * @returns {string} `YYYY-MM-DD HH:mm:ssZ`。
 */
export function formatTime(time) {
  if (!Number.isFinite(time)) return 'unknown-time'
  return `${new Date(time).toISOString().slice(0, 19).replace('T', ' ')}Z`
}

/**
 * 渲染当前会话检查点列表。
 * @param {Array<{short?: number, time: number, preview: string, rewound: boolean, seq: number}>} rows - 记录行。
 * @param {{sessionId?: string}} [opts] - 选项。
 * @returns {string} 列表文本。
 */
export function formatCheckpointList(rows, opts = {}) {
  const header = `当前会话检查点${opts.sessionId ? `（session ${opts.sessionId}）` : ''}：`
  if (rows.length === 0) {
    return `${header}\n  还没有检查点；发送一条用户消息后会自动记录。`
  }
  const lines = rows.map((row) => {
    const short = isShortNumber(row.short) ? `#${row.short}` : '#?'
    const status = row.rewound ? '[已回退]' : '[可回退]'
    return `  ${short}  ${formatTime(row.time)}  ${status}  seq ${row.seq}  ${row.preview}`
  })
  return [header, ...lines].join('\n')
}

/**
 * 归档清理计划：保留最近 maxArchives 条；总字节超 maxArchiveBytes 时从最旧清理
 * （最新一条总是保留，软配额）。纯函数。
 * @param {Array<{id: string, createdAt: number, bytes: number}>} entries - 全部归档条目。
 * @param {{maxArchives: number, maxArchiveBytes: number}} limits - 上限。
 * @returns {{removeIds: string[], keepIds: string[]}} 清理计划。
 */
export function archivePrunePlan(entries, limits) {
  const maxArchives = Number.isInteger(limits?.maxArchives) && limits.maxArchives >= 1 ? limits.maxArchives : 20
  const maxBytes = Number.isFinite(limits?.maxArchiveBytes) && limits.maxArchiveBytes >= 0 ? limits.maxArchiveBytes : Infinity
  const sorted = [...entries].sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  const keepByCount = new Set(sorted.slice(-maxArchives).map(entry => entry.id))
  const removed = new Set(sorted.filter(entry => !keepByCount.has(entry.id)).map(entry => entry.id))
  const survivors = sorted.filter(entry => keepByCount.has(entry.id))
  let total = survivors.reduce((sum, entry) => sum + Math.max(0, Number(entry.bytes) || 0), 0)
  for (let index = 0; index < survivors.length && total > maxBytes; index += 1) {
    const entry = survivors[index]
    if (index === survivors.length - 1) break // 最新一条总是保留
    removed.add(entry.id)
    total -= Math.max(0, Number(entry.bytes) || 0)
  }
  return {
    removeIds: sorted.filter(entry => removed.has(entry.id)).map(entry => entry.id),
    keepIds: sorted.filter(entry => !removed.has(entry.id)).map(entry => entry.id),
  }
}
