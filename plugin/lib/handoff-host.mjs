// lib/handoff-host.mjs — 对话交接宿主实现（创建新会话、摘要、工具/命令/remote 共用）。
//
// 依赖通过 deps 注入：ctx、getLive、warn。所有失败都转成结构化结果（remote）
// 或抛出可读错误（命令/工具由上层包装）。

import { randomUUID } from 'node:crypto'
import { appendPluginRecord } from '@deepseek-ai/dsh-session-store'
import { BlockAssembler, createUserMessage } from '@deepseek-ai/dsh-llm'
import { HANDOFF_RECORD_TYPE } from './constants.mjs'
import { messageOf } from './errors.mjs'
import {
  HANDOFF_MAX_INPUT_CHARS,
  buildFallbackHandoff,
  buildHandoffSummaryPrompt,
  checkHandoffSourceHeader,
  composeHandoffFirstMessage,
  composeHandoffTitle,
  normalizeRequestedTitle,
  redactSecrets,
  transcriptFromEvents,
  truncateChars,
} from './handoff.mjs'

const SUMMARY_TIMEOUT_MS = 60_000
const MAX_FOCUS_CHARS = 2_000

/** 兼容老宿主的会话事件快照。 */
function eventsOf(session) {
  if (session === undefined || session === null) return []
  if (typeof session.snapshotEvents === 'function') return session.snapshotEvents()
  return Array.isArray(session.events) ? session.events : []
}

/**
 * @param {{
 *   ctx: any,
 *   getLive: () => any,
 *   warn: (message: string) => void,
 * }} deps - 依赖。
 */
export function createHandoffHost(deps) {
  const { ctx, getLive, warn } = deps
  /** 取活动的宿主会话对象（不存在/不可解析返回 undefined）。 */
  const liveSessionOf = (id) => {
    try {
      const direct = ctx.sessions?.get?.(id)
      if (direct !== undefined) return direct
    } catch {
      // fallthrough
    }
    try {
      return ctx.get?.('sessions')?.get?.(id)
    } catch {
      return undefined
    }
  }

  /** 读一个会话（冷/热均可）的 header、事件与标题。 */
  async function resolveSource(sessionId) {
    const id = String(sessionId ?? '')
    if (id === '') throw new Error('sessionId 必须是非空字符串')
    let header
    let events
    let title = ''
    const query = ctx.get('sessionQuery')
    if (query && typeof query.readSession === 'function') {
      let snapshot
      try {
        snapshot = await query.readSession(id)
      } catch (error) {
        snapshot = undefined
        // 只有 live 可用于兜底时才忽略查询错误
        const live = liveSessionOf(id)
        if (live === undefined) throw new Error(`读取来源会话失败：${messageOf(error)}`)
      }
      if (snapshot !== undefined && snapshot !== null) {
        header = snapshot.session
        events = Array.isArray(snapshot.events) ? snapshot.events : []
      }
      if (header !== undefined && typeof query.readTitle === 'function') {
        try {
          const result = await query.readTitle(id)
          if (typeof result === 'string') title = result
          else if (result && typeof result.title === 'string') title = result.title
        } catch {
          // 标题不是必需的
        }
      }
    }
    if (header === undefined) {
      const live = liveSessionOf(id)
      if (live === undefined) throw new Error(`找不到会话 ${id}`)
      header = live.header ?? { id }
      events = eventsOf(live)
    }
    return { header, events, title, sessionId: id }
  }

  /** 默认模型单次调用生成交接摘要。 */
  async function summarize({ title, transcript, focus, timeoutMs = SUMMARY_TIMEOUT_MS }) {
    const llm = ctx.get('llm')
    const defaults = ctx.get('agentDefaultModel')
    if (llm === undefined || typeof llm.prepareCall !== 'function') throw new Error('LLM 服务不可用')
    if (defaults === undefined || typeof defaults.currentSelection !== 'function') throw new Error('默认模型选择不可用（agentDefaultModel）')
    const selection = defaults.currentSelection()
    if (selection === null || typeof selection !== 'object'
      || typeof selection.provider !== 'string' || selection.provider === ''
      || typeof selection.model !== 'string' || selection.model === '') {
      throw new Error('默认模型未配置（provider/model 为空）')
    }
    const { system, user } = buildHandoffSummaryPrompt({ title, transcript, focus })
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error('交接摘要超时')), timeoutMs)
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
      const text = assembler.blocks()
        .filter(block => block?.type === 'text' && typeof block.text === 'string')
        .map(block => block.text)
        .join('')
        .trim()
      if (text === '') {
        if (finish && (finish.kind === 'error' || finish.kind === 'aborted')) {
          const failure = finish.failure ?? {}
          const detail = [typeof failure.code === 'string' ? failure.code : '', typeof failure.message === 'string' ? failure.message : '']
            .filter(part => part !== '')
            .join(' — ')
          throw new Error(`模型调用失败（${finish.kind}${detail !== '' ? `：${detail}` : ''}）`)
        }
        throw new Error(`模型返回空摘要（finish: ${finish && typeof finish.kind === 'string' ? finish.kind : 'unknown'}）`)
      }
      return text
    } finally {
      clearTimeout(timer)
    }
  }

  /** 在来源会话所在 workspace 新建普通会话并发送首条消息。 */
  async function createHandoffSession({ sourceHeader, sourceSessionId, title, firstMessage }) {
    const controller = ctx.get('sessionController')
    if (controller === undefined || typeof controller.create !== 'function') {
      throw new Error('sessionController 服务不可用，无法创建新会话')
    }
    if (typeof controller.prompt !== 'function') throw new Error('sessionController.prompt 不可用')
    const registry = ctx.get('workspaceRegistry')
    let workspaceId
    if (registry !== undefined && typeof registry.list === 'function') {
      for (const workspace of registry.list()) {
        if (Array.isArray(workspace?.sessionIds) && workspace.sessionIds.includes(sourceSessionId)) {
          workspaceId = workspace.id
          break
        }
      }
    }
    const request = {}
    if (workspaceId !== undefined) request.workspaceId = workspaceId
    else if (typeof sourceHeader?.cwd === 'string' && sourceHeader.cwd !== '') request.cwd = sourceHeader.cwd
    const preset = typeof sourceHeader?.agentPreset === 'string' && sourceHeader.agentPreset !== '' ? sourceHeader.agentPreset : undefined
    let created
    try {
      created = await controller.create(preset === undefined ? request : { ...request, agentPreset: preset })
    } catch (error) {
      if (preset === undefined) throw error
      // 预设可能已失效：按默认预设重试一次
      created = await controller.create(request)
    }
    const newId = String(created?.sessionId ?? '')
    if (newId === '') throw new Error('sessionController.create 未返回 sessionId')
    let warning = ''
    if (typeof controller.rename === 'function') {
      try {
        await controller.rename({ sessionId: newId, title })
      } catch (error) {
        warning = `新会话标题写入失败（${messageOf(error)}），会话已创建`
      }
    }
    const signal = new AbortController().signal
    await controller.prompt({
      requestId: randomUUID(),
      sessionId: newId,
      mode: 'queue',
      content: [{ type: 'text', text: firstMessage }],
    }, signal)
    return { sessionId: newId, title, warning }
  }

  /** 向来源会话追加仅日志的自动打开提示（失败只警告，不影响已创建的会话）。 */
  function notifySource(sourceSession, payload) {
    if (sourceSession === undefined || sourceSession === null) return
    try {
      appendPluginRecord(sourceSession, HANDOFF_RECORD_TYPE, payload)
    } catch (error) {
      warn(`handoff record append failed: ${messageOf(error)}`)
    }
  }

  /**
   * 以显式交接正文（LLM 工具 / 已有 handoff）创建新会话。
   * @returns {Promise<{ok: true, sessionId: string, title: string, warning?: string} | {ok: false, error: string}>}
   */
  async function handoffWithContent(input) {
    const live = getLive()
    if (live.handoffEnabled === false) return { ok: false, error: '交接功能已在设置中禁用（handoffEnabled=false）' }
    const handoff = typeof input?.handoff === 'string' ? input.handoff : ''
    const task = typeof input?.task === 'string' ? input.task : ''
    if (handoff.trim() === '' && task.trim() === '') return { ok: false, error: 'handoff 与 task 至少一个非空' }
    const composed = composeHandoffFirstMessage({ handoff, task, sourceSessionId: typeof input?.sourceSessionId === 'string' ? input.sourceSessionId : '', maxBytes: live.handoffMaxBytes })
    if (composed.text === '') return { ok: false, error: '交接内容为空' }
    let sourceTitle = typeof input?.sourceTitle === 'string' ? input.sourceTitle : ''
    if (sourceTitle === '' && input?.sourceSessionId) {
      try {
        const q = ctx.get('sessionQuery')
        if (q && typeof q.readTitle === 'function') {
          const t = await q.readTitle(String(input.sourceSessionId))
          sourceTitle = typeof t === 'string' ? t : (typeof t?.title === 'string' ? t.title : '')
        }
      } catch {
        sourceTitle = ''
      }
    }
    const title = normalizeRequestedTitle(input?.requestedTitle) ?? composeHandoffTitle(sourceTitle, Date.now())
    try {
      const created = await createHandoffSession({
        sourceHeader: input?.sourceHeader,
        sourceSessionId: String(input?.sourceSessionId ?? ''),
        title,
        firstMessage: composed.text,
      })
      const warningParts = []
      if (composed.truncated) warningParts.push(`交接正文超过上限（${live.handoffMaxBytes} 字节），已截断`)
      if (created.warning !== '') warningParts.push(created.warning)
      if (input?.notifySourceSession !== undefined && input?.notifySourceSession !== null) {
        notifySource(input.notifySourceSession, { to: created.sessionId, title: created.title, open: live.handoffAutoOpen === true })
      }
      return {
        ok: true,
        sessionId: created.sessionId,
        title: created.title,
        ...(warningParts.length > 0 ? { warning: warningParts.join('；') } : {}),
      }
    } catch (error) {
      return { ok: false, error: messageOf(error) }
    }
  }

  /**
   * 来源会话 → 摘要（或降级节选）→ 新会话。remote 右击、/kt-handoff 命令共用。
   * @param {{ sessionId: string, focus?: string, notifySource?: boolean }} input - 输入。
   * @returns {Promise<{ok: true, sessionId: string, title: string, warning?: string} | {ok: false, error: string}>}
   */
  async function handoffFromSource(input) {
    try {
      const live = getLive()
      if (live.handoffEnabled === false) return { ok: false, error: '交接功能已在设置中禁用（handoffEnabled=false）' }
      const sessionId = String(input?.sessionId ?? '')
      const focus = typeof input?.focus === 'string' ? truncateChars(input.focus.trim(), MAX_FOCUS_CHARS) : ''
      // 来源约束：子代理 / 侧边会话不允许交接
      const registry = ctx.get('workspaceRegistry')
      if (registry !== undefined && typeof registry.list === 'function') {
        for (const workspace of registry.list()) {
          const headers = typeof workspace?.getSessionHeaders === 'function' ? workspace.getSessionHeaders() : []
          for (const header of headers) {
            if (String(header?.id) !== sessionId) continue
            const allowed = checkHandoffSourceHeader(header)
            if (!allowed.ok) return { ok: false, error: allowed.error }
          }
        }
      }
      const source = await resolveSource(sessionId)
      const originCheck = checkHandoffSourceHeader(source.header)
      if (!originCheck.ok) return { ok: false, error: originCheck.error }
      const transcript = transcriptFromEvents(source.events, { maxChars: HANDOFF_MAX_INPUT_CHARS })
      if (transcript.trim() === '') return { ok: false, error: '来源会话没有可交接的对话内容' }
      const sourceTitle = source.title
      let handoffText
      let warning = ''
      try {
        const summary = await summarize({ title: sourceTitle, transcript, focus })
        handoffText = redactSecrets(summary)
      } catch (error) {
        warning = `自动摘要失败，已降级为最近对话节选（${messageOf(error)}）`
        handoffText = redactSecrets(buildFallbackHandoff({ title: sourceTitle, transcript, focus, maxChars: 6_000 }))
      }
      const sourceLive = liveSessionOf(sessionId)
      const result = await handoffWithContent({
        handoff: handoffText,
        task: focus,
        sourceTitle,
        sourceHeader: source.header,
        sourceSessionId: sessionId,
        requestedTitle: composeHandoffTitle(sourceTitle, Date.now()),
        notifySourceSession: input?.notifySource === true ? sourceLive : undefined,
      })
      if (!result.ok) return result
      const warnings = [warning, result.warning].filter(part => typeof part === 'string' && part !== '')
      return {
        ok: true,
        sessionId: result.sessionId,
        title: result.title,
        ...(warnings.length > 0 ? { warning: warnings.join('；') } : {}),
      }
    } catch (error) {
      return { ok: false, error: messageOf(error) }
    }
  }

  /**
   * LLM 工具 kt_handoff 的执行体。
   * @param {{ handoff?: string, task?: string, title?: string }} args - 工具参数。
   * @param {any} exec - 工具执行上下文（含 agent）。
   * @returns {Promise<{ ok: boolean, error?: string, session_id?: string, title?: string, started?: boolean }>}
   */
  async function toolHandoff(args, exec) {
    try {
      const live = getLive()
      if (live.handoffEnabled === false) return { ok: false, error: '交接功能已在设置中禁用（handoffEnabled=false）' }
      const caller = exec?.agent
      const sourceSession = caller?.session
      if (sourceSession === undefined || sourceSession === null) return { ok: false, error: 'kt_handoff 需要一个活动会话' }
      const sourceSessionId = String(caller?.id ?? sourceSession.id ?? '')
      const header = sourceSession.header ?? { id: sourceSessionId }
      const originCheck = checkHandoffSourceHeader(header)
      if (!originCheck.ok) return { ok: false, error: originCheck.error }
      const result = await handoffWithContent({
        handoff: args?.handoff,
        task: args?.task,
        requestedTitle: args?.title,
        sourceHeader: header,
        sourceSessionId,
        notifySourceSession: sourceSession,
      })
      if (!result.ok) return { ok: false, error: result.error }
      return { ok: true, session_id: result.sessionId, title: result.title, started: true, warning: result.warning }
    } catch (error) {
      return { ok: false, error: messageOf(error) }
    }
  }

  return { resolveSource, summarize, createHandoffSession, handoffWithContent, handoffFromSource, toolHandoff, notifySource }
}
