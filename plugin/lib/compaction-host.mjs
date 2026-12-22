// lib/compaction-host.mjs — 压缩交接文档的指南读取、模型调用（手动命令 + 原生压缩器钩子）。

import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { BlockAssembler, createUserMessage } from '@deepseek-ai/dsh-llm'
import { buildCompactionPrompt } from './compaction.mjs'
import { messageOf } from './errors.mjs'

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
  const extra = `\n\n---\n\n## 用户自定义保留要求（必须逐条遵守；与上文规则冲突时以本节为准）\n\n${notes.trim()}\n`
  return { ok: true, guide: `${base}${extra}`, source: `${PACKAGED_GUIDE} + ${preservePath}`, preservePath, preserveUsed: true }
}

/**
 * 原生压缩器钩子模式下的最终指令：保留对话前缀缓存，在末尾追加指南作为压缩指令。
 * @param {string} guide - 指南文档（含用户自定义保留要求）。
 * @returns {string} 指令文本。
 */
export function buildEngineCompactionInstruction(guide) {
  return [
    String(guide ?? '').trim(),
    '',
    '---',
    '',
    '输出要求：只输出一份中文 Markdown 交接文档（严格按指南模板的章节），不要用代码围栏包整篇文档，不要输出任何前言、后语或工具调用。',
    '如果记录里没有〔seq:N〕编号，请给出可用于 kt_recall 关键词检索的原文短语/标识符（路径、命令、错误码、文件名、数字、用户原话），代替证据编号。',
  ].join('\n')
}

/**
 * 解析原生压缩器本次应使用的 provider/model（与 BasicCompactionEngine 的顺序对齐：显式配置 → 最新请求头 → agent options → 默认模型选择）。
 * @param {any} ctx - 插件上下文（fallback 取默认模型）。
 * @param {any} engine - 原生 BasicCompactionEngine 实例。
 * @param {any} agent - agent。
 * @returns {{provider: string, model: string} | undefined} 路由。
 */
export function resolveEngineRoute(ctx, engine, agent) {
  const config = engine?.config ?? {}
  const complete = (provider, model) => typeof provider === 'string' && provider !== '' && typeof model === 'string' && model !== ''
    ? { provider, model }
    : undefined
  const configured = complete(config.summarizationProvider, config.summarizationModel)
  if (configured !== undefined) return configured
  let header
  try { header = agent?.session?.requestHeader?.() } catch { header = undefined }
  const fromHeader = complete(header?.config?.provider, header?.config?.model)
  if (fromHeader !== undefined) return fromHeader
  const fromOptions = complete(agent?.options?.provider, agent?.options?.model)
  if (fromOptions !== undefined) return fromOptions
  try {
    const defaults = ctx.get('agentDefaultModel')
    const selection = typeof defaults?.currentSelection === 'function' ? defaults.currentSelection() : undefined
    const fromDefault = complete(selection?.provider, selection?.model)
    if (fromDefault !== undefined) return fromDefault
  } catch {
    // 默认模型不可用时返回 undefined，由调用方回退原生摘要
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
  const route = resolveEngineRoute(ctx, engine, agent)
  if (route === undefined) return { ok: false, error: '无法确定压缩使用的 provider/model' }
  const llm = engine?.ctx?.llm ?? ctx.get('llm')
  if (llm === undefined || typeof llm.stream !== 'function') return { ok: false, error: 'LLM stream 不可用' }
  const configuredMax = Number(engine?.config?.maxTokens)
  const maxTokens = Number.isFinite(configuredMax) && configuredMax > 0 ? Math.min(Math.trunc(configuredMax), 8192) : 8192
  const messages = [
    ...(Array.isArray(input?.messages) ? input.messages : []),
    { role: 'user', content: [{ type: 'text', text: buildEngineCompactionInstruction(guideResult.guide) }] },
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
  if (finish?.kind === 'error' || finish?.kind === 'aborted') {
    const failure = finish.failure ?? {}
    const detail = [typeof failure.code === 'string' ? failure.code : '', typeof failure.message === 'string' ? failure.message : '']
      .filter(part => part !== '')
      .join(' — ')
    throw new Error(`guided compaction failed (${finish.kind}${detail !== '' ? `: ${detail}` : ''})`)
  }
  if (finish?.kind === 'max-tokens') throw new Error('guided compaction summary truncated at the token cap')
  const rawOutput = assembler.blocks()
  if (rawOutput.some(block => block?.type === 'image')) throw new Error('compaction summary cannot contain image output')
  const summary = rawOutput.filter(block => block?.type === 'text' && typeof block.text === 'string')
  if (!summary.some(block => block.text.trim() !== '')) throw new Error('guided compaction produced no text summary content')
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
export async function summarizeForCompaction({ ctx, dataDir, transcript, focus, warn, timeoutMs = SUMMARY_TIMEOUT_MS }) {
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
    const { system, user } = buildCompactionPrompt({ guide: guideResult.guide, transcript, focus })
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
      const doc = assembler.blocks()
        .filter(block => block?.type === 'text' && typeof block.text === 'string')
        .map(block => block.text)
        .join('')
        .trim()
      if (doc === '') {
        if (finish && (finish.kind === 'error' || finish.kind === 'aborted')) {
          const failure = finish.failure ?? {}
          const detail = [typeof failure.code === 'string' ? failure.code : '', typeof failure.message === 'string' ? failure.message : '']
            .filter(part => part !== '')
            .join(' — ')
          return { ok: false, error: `模型调用失败（${finish.kind}${detail !== '' ? `：${detail}` : ''}）` }
        }
        return { ok: false, error: `模型返回空交接文档（finish: ${finish && typeof finish.kind === 'string' ? finish.kind : 'unknown'}）` }
      }
      return { ok: true, doc, guideSource: guideResult.source }
    } finally {
      clearTimeout(timer)
    }
  } catch (error) {
    return { ok: false, error: messageOf(error) }
  }
}
