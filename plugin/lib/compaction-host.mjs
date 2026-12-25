import { stripAgentPresetSections } from './preservation.mjs'
// lib/compaction-host.mjs — 共享进度摘要内核宿主实现（模型路由、分批滚动摘要、turn-prefix、超时/取消），及旧接口兼容包装。

import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { BlockAssembler, createUserMessage } from '@deepseek-ai/dsh-llm'
import {
  buildCompactionPrompt,
  extractSummaryBody,
  groupEventsIntoSummaryBatches,
  isSummaryEvent,
  serializeEventsForSummary,
  splitTranscriptIntoChunks,
} from './compaction.mjs'
import { SAFE_SUMMARY_MAX_TOKENS } from './compaction-engine.mjs'
import { MARKER_SOURCE_KIND } from './constants.mjs'
import { messageOf } from './errors.mjs'

const SUMMARY_TIMEOUT_MS = 180_000
const DEFAULT_BATCH_TOKENS = 80_000
const DEFAULT_SUMMARY_MAX_TOKENS = 4096
const ABORT_TEXT = '压缩摘要已中止/取消（外部 signal 取消）'
const PACKAGED_GUIDE = fileURLToPath(new URL('../docs/compaction-guide.md', import.meta.url))
/** 用户自定义保留要求文档（可选，追加到内置指南之后）。 */
export const COMPACTION_PRESERVE_FILENAME = 'compaction-preserve.md'

const timeoutErrorText = timeoutMs => `压缩摘要生成超时（timeout，超过 ${timeoutMs}ms）`
const emptySummaryErrorText = finishKind => `模型返回空交接文档（空摘要，finish: ${finishKind || 'unknown'}）`

/**
 * 读取压缩指南文档：始终使用包内 docs/compaction-guide.md 作为规则与模板；
 * 若 `<dataDir>/compaction-preserve.md` 存在且非空，把它作为「用户自定义保留要求」追加在末尾。
 * @param {{dataDir: string, warn?: (message: string) => void}} deps - 依赖。
 * @returns {Promise<{ok: true, guide: string, source: string, preservePath: string, preserveUsed: boolean} | {ok: false, error: string}>} 结果。
 */
export async function readCompactionGuide({ dataDir, warn }) {
  let base
  try {
    base = await fs.readFile(PACKAGED_GUIDE, 'utf8')
  } catch (error) {
    return { ok: false, error: `读取内置压缩指南文档失败：${messageOf(error)}` }
  }
  if (base.trim() === '') return { ok: false, error: '内置压缩指南文档为空' }
  const preservePath = path.join(String(dataDir ?? ''), COMPACTION_PRESERVE_FILENAME)
  let notes = ''
  try {
    notes = await fs.readFile(preservePath, 'utf8')
  } catch (error) {
    if (/** @type {{code?: string}} */ (error).code !== 'ENOENT') warn?.(`读取自定义保留要求失败，已忽略：${messageOf(error)}`)
  }
  if (notes.trim() === '') return { ok: true, guide: base, source: PACKAGED_GUIDE, preservePath, preserveUsed: false }
  const extra = `\n\n---\n\n## User-Defined Preservation Requirements (follow every item; overrides conflicting guidance above)\n\n${notes.trim()}\n`
  return { ok: true, guide: `${base}${extra}`, source: `${PACKAGED_GUIDE} + ${preservePath}`, preservePath, preserveUsed: true }
}

/**
 * 原生压缩器钩子附加指令（保留导出兼容；正文模板以 guide 的 6 节为准，不拼机械保留附录）。
 * @param {string} guide - 指南文档。
 * @returns {string} 指令文本。
 */
export function buildEngineCompactionInstruction(guide) {
  return [
    String(guide ?? '').trim(),
    '',
    '---',
    '',
    'OUTPUT REQUIREMENTS: Output ONLY the Markdown progress summary using the exact 6 headings from the guide (Goal / Constraints & Preferences / Progress with Done, In Progress, Blocked / Key Decisions / Next Steps / Critical Context). Write in the primary language of the conversation. Do not wrap the whole document in code fences. Do not call any tool or speak as a participant. Do not restate AGENTS.md or system prompt rules. Next Steps must name the owning role/member and dispatch tool (send_message / team_task / subagent).',
  ].join('\n')
}

/**
 * 从完整事件日志里取最近一条助手消息记录的 provider/model。
 * @param {any} agent - agent。
 * @returns {{provider: string, model: string} | undefined} 路由。
 */
function answeredRouteOf(agent) {
  try {
    const events = typeof agent?.session?.snapshotEvents === 'function' ? agent.session.snapshotEvents() : []
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index]
      if (event?.type !== 'assistant/message') continue
      const source = event.data?.message?.source
      const route = completeRouteOf(source?.provider, source?.model)
      if (route !== undefined) return route
    }
  } catch {
    // 事件快照不可用时继续走后续回退
  }
  return undefined
}

function completeRouteOf(provider, model) {
  return typeof provider === 'string' && provider !== '' && typeof model === 'string' && model !== ''
    ? { provider, model }
    : undefined
}

/**
 * 解析压缩策略：与宿主 BasicCompactionEngine 对齐（会话目标路由 → modelPolicies / 顶层 summarizationProvider/Model → 默认模型），maxTokens 封顶 8192。
 * @param {any} ctx - 插件上下文。
 * @param {any} engine - 原生压缩引擎实例。
 * @param {any} agent - agent（可空）。
 * @returns {{provider: string, model: string, maxTokens: number} | undefined} 策略。
 */
export function resolveEnginePolicy(ctx, engine, agent) {
  const config = engine?.config ?? {}
  let header
  try { header = agent?.session?.requestHeader?.() } catch { header = undefined }
  let defaultSelection
  try {
    const defaults = ctx.get('agentDefaultModel')
    defaultSelection = typeof defaults?.currentSelection === 'function' ? defaults.currentSelection() : undefined
  } catch {
    defaultSelection = undefined
  }
  const conversationRoute = answeredRouteOf(agent)
    ?? completeRouteOf(header?.config?.provider, header?.config?.model)
    ?? completeRouteOf(agent?.options?.provider, agent?.options?.model)
    ?? completeRouteOf(defaultSelection?.provider, defaultSelection?.model)
  const override = conversationRoute !== undefined && Array.isArray(config.modelPolicies)
    ? config.modelPolicies.find(policy => policy !== null && typeof policy === 'object'
      && policy.provider === conversationRoute.provider && policy.model === conversationRoute.model)
    : undefined
  const configured = completeRouteOf(override?.summarizationProvider, override?.summarizationModel)
    ?? completeRouteOf(config.summarizationProvider, config.summarizationModel)
  const route = configured ?? conversationRoute
  if (route === undefined) return undefined
  const configuredMax = Number(override?.maxTokens ?? config.maxTokens)
  const maxTokens = Number.isFinite(configuredMax) && configuredMax > 0
    ? Math.min(Math.trunc(configuredMax), SAFE_SUMMARY_MAX_TOKENS)
    : SAFE_SUMMARY_MAX_TOKENS
  return { provider: route.provider, model: route.model, maxTokens }
}

/**
 * 解析原生压缩器本次应使用的 provider/model（保留旧导出名）。
 * @param {any} ctx - 插件上下文。
 * @param {any} engine - 原生压缩引擎实例。
 * @param {any} agent - agent。
 * @returns {{provider: string, model: string} | undefined} 路由。
 */
export function resolveEngineRoute(ctx, engine, agent) {
  const policy = resolveEnginePolicy(ctx, engine, agent)
  return policy === undefined ? undefined : { provider: policy.provider, model: policy.model }
}

/**
 * 在当前 Cordis 上下文里找压缩引擎实例（复用 resolveEnginePolicy 的配置来源）。
 * @param {any} ctx - 插件上下文。
 * @returns {any} 压缩引擎；找不到返回 undefined。
 */
function findCompactionEngine(ctx) {
  try {
    const direct = ctx.get?.('compaction')
    if (direct !== null && direct !== undefined && typeof direct.summarize === 'function') return direct
  } catch { /* 继续查注册表 */ }
  try {
    const registry = ctx?.registry
    if (registry && typeof registry.values === 'function') {
      for (const runtime of registry.values()) {
        for (const fiber of runtime?.fibers ?? []) {
          let engine
          try { engine = fiber?.ctx?.get?.('compaction') } catch { engine = undefined }
          if (engine && typeof engine.summarize === 'function') return engine
        }
      }
    }
  } catch { /* 注册表不可枚举时走默认回退 */ }
  return undefined
}

/**
 * 手动/引擎共用的摘要路由解析：引擎 policy（含 summarizationProvider/modelPolicies）优先，否则 agentDefaultModel + 4096；上限一律 <= 8192。
 * @param {any} ctx - 插件上下文。
 * @returns {{provider?: string, model?: string, maxTokens?: number, error?: string}} 选择或错误。
 */
function resolveSummarySelection(ctx) {
  let engine
  try { engine = findCompactionEngine(ctx) } catch { engine = undefined }
  const policy = engine === undefined ? undefined : resolveEnginePolicy(ctx, engine, undefined)
  if (policy !== undefined) {
    return { provider: policy.provider, model: policy.model, maxTokens: Math.min(policy.maxTokens, SAFE_SUMMARY_MAX_TOKENS) }
  }
  let defaults
  try { defaults = ctx.get('agentDefaultModel') } catch { defaults = undefined }
  if (defaults === undefined || typeof defaults.currentSelection !== 'function') {
    return { error: '默认模型选择不可用（agentDefaultModel）' }
  }
  const picked = defaults.currentSelection()
  if (completeRouteOf(picked?.provider, picked?.model) === undefined) {
    return { error: '默认模型未配置（provider/model 为空）' }
  }
  return { provider: picked.provider, model: picked.model, maxTokens: DEFAULT_SUMMARY_MAX_TOKENS }
}

/**
 * 把模型流的终止原因转成可读错误（无失败返回 undefined）。
 * @param {any} finish - BlockAssembler.finish。
 * @param {string} label - 错误前缀。
 * @returns {string | undefined} 错误文本。
 */
function finishFailureText(finish, label) {
  if (!finish || typeof finish !== 'object') return undefined
  if (finish.kind === 'max-tokens') return `${label}在输出上限处被截断（max-tokens），未修改会话`
  if (finish.kind === 'tool-calls') return `${label}返回了工具调用（tool-calls）而非纯文本摘要`
  if (finish.kind === 'error' || finish.kind === 'aborted') {
    const failure = finish.failure ?? {}
    const messagePart = typeof failure.message === 'string'
      ? failure.message
      : typeof finish.error === 'string' ? finish.error : ''
    const detail = [typeof failure.code === 'string' ? failure.code : '', messagePart].filter(part => part !== '').join(' — ')
    return `${label}失败（${finish.kind}${detail !== '' ? `：${detail}` : ''}）`
  }
  return undefined
}

/** 剥离模型输出首尾包整篇的 ```markdown / ``` 代码围栏，正文原貌保留。 */
function stripMarkdownFence(text) {
  const trimmed = String(text ?? '').trim()
  const match = /^```(?:markdown|md)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/iu.exec(trimmed)
  return match ? match[1].trim() : trimmed
}

function isLlmLike(llm) {
  return llm !== null && typeof llm === 'object' && (typeof llm.stream === 'function' || typeof llm.prepareCall === 'function')
}

function getService(ctx, name) {
  try { return ctx.get(name) } catch { return undefined }
}

async function iterateStream(streamLike) {
  return streamLike !== null && typeof streamLike === 'object' && typeof streamLike.then === 'function' ? await streamLike : streamLike
}

/**
 * 单次压缩摘要模型调用：绝不传 tools/toolHistory，传 purpose='compaction' 与 sessionId（若有），maxTokens<=8192。
 * 超时与外部队 abort 联动中止内部 AbortController；任何非完整正常结果一律返回 { ok:false, error }。
 */
async function callProgressModelOnce({ llm, selection, system, user, timeoutMs, sessionId, signal }) {
  if (signal?.aborted) return { ok: false, error: ABORT_TEXT }
  const effectiveTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : SUMMARY_TIMEOUT_MS
  const maxTokens = Math.min(selection.maxTokens || DEFAULT_SUMMARY_MAX_TOKENS, SAFE_SUMMARY_MAX_TOKENS)
  const controller = new AbortController()
  let timedOut = false
  let timer
  let onOuterAbort

  const consume = async () => {
    try {
      controller.signal.throwIfAborted()
      const assembler = new BlockAssembler()
      const sessionPart = sessionId === undefined || sessionId === null || sessionId === '' ? {} : { sessionId }
      const consumeStream = async (streamFn, baseConfig) => {
        const options = {
          ...baseConfig,
          provider: selection.provider,
          model: selection.model,
          maxTokens,
          messages: [createUserMessage({ content: [{ type: 'text', text: user }], source: { kind: 'user' } })],
          system,
          purpose: 'compaction',
          ...sessionPart,
          signal: controller.signal,
        }
        delete options.tools
        delete options.toolHistory
        const iterable = await iterateStream(streamFn(options))
        for await (const chunk of iterable) {
          controller.signal.throwIfAborted()
          assembler.push(chunk)
        }
      }

      if (typeof llm.prepareCall === 'function') {
        const prepared = await llm.prepareCall({ provider: selection.provider, model: selection.model, maxTokens }, controller.signal)
        if (!prepared || typeof prepared.stream !== 'function') return { ok: false, error: 'LLM prepareCall 未返回 stream' }
        await consumeStream(prepared.stream, prepared.config)
      } else {
        await consumeStream(llm.stream.bind(llm), undefined)
      }

      const finish = assembler.finish
      if (!finish || typeof finish !== 'object') {
        return { ok: false, error: '压缩摘要模型流未正常结束（缺少 finish 事件），未采用半截文本' }
      }
      const failureText = finishFailureText(finish, '压缩摘要模型调用')
      if (failureText !== undefined) return { ok: false, error: failureText }
      const blocks = assembler.blocks()
      if (blocks.some(block => block?.type === 'tool-call')) {
        return { ok: false, error: '压缩摘要模型调用返回了工具调用（tool-calls）而非纯文本摘要' }
      }
      const text = blocks.filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text).join('')
      if (text.trim() === '') return { ok: false, error: emptySummaryErrorText(finish.kind) }
      return { ok: true, text, usage: assembler.usage }
    } catch (error) {
      if (signal?.aborted) return { ok: false, error: ABORT_TEXT }
      if (timedOut) return { ok: false, error: timeoutErrorText(effectiveTimeout) }
      return { ok: false, error: messageOf(error) }
    }
  }

  const racers = []
  if (signal !== undefined) {
    racers.push(new Promise((resolve) => {
      onOuterAbort = () => {
        try { controller.abort(signal.reason) } catch { controller.abort() }
        resolve({ ok: false, error: ABORT_TEXT })
      }
      if (signal.aborted) onOuterAbort()
      else signal.addEventListener('abort', onOuterAbort, { once: true })
    }))
  }
  racers.push(new Promise((resolve) => {
    timer = setTimeout(() => {
      timedOut = true
      controller.abort(new Error('compaction summary timeout'))
      resolve({ ok: false, error: timeoutErrorText(effectiveTimeout) })
    }, effectiveTimeout)
    timer.unref?.()
  }))

  if (controller.signal.aborted) {
    clearTimeout(timer)
    if (onOuterAbort && signal) signal.removeEventListener('abort', onOuterAbort)
    return { ok: false, error: ABORT_TEXT }
  }

  try {
    racers.push(consume())
    return await Promise.race(racers)
  } finally {
    clearTimeout(timer)
    if (!controller.signal.aborted) controller.abort()
    if (onOuterAbort && signal) signal.removeEventListener('abort', onOuterAbort)
  }
}

function plainTextOfEvent(event) {
  const content = event?.data?.message?.content ?? event?.data?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.filter(b => b && (b.type === 'text' || b.kind === 'text') && typeof b.text === 'string').map(b => b.text).join('\n')
}

/**
 * 共享滚动摘要核心：turn-prefix（若有）→ 历史批次 initial/update 增量合并（支持空增量短路）→ 拼接。
 * 内部统一失败关闭并累计 usage/passes；外部包装按各自契约选择返回形状。
 */
async function executeSummaryKernel({
  guide, events, plan, focus = '', previousSummary, legacyTranscript,
  llm, selection, timeoutMs, batchTokens, modelContextWindow, sessionId, signal,
}) {
  const usage = { inputTokens: 0, outputTokens: 0 }
  let passes = 0

  const callOnce = async ({ mode, transcript, prev = '' }) => {
    if (signal?.aborted) return { ok: false, error: ABORT_TEXT }
    const { system, user } = buildCompactionPrompt({
      guide, transcript, focus, mode, previousSummary: prev,
    })
    const res = await callProgressModelOnce({ llm, selection, system, user, timeoutMs, sessionId, signal })
    if (!res.ok) return res
    if (res.usage && typeof res.usage === 'object') {
      if (Number.isFinite(res.usage.inputTokens)) usage.inputTokens += res.usage.inputTokens
      if (Number.isFinite(res.usage.outputTokens)) usage.outputTokens += res.usage.outputTokens
    }
    passes += 1
    const cleaned = stripMarkdownFence(res.text)
    if (cleaned === '') return { ok: false, error: emptySummaryErrorText('empty-after-clean') }
    return { ok: true, markdown: stripAgentPresetSections(cleaned) }
  }

  const baseOk = () => ({ passes, provider: selection.provider, model: selection.model, usage, maxTokens: selection.maxTokens })

  // 兼容路径：旧 summarizeForCompaction 传入已拼接 transcript 字符串时，按 token 派生的字符预算（非 6 万硬编码）切批滚动合并
  if (typeof legacyTranscript === 'string') {
    if (legacyTranscript.trim() === '') return { ok: false, error: '没有可压缩的对话内容（可压缩范围为空）' }
    const requested = Number.isFinite(batchTokens) && batchTokens > 0 ? batchTokens : DEFAULT_BATCH_TOKENS
    const effectiveBatchTokens = Number.isFinite(modelContextWindow) && modelContextWindow > 0
      ? Math.min(requested, Math.floor(modelContextWindow * 0.4))
      : requested
    const maxChars = Math.max(3_000, Math.floor(effectiveBatchTokens * 3))
    const segments = splitTranscriptIntoChunks(legacyTranscript, maxChars)
    let rolling = typeof previousSummary === 'string' ? previousSummary.trim() : ''
    for (const segment of segments) {
      if (segment.trim() === '') continue
      const mode = rolling !== '' ? 'update' : 'initial'
      const res = await callOnce({ mode, transcript: segment, prev: rolling })
      if (!res.ok) return { ok: false, error: res.error }
      rolling = res.markdown
    }
    if (rolling === '') return { ok: false, error: '没有可压缩的新增历史内容' }
    return { ok: true, markdown: rolling, ...baseOk() }
  }

  const requestedBatch = Number.isFinite(batchTokens) && batchTokens > 0 ? batchTokens : DEFAULT_BATCH_TOKENS
  const effectiveBatchTokens = Number.isFinite(modelContextWindow) && modelContextWindow > 0
    ? Math.min(requestedBatch, Math.floor(modelContextWindow * 0.4))
    : requestedBatch
  const singleToolMaxChars = Math.max(1, Math.floor(effectiveBatchTokens * 0.5 * 2.5))

  const shadowedSeqs = Array.isArray(plan?.shadowedSeqs) ? plan.shadowedSeqs : []
  const turnSplit = plan?.turnSplit ?? null
  const prefixSeqs = turnSplit && Array.isArray(turnSplit.prefixSeqs) ? turnSplit.prefixSeqs : []
  const prefixSet = new Set(prefixSeqs)

  // 1) 切开长回合的前半段：单独一次 turn-prefix 调用（失败则整体失败）
  let turnPrefixMarkdown = ''
  if (turnSplit && prefixSeqs.length > 0) {
    const prefixTranscript = serializeEventsForSummary(events, prefixSeqs, { singleToolMaxChars })
    if (prefixTranscript.trim() !== '') {
      const res = await callOnce({ mode: 'turn-prefix', transcript: prefixTranscript, prev: '' })
      if (!res.ok) return { ok: false, error: res.error }
      turnPrefixMarkdown = res.markdown
    }
  }

  // 2) 其余旧历史：提取上一轮摘要（显式 previousSummary 优先，否则取最后一个旧 <compacted-summary>/compact 节点）
  const historySeqs = shadowedSeqs.filter(seq => !prefixSet.has(seq))
  const bySeq = new Map()
  for (const event of Array.isArray(events) ? events : []) {
    if (event && Number.isInteger(event.seq)) bySeq.set(event.seq, event)
  }
  let extractedPrevious = ''
  const summaryNodeSeqs = new Set()
  for (const seq of historySeqs) {
    const event = bySeq.get(seq)
    if (isSummaryEvent(event)) {
      summaryNodeSeqs.add(seq)
      const body = extractSummaryBody(plainTextOfEvent(event))
      const cleanBody = stripAgentPresetSections(body)
      if (cleanBody !== '') extractedPrevious = cleanBody
    }
  }
  const explicitPrev = typeof previousSummary === 'string' ? stripAgentPresetSections(previousSummary) : ''
  const basePrevious = explicitPrev !== '' ? explicitPrev : extractedPrevious

  const freshHistorySeqs = historySeqs.filter(seq => !summaryNodeSeqs.has(seq) && bySeq.get(seq)?.data?.source?.kind !== MARKER_SOURCE_KIND)
  let historyMarkdown = ''

  if (freshHistorySeqs.length === 0) {
    if (basePrevious !== '') {
      historyMarkdown = basePrevious // 空增量短路：不重写旧摘要
    } else if (turnPrefixMarkdown !== '') {
      historyMarkdown = ''
    } else {
      return { ok: false, error: '没有可压缩的新增历史内容' }
    }
  } else {
    const batches = groupEventsIntoSummaryBatches(events, freshHistorySeqs, { maxBatchTokens: effectiveBatchTokens })
    let rolling = basePrevious
    for (const batchSeqs of batches) {
      if (signal?.aborted) return { ok: false, error: ABORT_TEXT }
      const serialized = serializeEventsForSummary(events, batchSeqs, { singleToolMaxChars })
      if (serialized.trim() === '') continue
      const mode = rolling !== '' ? 'update' : 'initial'
      const res = await callOnce({ mode, transcript: serialized, prev: rolling })
      if (!res.ok) return { ok: false, error: res.error }
      rolling = res.markdown
    }
    historyMarkdown = rolling
  }

  let markdown
  if (turnPrefixMarkdown !== '') {
    markdown = historyMarkdown !== ''
      ? `${historyMarkdown}\n\n---\n\n## Turn Context (split turn)\n\n${turnPrefixMarkdown}`
      : turnPrefixMarkdown
  } else {
    markdown = historyMarkdown
  }
  if (markdown.trim() === '') return { ok: false, error: emptySummaryErrorText('empty-result') }
  return { ok: true, markdown, ...baseOk() }
}

/**
 * 共享进度摘要内核入口（手动 /kt-rewind compact 与引擎接管、后台预写共用）。
 * 返回纯进度摘要 Markdown（不含硬规则原话区、文件清单、机械保留附录，也不套 <compacted-summary> 标签——外层由 Lead 拼接）。
 * @param {{
 *   ctx: any, dataDir: string, sessionId?: string, events: readonly any[], plan: { shadowedSeqs: number[], turnSplit?: null | { turnStartSeq: number, cutSeq: number, prefixSeqs: number[] } },
 *   focus?: string, previousSummary?: string, timeoutMs?: number, batchTokens?: number, modelContextWindow?: number,
 *   warn?: (message: string) => void, signal?: AbortSignal,
 * }} input - 输入。
 * @returns {Promise<{ok: true, markdown: string, passes: number, provider: string, model: string, usage: {inputTokens: number, outputTokens: number}} | {ok: false, error: string}>}
 */
export async function runProgressSummary({
  ctx, dataDir, sessionId, events, plan, focus = '', previousSummary,
  timeoutMs = SUMMARY_TIMEOUT_MS, batchTokens = DEFAULT_BATCH_TOKENS, modelContextWindow,
  warn = () => {}, signal,
}) {
  try {
    if (signal?.aborted) return { ok: false, error: ABORT_TEXT }
    const guideResult = await readCompactionGuide({ dataDir, warn })
    if (!guideResult.ok) return { ok: false, error: guideResult.error }
    const llm = getService(ctx, 'llm')
    if (!isLlmLike(llm)) return { ok: false, error: 'LLM 服务不可用' }
    const selection = resolveSummarySelection(ctx)
    if (selection.error) return { ok: false, error: selection.error }
    const core = await executeSummaryKernel({
      guide: guideResult.guide, events, plan, focus, previousSummary,
      llm, selection, timeoutMs, batchTokens, modelContextWindow, sessionId, signal,
    })
    if (!core.ok) return { ok: false, error: core.error }
    return {
      ok: true,
      markdown: core.markdown,
      passes: core.passes,
      provider: core.provider,
      model: core.model,
      usage: core.usage,
    }
  } catch (error) {
    return { ok: false, error: signal?.aborted ? ABORT_TEXT : messageOf(error) }
  }
}

/**
 * 旧手动压缩摘要接口兼容包装：内部调用共享内核（不再拼 preservationAppendix）。
 * 支持直接传 { events, plan }（新风格）或 { transcript }（过渡风格），返回 { ok:true, doc, guideSource, chunks }。
 * @param {any} input - 入参。
 * @returns {Promise<{ok: true, doc: string, guideSource: string, chunks: number} | {ok: false, error: string}>}
 */
export async function summarizeForCompaction({
  ctx, dataDir, transcript, events, plan, sessionId, focus, previousSummary, signal,
  warn, timeoutMs = SUMMARY_TIMEOUT_MS, batchTokens = DEFAULT_BATCH_TOKENS, modelContextWindow,
}) {
  try {
    if (signal?.aborted) return { ok: false, error: ABORT_TEXT }
    const guideResult = await readCompactionGuide({ dataDir, warn })
    if (!guideResult.ok) return guideResult
    const llm = getService(ctx, 'llm')
    if (!isLlmLike(llm)) return { ok: false, error: 'LLM 服务不可用' }
    const selection = resolveSummarySelection(ctx)
    if (selection.error) return { ok: false, error: selection.error }

    const hasEventPlan = Array.isArray(events) && plan !== null && typeof plan === 'object'
    if (!hasEventPlan && (typeof transcript !== 'string' || transcript.trim() === '')) {
      return { ok: false, error: '没有可压缩的对话内容（可压缩范围为空）' }
    }
    const core = await executeSummaryKernel({
      guide: guideResult.guide,
      events, plan,
      legacyTranscript: hasEventPlan ? undefined : transcript,
      focus: focus ?? '', previousSummary,
      llm, selection, timeoutMs, batchTokens, modelContextWindow, sessionId, signal,
    })
    if (!core.ok) return { ok: false, error: core.error }
    return { ok: true, doc: core.markdown, guideSource: guideResult.source, chunks: Math.max(1, core.passes) }
  } catch (error) {
    return { ok: false, error: messageOf(error) }
  }
}

/**
 * 旧原生压缩器接管接口兼容包装：内部调用共享内核（不拼机械保留附录），保留旧的外层 result 字段与模型失败抛错语义
 * （max-tokens 抛带 noFallback=true 的错误，避免旧宿主包装回退原生重复计费）。
 * @param {{ctx: any, engine: any, input: any, agent: any, signal?: AbortSignal, dataDir: string, warn?: (message: string) => void}} args - 输入。
 * @returns {Promise<{ok: true, result: any} | {ok: false, error: string}>} 结果。
 */
export async function summarizeEngineWithGuide({ ctx, engine, input, agent, signal, dataDir, warn }) {
  const guideResult = await readCompactionGuide({ dataDir, warn })
  if (!guideResult.ok) return guideResult
  const policy = resolveEnginePolicy(ctx, engine, agent)
  if (policy === undefined) return { ok: false, error: '无法确定压缩使用的 provider/model' }
  const selection = { provider: policy.provider, model: policy.model, maxTokens: Math.min(policy.maxTokens, SAFE_SUMMARY_MAX_TOKENS) }
  let llm
  try { llm = engine?.ctx?.get?.('llm') ?? getService(ctx, 'llm') } catch { llm = getService(ctx, 'llm') }
  if (!isLlmLike(llm)) return { ok: false, error: 'LLM stream 不可用' }

  const rawMessages = Array.isArray(input?.messages) ? input.messages : []
  const events = []
  for (let index = 0; index < rawMessages.length; index += 1) {
    const message = rawMessages[index]
    if (!message || message.role === 'system' || message.role === 'developer') continue
    const seq = index + 1
    if (message.role === 'assistant') {
      events.push({ type: 'assistant/message', seq, data: { message: { role: 'assistant', content: message.content, source: message.source } } })
    } else if (message.role === 'tool') {
      const nestedCallId = Array.isArray(message.content)
        ? message.content.find(block => block?.type === 'tool-result')?.toolCallId
        : undefined
      events.push({
        type: 'tool/result', seq,
        data: { message: { role: 'tool', toolCallId: message.toolCallId ?? message.source?.callId ?? nestedCallId, source: message.source, content: message.content } },
      })
    } else {
      events.push({ type: 'user/message', seq, data: { role: 'user', content: message.content, source: message.source ?? { kind: 'user' } } })
    }
  }
  const plan = { shadowedSeqs: events.map(event => event.seq), turnSplit: null }
  const modelContextWindow = Number.isFinite(input?.modelContextWindow)
    ? input.modelContextWindow
    : (Number.isFinite(engine?.config?.contextWindow) ? engine.config.contextWindow : undefined)

  const core = await executeSummaryKernel({
    guide: guideResult.guide, events, plan, focus: '', llm, selection,
    timeoutMs: SUMMARY_TIMEOUT_MS, batchTokens: DEFAULT_BATCH_TOKENS, modelContextWindow,
    sessionId: agent?.session?.id, signal,
  })
  if (!core.ok) {
    if (signal?.aborted || core.error === ABORT_TEXT) {
      const abortError = new Error(core.error)
      abortError.name = 'AbortError'
      throw abortError
    }
    const error = new Error(core.error)
    if (/max-tokens/u.test(core.error)) error.noFallback = true
    throw error
  }
  return {
    ok: true,
    result: {
      summary: [{ type: 'text', text: core.markdown }],
      rawOutput: [{ type: 'text', text: core.markdown }],
      llmStreamCall: true,
      provider: selection.provider,
      model: selection.model,
      maxTokens: selection.maxTokens,
      ...(core.usage !== undefined ? { usage: core.usage } : {}),
    },
  }
}
