// lib/compaction-host.mjs — 压缩交接文档的指南读取、模型调用（手动命令 + 原生压缩器钩子）。

import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { BlockAssembler, createUserMessage } from '@deepseek-ai/dsh-llm'
import { buildCompactionPrompt } from './compaction.mjs'
import { messageOf } from './errors.mjs'
import {
  buildPreservationAppendix,
  collectPreservationFromMessages,
  trimToolMessagesForSummarization,
} from './preservation.mjs'

const SUMMARY_TIMEOUT_MS = 60_000
const PACKAGED_GUIDE = fileURLToPath(new URL('../docs/compaction-guide.md', import.meta.url))
/** 用户自定义保留要求文档（可选，追加到内置指南之后）。 */
export const COMPACTION_PRESERVE_FILENAME = 'compaction-preserve.md'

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
 * 原生压缩器钩子模式下的最终指令：保留对话前缀缓存，在末尾追加指南作为压缩指令。
 * @param {string} guide - 指南文档（含用户自定义保留要求）。
 * @returns {string} 指令文本。
 */
export function buildEngineCompactionInstruction(guide, options = {}) {
  const preserved = typeof options?.preservationAppendix === 'string' ? options.preservationAppendix.trim() : ''
  const lines = [
    String(guide ?? '').trim(),
    '',
    '---',
    '',
    'OUTPUT REQUIREMENTS: Output ONLY the Markdown handoff document using the exact section headings and order from the guide. Write it in the primary language of the conversation; keep verbatim quotes, working rules, user-pinned items, and identifiers in their original language. Do not wrap the entire document in code fences. Do not call any tool or add commentary.',
    'If the conversation has no 〔seq:N〕 markers, record searchable verbatim keywords/phrases for kt_recall (file paths, commands, error codes, identifiers, exact numbers, user quotes) in the Evidence Index instead.',
  ]
  if (preserved !== '') {
    lines.push('', '---', '', '## Deterministically preserved items (already extracted by the engine; include them verbatim in your handoff)', '', preserved)
  }
  return lines.join('\n')
}

/**
 * 从完整事件日志里取最近一条助手消息记录的 provider/model（对齐宿主 answeredRoute 投影的用途）。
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

/**
 * @param {unknown} provider - provider。
 * @param {unknown} model - model。
 * @returns {{provider: string, model: string} | undefined} 完整路由。
 */
function completeRouteOf(provider, model) {
  return typeof provider === 'string' && provider !== '' && typeof model === 'string' && model !== ''
    ? { provider, model }
    : undefined
}

/**
 * 解析原生压缩器的摘要路由与输出上限：与 BasicCompactionEngine 对齐——
 * 会话目标路由（最近助手消息 → 最新请求头 → agent options → 默认模型选择），
 * 再按 modelPolicies 中匹配该目标的策略取 summarizationProvider/Model/maxTokens，最后用顶层配置兜底。
 * @param {any} ctx - 插件上下文（fallback 取默认模型）。
 * @param {any} engine - 原生 BasicCompactionEngine 实例。
 * @param {any} agent - agent。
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
  const maxTokens = Number.isFinite(configuredMax) && configuredMax > 0 ? Math.min(Math.trunc(configuredMax), 8192) : 8192
  return { provider: route.provider, model: route.model, maxTokens }
}

/**
 * 解析原生压缩器本次应使用的 provider/model（保留旧导出名；内部使用 resolveEnginePolicy）。
 * @param {any} ctx - 插件上下文。
 * @param {any} engine - 原生 BasicCompactionEngine 实例。
 * @param {any} agent - agent。
 * @returns {{provider: string, model: string} | undefined} 路由。
 */
export function resolveEngineRoute(ctx, engine, agent) {
  const policy = resolveEnginePolicy(ctx, engine, agent)
  return policy === undefined ? undefined : { provider: policy.provider, model: policy.model }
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
  if (finish.kind === 'error' || finish.kind === 'aborted') {
    const failure = finish.failure ?? {}
    const detail = [typeof failure.code === 'string' ? failure.code : '', typeof failure.message === 'string' ? failure.message : '']
      .filter(part => part !== '')
      .join(' — ')
    return `${label}失败（${finish.kind}${detail !== '' ? `：${detail}` : ''}）`
  }
  return undefined
}

/**
 * 用指南文档生成原生压缩器所需的 SummaryResult（保持前缀 messages + tools + toolHistory，仅末尾指令替换；不运行 agent loop）。
 * 前置条件失败（指南/路由/LLM 不可用）返回 {ok:false}，调用方可回退原生摘要；模型流错误直接抛出。
 * @param {{ctx: any, engine: any, input: any, agent: any, signal?: AbortSignal, dataDir: string, warn?: (message: string) => void}} args - 输入。
 * @returns {Promise<{ok: true, result: any} | {ok: false, error: string}>} 结果。
 */
export async function summarizeEngineWithGuide({ ctx, engine, input, agent, signal, dataDir, warn }) {
  const guideResult = await readCompactionGuide({ dataDir, warn })
  if (!guideResult.ok) return guideResult
  const policy = resolveEnginePolicy(ctx, engine, agent)
  if (policy === undefined) return { ok: false, error: '无法确定压缩使用的 provider/model' }
  const route = { provider: policy.provider, model: policy.model }
  let llm
  try { llm = engine?.ctx?.get?.('llm') ?? ctx.get('llm') } catch { llm = ctx.get('llm') }
  if (llm === undefined || typeof llm.stream !== 'function') return { ok: false, error: 'LLM stream 不可用' }
  const rawMessages = Array.isArray(input?.messages) ? input.messages : []
  const preservation = collectPreservationFromMessages(rawMessages)
  const promptAppendix = buildPreservationAppendix(preservation)
  // 给模型输出留出空间：确定性附录会作为摘要内容的一部分保留，模型输出上限相应扣减（最低 1024）。
  const appendixChars = Array.from(promptAppendix).length
  const maxTokens = appendixChars === 0 ? policy.maxTokens : Math.max(1024, policy.maxTokens - Math.min(4096, appendixChars))
  const messages = [
    ...trimToolMessagesForSummarization(rawMessages),
    { role: 'user', content: [{ type: 'text', text: buildEngineCompactionInstruction(guideResult.guide, { preservationAppendix: promptAppendix }) }] },
  ]
  const options = {
    provider: route.provider,
    model: route.model,
    messages,
    ...(input?.tools === undefined ? {} : { tools: [...input.tools] }),
    ...(typeof agent?.session?.toolHistory === 'function' ? { toolHistory: agent.session.toolHistory() } : {}),
    maxTokens,
    ...(agent?.session?.id === undefined ? {} : { sessionId: agent.session.id }),
    purpose: 'compaction',
    ...(signal === undefined ? {} : { signal }),
  }
  const assembler = new BlockAssembler()
  for await (const chunk of llm.stream(options)) assembler.push(chunk)
  const finish = assembler.finish
  const failureText = finishFailureText(finish, 'guide 压缩摘要')
  if (failureText !== undefined) throw new Error(failureText)
  const rawOutput = assembler.blocks()
  if (rawOutput.some(block => block?.type === 'image')) throw new Error('compaction summary cannot contain image output')
  const summary = rawOutput.filter(block => block?.type === 'text' && typeof block.text === 'string')
  if (!summary.some(block => block.text.trim() !== '')) throw new Error('guided compaction produced no text summary content')
  // 只在对应受保护节里已逐字出现的项才跳过；模型放错章节或漏写的内容由引擎机械补到附录（根治模型不听话）。
  const outputAppendix = buildPreservationAppendix(preservation, { existingText: summary.map(block => block.text).join('\n') })
  if (outputAppendix !== '') summary.push({ type: 'text', text: `\n\n${outputAppendix}\n` })
  return {
    ok: true,
    result: {
      summary,
      rawOutput,
      llmStreamCall: true,
      provider: route.provider,
      model: route.model,
      maxTokens,
      ...(assembler.usage === undefined ? {} : { usage: assembler.usage }),
    },
  }
}

/**
 * 用默认模型单次调用生成压缩交接文档（手动 /kt-rewind compact；失败返回错误；绝不修改会话）。
 * @param {{
 *   ctx: any,
 *   dataDir: string,
 *   transcript: string,
 *   focus?: string,
 *   warn?: (message: string) => void,
 *   timeoutMs?: number,
 * }} input - 输入。
 * @returns {Promise<{ok: true, doc: string, guideSource: string} | {ok: false, error: string}>} 结果。
 */
export async function summarizeForCompaction({ ctx, dataDir, transcript, focus, preservation, preservationAppendix, warn, timeoutMs = SUMMARY_TIMEOUT_MS }) {
  try {
    if (typeof transcript !== 'string' || transcript.trim() === '') return { ok: false, error: '没有可压缩的对话内容（可压缩范围为空）' }
    const guideResult = await readCompactionGuide({ dataDir, warn })
    if (!guideResult.ok) return guideResult
    const llm = ctx.get('llm')
    const defaults = ctx.get('agentDefaultModel')
    if (llm === undefined || typeof llm.prepareCall !== 'function') return { ok: false, error: 'LLM 服务不可用' }
    if (defaults === undefined || typeof defaults.currentSelection !== 'function') return { ok: false, error: '默认模型选择不可用（agentDefaultModel）' }
    const selection = defaults.currentSelection()
    if (selection === null || typeof selection !== 'object'
      || typeof selection.provider !== 'string' || selection.provider === ''
      || typeof selection.model !== 'string' || selection.model === '') {
      return { ok: false, error: '默认模型未配置（provider/model 为空）' }
    }
    const promptAppendix = preservation !== undefined
      ? buildPreservationAppendix(preservation)
      : (typeof preservationAppendix === 'string' ? preservationAppendix : '')
    const { system, user } = buildCompactionPrompt({ guide: guideResult.guide, transcript, focus, preservationAppendix: promptAppendix })
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error('压缩交接文档生成超时')), timeoutMs)
    timer.unref?.()
    try {
      const call = await llm.prepareCall({
        provider: selection.provider,
        model: selection.model,
        maxTokens: 4096,
      }, controller.signal)
      const options = {
        ...call.config,
        messages: [createUserMessage({ content: [{ type: 'text', text: user }], source: { kind: 'user' } })],
        system,
        signal: controller.signal,
      }
      const assembler = new BlockAssembler()
      for await (const chunk of call.stream(options)) {
        controller.signal.throwIfAborted()
        assembler.push(chunk)
      }
      const finish = assembler.finish
      const failureText = finishFailureText(finish, '压缩模型调用')
      if (failureText !== undefined) return { ok: false, error: failureText }
      const doc = assembler.blocks()
        .filter(block => block?.type === 'text' && typeof block.text === 'string')
        .map(block => block.text)
        .join('')
        .trim()
      if (doc === '') {
        return { ok: false, error: `模型返回空交接文档（finish: ${finish && typeof finish.kind === 'string' ? finish.kind : 'unknown'}）` }
      }
      const preserved = preservation !== undefined
        ? buildPreservationAppendix(preservation, { existingText: doc })
        : (promptAppendix !== '' && !doc.includes(promptAppendix) ? promptAppendix : '')
      const finalDoc = preserved === '' ? doc : `${doc}\n\n${preserved}`
      return { ok: true, doc: finalDoc, guideSource: guideResult.source }
    } finally {
      clearTimeout(timer)
    }
  } catch (error) {
    return { ok: false, error: messageOf(error) }
  }
}
