// lib/compaction-host.mjs — 压缩交接文档的模型调用与指南文档读取（宿主侧）。

import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { BlockAssembler, createUserMessage } from '@deepseek-ai/dsh-llm'
import { buildCompactionPrompt } from './compaction.mjs'
import { messageOf } from './errors.mjs'

const SUMMARY_TIMEOUT_MS = 60_000
const PACKAGED_GUIDE = fileURLToPath(new URL('../docs/compaction-guide.md', import.meta.url))
const GUIDE_OVERRIDE_FILENAME = 'compaction-guide.md'

/**
 * 读取压缩指南文档：优先用户自定义 `<dataDir>/compaction-guide.md`，否则用包内 docs/compaction-guide.md。
 * @param {{dataDir: string, warn?: (message: string) => void}} deps - 依赖。
 * @returns {Promise<{ok: true, guide: string, source: string} | {ok: false, error: string}>} 结果。
 */
export async function readCompactionGuide({ dataDir, warn }) {
  const override = path.join(String(dataDir ?? ''), GUIDE_OVERRIDE_FILENAME)
  try {
    const guide = await fs.readFile(override, 'utf8')
    if (guide.trim() !== '') return { ok: true, guide, source: override }
  } catch (error) {
    if (/** @type {{code?: string}} */ (error).code !== 'ENOENT') warn?.(`读取自定义压缩指南失败，改用内置指南：${messageOf(error)}`)
  }
  try {
    const guide = await fs.readFile(PACKAGED_GUIDE, 'utf8')
    if (guide.trim() === '') return { ok: false, error: '内置压缩指南文档为空' }
    return { ok: true, guide, source: PACKAGED_GUIDE }
  } catch (error) {
    return { ok: false, error: `读取内置压缩指南文档失败：${messageOf(error)}` }
  }
}

/**
 * 用默认模型单次调用生成压缩交接文档（失败返回错误；绝不修改会话）。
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
