// lib/handoff.mjs — 对话交接纯函数（零 DSH 依赖、零 Node 依赖）。
//
// 职责：
// - 从会话事件里提取「真实对话记录」（只取 source.kind==='user' 的用户消息与
//   助手文本；跳过宿主注入、插件标记、忽略记录与工具流水）。
// - 生成 /handoff 规范的摘要提示词；模型不可用时生成最近对话节选（降级）。
// - 脱敏、按 UTF-8 字节上限截断、拼装新会话首条消息与默认标题。
import { stripHandoffPersonaSections } from './preservation.mjs'

/** 交接摘要输入上限（字符，按码点）。 */
export const HANDOFF_MAX_INPUT_CHARS = 60_000
/** 单条消息进入摘要输入的字符上限。 */
export const HANDOFF_MAX_MESSAGE_CHARS = 2_000
/** 首条交接消息内的默认摘要上限（字节）。 */
export const HANDOFF_DEFAULT_MAX_BYTES = 16 * 1024
/** 交接标题上限（字符）。 */
export const HANDOFF_MAX_TITLE_CHARS = 120

/**
 * 按码点截断文本。
 * @param {unknown} text - 文本。
 * @param {number} maxChars - 最大码点数。
 * @returns {string} 截断结果。
 */
export function truncateChars(text, maxChars) {
  const chars = Array.from(String(text ?? ''))
  if (!Number.isFinite(maxChars) || maxChars <= 0) return ''
  if (chars.length <= maxChars) return chars.join('')
  return `${chars.slice(0, Math.max(0, maxChars - 1)).join('')}…`
}

/**
 * 取文本尾部（最近的部分）至多 maxChars 个码点。
 * @param {unknown} text - 文本。
 * @param {number} maxChars - 最大码点数。
 * @returns {string} 尾部。
 */
export function tailChars(text, maxChars) {
  const chars = Array.from(String(text ?? ''))
  if (!Number.isFinite(maxChars) || maxChars <= 0) return ''
  if (chars.length <= maxChars) return chars.join('')
  return `…${chars.slice(chars.length - Math.max(0, maxChars - 1)).join('')}`
}

/**
 * 截断提示后缀：写明上限字节数，给出可追溯的来源会话 ID（调用方有则写，没有就退化为不含 ID 的版本）。
 * @param {number} maxBytes - 实际生效的字节上限。
 * @param {unknown} sourceSessionId - 来源会话 ID（可空）。
 * @returns {string} 提示后缀（以两个换行开头）。
 */
function truncationMarker(maxBytes, sourceSessionId) {
  const id = typeof sourceSessionId === 'string' ? sourceSessionId.trim() : ''
  if (id !== '') return `\n\n（交接正文超过 ${maxBytes} 字节上限，已截断；原文见来源会话 ${id}）`
  return `\n\n（交接正文超过 ${maxBytes} 字节上限，已截断）`
}

/**
 * 按 UTF-8 字节上限截断文本；超出时追加提示后缀。超长时尽量保留完整码点。
 * @param {unknown} text - 文本。
 * @param {number} maxBytes - 字节上限（正整数）。
 * @param {{ sourceSessionId?: string }} [options] - 来源会话 ID（写进截断提示，便于回到原文）。
 * @returns {{ text: string, truncated: boolean }} 截断结果。
 */
export function clampUtf8Bytes(text, maxBytes, options = {}) {
  const source = String(text ?? '')
  const encoder = new TextEncoder()
  const limit = Number.isFinite(maxBytes) && maxBytes > 0 ? Math.trunc(maxBytes) : HANDOFF_DEFAULT_MAX_BYTES
  if (encoder.encode(source).length <= limit) return { text: source, truncated: false }
  const marker = truncationMarker(limit, options?.sourceSessionId)
  const markerBytes = encoder.encode(marker).length
  const canMark = limit > markerBytes
  const budget = canMark ? limit - markerBytes : limit
  let out = ''
  let used = 0
  for (const ch of source) {
    const size = encoder.encode(ch).length
    if (used + size > budget) break
    out += ch
    used += size
  }
  return { text: canMark ? `${out}${marker}` : out, truncated: true }
}

/**
 * 脱敏常见密钥/口令形态。模型生成的交接摘要与降级节选都会再走一遍。
 * @param {unknown} text - 文本。
 * @returns {string} 脱敏后的文本。
 */
export function redactSecrets(text) {
  let out = String(text ?? '')
  out = out.replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gu, '[已脱敏：私钥]')
  out = out.replace(/\bsk-[A-Za-z0-9_-]{12,}\b/gu, '[已脱敏：密钥]')
  out = out.replace(/\bAKIA[0-9A-Z]{16}\b/gu, '[已脱敏：密钥]')
  out = out.replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/gu, '[已脱敏：邮箱]')
  out = out.replace(/(?<!\d)1[3-9]\d{9}(?!\d)/gu, '[已脱敏：手机号]')
  out = out.replace(/\b(Bearer)\s+[A-Za-z0-9._~+/=-]{12,}/gu, '$1 [已脱敏]')
  out = out.replace(
    /((?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|secret|password|passwd|pwd)\s*[:=]\s*)(["']?)([^\s"',;]{4,})\2/giu,
    '$1$2[已脱敏]$2',
  )
  return out
}

/**
 * 取 assistant/message 事件的文本（含简短工具调用标记）。
 * @param {any} event - assistant/message 事件。
 * @returns {string} 文本。
 */
function assistantTextOf(event) {
  const message = event?.data?.message
  const content = Array.isArray(message?.content) ? message.content : []
  const parts = []
  for (const block of content) {
    if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    else if (block?.type === 'tool-call' && typeof block.name === 'string') parts.push(`（调用工具 ${block.name}）`)
  }
  return parts.join('\n').trim()
}

/**
 * 从事件日志的 surfaceOp 折叠出当前 surface 节点 seq 列表（回退/删除/压缩遮蔽的节点不在其中）。
 * @param {readonly any[]} events - 会话事件。
 * @returns {number[]} 当前 surface 的 seq 列表（按 surface 顺序）。
 */
export function currentSurfaceSeqs(events) {
  const nodes = []
  for (const event of Array.isArray(events) ? events : []) {
    if (!event || typeof event !== 'object' || !Number.isInteger(event.seq) || event.surfaceOp === undefined) continue
    if (event.surfaceOp === 'append') { nodes.push(event.seq); continue }
    if (event.surfaceOp !== null && typeof event.surfaceOp === 'object' && event.surfaceOp.op === 'replace') {
      const start = event.surfaceOp.startSeq
      const end = event.surfaceOp.endSeq
      if (!Number.isInteger(start) || !Number.isInteger(end)) continue
      const startIndex = nodes.findIndex(seq => seq === start || (seq >= start && seq <= end))
      if (startIndex < 0) continue
      let endIndex = startIndex
      for (let index = startIndex; index < nodes.length; index += 1) {
        if (nodes[index] > end) break
        endIndex = index
      }
      nodes.splice(startIndex, endIndex - startIndex + 1, event.seq)
    }
  }
  return nodes
}

/**
 * 从会话事件提取对话记录（供摘要模型输入或降级节选）。
 * @param {readonly any[]} events - 会话事件（按 seq 升序）。
 * @param {{ maxChars?: number, maxMessageChars?: number }} [options] - 限制。
 * @returns {string} 对话记录文本；空会话返回 ''。
 */
export function transcriptFromEvents(events, options = {}) {
  const maxChars = Number.isFinite(options.maxChars) ? options.maxChars : HANDOFF_MAX_INPUT_CHARS
  const maxMessageChars = Number.isFinite(options.maxMessageChars) ? options.maxMessageChars : HANDOFF_MAX_MESSAGE_CHARS
  const surfaceSet = Array.isArray(options.surfaceSeqs) ? new Set(options.surfaceSeqs) : undefined
  const lines = []
  for (const event of Array.isArray(events) ? events : []) {
    if (event === null || typeof event !== 'object' || event.ignorable === true) continue
    if (surfaceSet !== undefined && !surfaceSet.has(event.seq)) continue
    if (event.type === 'user/message') {
      if (event.data?.source?.kind !== 'user' || event.data?.role === 'system') continue
      if (event.surfaceOp !== undefined && event.surfaceOp !== 'append') continue
      const content = Array.isArray(event.data?.content) ? event.data.content : []
      const text = content
        .filter(block => block?.type === 'text' && typeof block.text === 'string')
        .map(block => block.text)
        .join('\n')
        .trim()
      if (text === '') continue
      lines.push(`用户：${truncateChars(text, maxMessageChars)}`)
      continue
    }
    if (event.type === 'assistant/message') {
      const text = assistantTextOf(event)
      if (text === '') continue
      lines.push(`助手：${truncateChars(text, maxMessageChars)}`)
    }
  }
  if (lines.length === 0) return ''
  const joined = lines.join('\n\n')
  if (Array.from(joined).length <= maxChars) return joined
  return `（更早的对话已省略）\n${tailChars(joined, Math.max(0, maxChars - 16))}`
}

/**
 * 生成 /handoff 规范的摘要提示词。
 * @param {{ title?: string, transcript: string, focus?: string }} input - 输入。
 * @returns {{ system: string, user: string }} 提示词。
 */
export function buildHandoffSummaryPrompt(input) {
  const preserved = typeof input?.preservationAppendix === 'string' ? input.preservationAppendix.trim() : ''
  const system = [
    '你是编码助手会话的交接摘要撰写者。把给定对话压缩成一份交接文档，让一个全新会话里的 agent 能直接接手继续工作。',
    '',
    '只输出交接文档正文（Markdown），不要前言、不要代码围栏。必须包含以下小节：',
    '## 目标',
    '## 当前状态',
    '## 已决事项',
    '## 关键文件与资料',
    '## 下一步',
    '## 建议技能',
    '',
    '规则：',
    '- 只写对话里出现的事实、决定与未决点，不编造。',
    '- 必须保留「Deterministically preserved items」里的全部规则/用户点名项（逐字，不翻译、不删改）。',
    '- 工程化优先：只保留影响干活的 agent 预设/工作规则；非工程人设（性别/外观/身世/灵魂/角色扮演）不重点保留；工具调用过程只写紧凑结论，不抄原始输出。',
    '- 已经落盘到文档、代码、提交或票据里的细节只写路径/引用，不要复述内容。',
    '- 「关键文件与资料」写路径或 URL；「建议技能」写下一个会话应当加载的技能名（没有就写「无」）。',
    '- 不要写入 API key、密码、令牌或其他敏感信息；必须提到时写 [已脱敏]。',
    '- 使用简体中文；保持紧凑，总长度不超过 8000 字符。',
  ].join('\n')
  const focus = typeof input?.focus === 'string' ? input.focus.trim() : ''
  const title = typeof input?.title === 'string' ? input.title.trim() : ''
  const user = [
    title !== '' ? `原标题：${title}` : '原标题：（无）',
    focus !== '' ? `下一段对话的重点：${focus}` : '',
    '',
    preserved !== '' ? `## Deterministically preserved items（必须逐字保留）\n${preserved}\n` : '',
    '对话记录：',
    String(input?.transcript ?? ''),
  ].filter(line => line !== undefined).join('\n')
  return { system, user }
}

/** 取 user/message 的纯文本正文。 */
function userTextOf(event) {
  const content = Array.isArray(event?.data?.content) ? event.data.content : []
  return content
    .filter(block => block?.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
    .trim()
}

/**
 * 构建交接底稿的输入素材：尾部对话 + 当前 surface 最近压缩摘要 + 最初用户目标。
 * @param {readonly any[]} events - 会话事件。
 * @param {{ surfaceSeqs?: number[], maxTranscriptChars?: number, maxSummaryChars?: number, firstMessageChars?: number }} [options] - 限制。
 * @returns {{ transcript: string, priorSummaries: string, firstUserText: string }} 素材。
 */
export function buildHandoffSourceMaterial(events, {
  surfaceSeqs,
  maxTranscriptChars = 36_000,
  maxSummaryChars = 14_000,
  firstMessageChars = 2_000,
} = {}) {
  const list = Array.isArray(events) ? events : []
  const surfaceSet = Array.isArray(surfaceSeqs) ? new Set(surfaceSeqs) : undefined
  const summaries = []
  let firstUserText = ''
  for (const event of list) {
    if (!event || typeof event !== 'object' || event.ignorable === true) continue
    if (surfaceSet !== undefined && !surfaceSet.has(event.seq)) continue
    if (event.type !== 'user/message') continue
    if (event.surfaceOp !== undefined && event.surfaceOp !== 'append') continue
    const kind = String(event.data?.source?.kind || '')
    if (kind.includes('compact')) {
      const text = stripHandoffPersonaSections(userTextOf(event))
      if (text !== '') summaries.push(text)
      continue
    }
    if (firstUserText === '' && kind === 'user' && event.data?.role !== 'system') {
      const text = userTextOf(event)
      if (text !== '') firstUserText = truncateChars(text, firstMessageChars)
    }
  }
  const priorSummaries = tailChars(summaries.slice(-2).join('\n\n'), maxSummaryChars)
  const transcript = transcriptFromEvents(list, {
    maxChars: maxTranscriptChars,
    ...(surfaceSet !== undefined ? { surfaceSeqs } : {}),
  })
  return { transcript, priorSummaries, firstUserText }
}

/**
 * 构建焦点无关的交接底稿提示词（具体下一段任务由外层单独附加）。
 * @param {{ title?: string, transcript: string, priorSummaries?: string, firstUserText?: string, precompactSummary?: string }} input - 输入。
 * @returns {{ system: string, user: string }} 提示词。
 */
export function buildHandoffBasePrompt({ title, transcript, priorSummaries, firstUserText, precompactSummary } = {}) {
  const system = [
    '你是编码助手会话的交接底稿撰写者。把给定对话整理成一份焦点无关的交接文档底稿，让一个全新会话里的 agent 能直接接手工作。',
    '',
    '只输出交接文档正文（Markdown），不要前言、不要代码围栏。必须包含以下 6 个小节标题：',
    '## 目标',
    '## 当前状态',
    '## 已决事项',
    '## 关键文件与资料',
    '## 下一步',
    '## 建议技能',
    '',
    '规则：',
    '- 只写材料里出现的事实、决定与未决点，不编造；总长保持紧凑，不超过 4500 字符。',
    '- 只写任务事实与进度，不要编写或沿用任何 agent 预设人设/persona（新会话的人设由它自己的 agent 预设决定）。',
    '- 「目标」写用户最初的整体目标与仍有效的约束；「下一步」只写基于当前进度的客观待办（具体下一段用户任务由外层单独附加，不要编造或猜测用户的下一条指令）。',
    '- 若给了「此前压缩摘要」或「近期进度摘要参考」，融合其中仍然有效的信息而不是照抄。',
    '- 工具调用与排障过程只写结论，不抄原始输出；已落盘到文件、文档或提交的细节只写路径/引用。',
    '- 「关键文件与资料」写路径或 URL；「建议技能」写下一个会话应当加载的技能名（没有就写「无」）。',
    '- 不要写入 API key、密码、令牌或其他敏感信息；必须提到时写 [已脱敏]。',
    '- 使用简体中文。',
  ].join('\n')
  const cleanTitle = typeof title === 'string' && title.trim() !== '' ? title.trim() : '（无）'
  const parts = [`原标题：${cleanTitle}`]
  if (typeof firstUserText === 'string' && firstUserText.trim() !== '') {
    parts.push(`## 最初用户目标（参考）\n${firstUserText.trim()}`)
  }
  if (typeof priorSummaries === 'string' && priorSummaries.trim() !== '') {
    parts.push(`## 此前压缩摘要（参考，融合仍有效信息）\n${priorSummaries.trim()}`)
  }
  if (typeof precompactSummary === 'string' && precompactSummary.trim() !== '') {
    parts.push(`## 近期进度摘要参考（后台预写，融合仍有效信息）\n${precompactSummary.trim()}`)
  }
  parts.push(`## 对话记录\n${String(transcript ?? '')}`)
  return { system, user: parts.join('\n\n') }
}

const HANDOFF_IMAGE_TYPES = Object.freeze({
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
})
const MAX_HANDOFF_IMAGE_COUNT = 6
const MAX_HANDOFF_IMAGE_BYTES = 12 * 1024 * 1024
const MAX_HANDOFF_IMAGE_TOTAL_BYTES = 30 * 1024 * 1024

/**
 * 校验并规范化交接附带图片（纯函数，不依赖 Node Buffer）。
 * @param {unknown} raw - 原始 images 字段。
 * @returns {{ ok: true, images: Array<{ name: string, mediaType: string, data: string }> } | { ok: false, error: string }} 校验结果。
 */
export function normalizeHandoffImages(raw) {
  if (!Array.isArray(raw)) return { ok: true, images: [] }
  if (raw.length > MAX_HANDOFF_IMAGE_COUNT) return { ok: false, error: `附带图片最多 ${MAX_HANDOFF_IMAGE_COUNT} 张` }
  const images = []
  let totalBytes = 0
  for (let index = 0; index < raw.length; index += 1) {
    const item = raw[index]
    if (!item || typeof item !== 'object') return { ok: false, error: `第 ${index + 1} 张图片格式不正确` }
    let mediaType = typeof item.mediaType === 'string' ? item.mediaType.trim().toLowerCase() : ''
    if (mediaType === 'image/jpg') mediaType = 'image/jpeg'
    if (!HANDOFF_IMAGE_TYPES[mediaType]) {
      return { ok: false, error: `第 ${index + 1} 张图片类型不支持（${String(item.mediaType ?? '')}）：仅支持 PNG、JPEG、WebP、GIF` }
    }
    const data = String(item.data ?? '').replace(/\s+/gu, '')
    if (data === '' || data.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/u.test(data)) {
      return { ok: false, error: `第 ${index + 1} 张图片的 base64 数据格式不正确` }
    }
    const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0
    const bytes = (data.length / 4) * 3 - padding
    if (bytes > MAX_HANDOFF_IMAGE_BYTES) return { ok: false, error: `第 ${index + 1} 张图片超过 12MB 上限` }
    totalBytes += bytes
    if (totalBytes > MAX_HANDOFF_IMAGE_TOTAL_BYTES) return { ok: false, error: '附带图片总大小超过 30MB 上限' }

    let name = typeof item.name === 'string' ? item.name.split(/[\\/]/u).pop() ?? '' : ''
    // eslint-disable-next-line no-control-regex
    name = name.replace(/[\x00-\x1f\x7f]/gu, '').trim()
    if (name === '.' || name === '..' || name === '') name = `image-${index + 1}.${HANDOFF_IMAGE_TYPES[mediaType]}`
    name = Array.from(name).slice(0, 80).join('')
    images.push({ name, mediaType, data })
  }
  return { ok: true, images }
}

/**
 * 自动摘要不可用时的降级交接（最近对话节选）。
 * @param {{ title?: string, transcript: string, focus?: string, maxChars?: number }} input - 输入。
 * @returns {string} 降级交接正文。
 */
export function buildFallbackHandoff(input) {
  const maxChars = Number.isFinite(input?.maxChars) ? input.maxChars : 8_000
  const title = typeof input?.title === 'string' && input.title.trim() !== '' ? input.title.trim() : '（无）'
  const focus = typeof input?.focus === 'string' ? input.focus.trim() : ''
  const preserved = typeof input?.preservationAppendix === 'string' ? input.preservationAppendix.trim() : ''
  const lines = [
    '# 交接（自动摘要不可用，以下为最近对话节选）',
    '',
    `原标题：${title}`,
  ]
  if (focus !== '') lines.push(`下一段对话的重点：${focus}`)
  if (preserved !== '') lines.push('', preserved)
  lines.push('', '## 最近对话节选', '', tailChars(input?.transcript ?? '', maxChars))
  return lines.join('\n')
}

/**
 * 拼装新会话首条用户消息（交接正文 + 可选下一步任务），并做脱敏与字节上限截断。
 * 来源会话 ID 固定写在 `## 交接` 开头的元信息行，方便新会话里的 agent 回去查原对话；
 * 字节截断从尾部裁剪，因此来源 ID 始终保留。
 * @param {{ handoff?: string, task?: string, sourceSessionId?: string, maxBytes?: number }} input - 输入。
 * @returns {{ text: string, truncated: boolean }} 首条消息。
 */
export function composeHandoffFirstMessage(input) {
  const handoff = typeof input?.handoff === 'string' ? input.handoff.trim() : ''
  const task = typeof input?.task === 'string' ? input.task.trim() : ''
  const sourceSessionId = typeof input?.sourceSessionId === 'string' ? input.sourceSessionId.trim() : ''
  if (handoff === '' && task === '' && sourceSessionId === '') return { text: '', truncated: false }
  const parts = []
  if (handoff !== '' || sourceSessionId !== '') {
    const lines = ['## 交接']
    if (sourceSessionId !== '') lines.push('', `来源会话 ID：${sourceSessionId}`)
    if (handoff !== '') lines.push('', handoff)
    parts.push(lines.join('\n'))
  }
  if (task !== '') parts.push(`## 下一步任务\n\n${task}`)
  const composed = redactSecrets(parts.join('\n\n'))
  return clampUtf8Bytes(
    composed,
    Number.isFinite(input?.maxBytes) ? input.maxBytes : HANDOFF_DEFAULT_MAX_BYTES,
    { sourceSessionId },
  )
}

/**
 * 时间短标签（UTC，稳定可测）。
 * @param {number} now - 时间戳（ms）。
 * @returns {string} `YYYY-MM-DD HH:mm`。
 */
export function timeLabel(now = Date.now()) {
  if (!Number.isFinite(now)) return '未知时间'
  return new Date(now).toISOString().slice(0, 16).replace('T', ' ')
}

/**
 * 默认交接会话标题：`交接 · <原标题>`；原标题为空则 `交接 · <时间>`。
 * @param {string} sourceTitle - 来源会话标题。
 * @param {number} [now] - 时间。
 * @returns {string} 标题。
 */
export function composeHandoffTitle(sourceTitle, now = Date.now()) {
  const title = typeof sourceTitle === 'string' ? sourceTitle.replace(/\s+/gu, ' ').trim() : ''
  return truncateChars(`交接 · ${title !== '' ? title : timeLabel(now)}`, HANDOFF_MAX_TITLE_CHARS)
}

/**
 * 校验并规范化调用方传入的标题（LLM 工具可显式给标题）。
 * @param {unknown} requested - 传入标题。
 * @returns {string | undefined} 规范化标题（空则 undefined）。
 */
export function normalizeRequestedTitle(requested) {
  if (typeof requested !== 'string') return undefined
  const title = requested.replace(/\s+/gu, ' ').trim()
  return title === '' ? undefined : truncateChars(title, HANDOFF_MAX_TITLE_CHARS)
}

/**
 * 是否允许作为交接来源的会话 header（子代理/侧边会话不允许）。
 * @param {any} header - SessionHeader。
 * @returns {{ ok: boolean, error?: string }} 判定。
 */
export function checkHandoffSourceHeader(header) {
  const origin = header?.origin
  if (origin === 'subagent') return { ok: false, error: '子代理会话不提供交接' }
  if (origin === 'side') return { ok: false, error: '侧边会话不提供交接' }
  return { ok: true }
}
