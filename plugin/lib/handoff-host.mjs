// lib/handoff-host.mjs — 对话交接宿主实现（创建新会话、摘要、工具/命令/remote 共用）。
//
// 依赖通过 deps 注入：ctx、getLive、warn。所有失败都转成结构化结果（remote）
// 或抛出可读错误（命令/工具由上层包装）。

import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { appendPluginRecord } from '@deepseek-ai/dsh-session-store'
import { BlockAssembler, createUserMessage } from '@deepseek-ai/dsh-llm'
import { HANDOFF_RECORD_TYPE } from './constants.mjs'
import { messageOf } from './errors.mjs'
import { createHandoffDraftManager, keyForSurfaceSeqs } from './handoff-draft.mjs'
import {
  HANDOFF_MAX_INPUT_CHARS,
  buildFallbackHandoff,
  buildHandoffBasePrompt,
  buildHandoffSourceMaterial,
  buildHandoffSummaryPrompt,
  checkHandoffSourceHeader,
  composeHandoffFirstMessage,
  composeHandoffTitle,
  normalizeHandoffImages,
  normalizeRequestedTitle,
  redactSecrets,
  transcriptFromEvents,
  truncateChars,
  currentSurfaceSeqs,
} from './handoff.mjs'
import { buildPreservationAppendix, collectPreservationFromEvents, stripHandoffPersonaSections } from './preservation.mjs'

const SUMMARY_TIMEOUT_MS = 60_000
const PREBUILD_TIMEOUT_MS = 120_000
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
 *   dataDirOf?: () => string,
 *   getPrecompact?: () => any,
 * }} deps - 依赖。
 */
export function createHandoffHost(deps) {
  const { ctx, getLive, warn } = deps
  const dataDirOf = typeof deps.dataDirOf === 'function' ? deps.dataDirOf : undefined
  const getPrecompact = typeof deps.getPrecompact === 'function' ? deps.getPrecompact : undefined
  const draftManager = createHandoffDraftManager({ getLive, warn })
  /** @type {Map<string, ReturnType<typeof setTimeout>>} */
  const prebuildTimers = new Map()
  let hostDisposed = false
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

  /** 取会话对应的 live Agent（不存在返回 undefined）。 */
  const liveAgentOf = (id) => {
    try { return ctx.get?.('agents')?.get?.(id) } catch { return undefined }
  }

  /** 取 agentPresets 服务（不可用返回 undefined）。 */
  const presetServiceOf = () => {
    try { return ctx.get?.('agentPresets') } catch { return undefined }
  }

  /** 取 agentTeams 服务（不可用返回 undefined）。 */
  const teamServiceOf = () => {
    try { return ctx.get?.('agentTeams') } catch { return undefined }
  }

  /** 当前会话的 agent 预设（live 记录 → header → 日志里的 agent-preset/selected）。 */
  function currentPresetOf({ session, header, events }) {
    const service = presetServiceOf()
    if (session && service && typeof service.presetForSession === 'function') {
      try {
        const preset = service.presetForSession(session)
        if (typeof preset === 'string' && preset !== '') return preset
      } catch { /* fallthrough */ }
    }
    if (typeof header?.agentPreset === 'string' && header.agentPreset !== '') return header.agentPreset
    for (let index = (events?.length ?? 0) - 1; index >= 0; index -= 1) {
      const event = events[index]
      if (event?.type === 'agent-preset/selected' && typeof event.data?.agentPreset === 'string' && event.data.agentPreset !== '') return event.data.agentPreset
    }
    return undefined
  }

  /** 当前会话的模型/推理等级（live Agent → 日志 model/selection → 默认模型）。 */
  function currentModelOf({ agent, events }) {
    try {
      const selected = agent?.model?.current?.()
      if (selected && typeof selected.provider === 'string' && typeof selected.model === 'string') {
        return { provider: selected.provider, model: selected.model, ...(typeof selected.reasoningEffort === 'string' && selected.reasoningEffort !== '' ? { reasoningEffort: selected.reasoningEffort } : {}) }
      }
    } catch { /* fallthrough */ }
    for (let index = (events?.length ?? 0) - 1; index >= 0; index -= 1) {
      const event = events[index]
      if (event?.type === 'model/selection' && typeof event.data?.provider === 'string' && typeof event.data?.model === 'string') {
        return { provider: event.data.provider, model: event.data.model, ...(typeof event.data.reasoningEffort === 'string' && event.data.reasoningEffort !== '' ? { reasoningEffort: event.data.reasoningEffort } : {}) }
      }
      if (event?.type === 'assistant/message') {
        const source = event.data?.message?.source
        if (typeof source?.provider === 'string' && typeof source?.model === 'string') {
          return { provider: source.provider, model: source.model }
        }
      }
    }
    try {
      const fallback = ctx.get?.('agentDefaultModel')?.currentSelection?.()
      if (fallback && typeof fallback.provider === 'string' && typeof fallback.model === 'string') {
        return { provider: fallback.provider, model: fallback.model, ...(typeof fallback.reasoningEffort === 'string' && fallback.reasoningEffort !== '' ? { reasoningEffort: fallback.reasoningEffort } : {}) }
      }
    } catch { /* 无默认模型 */ }
    return undefined
  }

  /** 当前会话是否开启团队协作（live agentTeams 投影 → 日志里最后的 team/mode）。 */
  function currentTeamOf({ agent, events }) {
    const service = teamServiceOf()
    if (agent && service && typeof service.isEnabled === 'function') {
      try { return service.isEnabled(agent) === true } catch { /* fallthrough */ }
    }
    for (let index = (events?.length ?? 0) - 1; index >= 0; index -= 1) {
      const event = events[index]
      if (event?.type === 'team/mode') return event.data?.enabled === true
    }
    return false
  }

  /** 模型目录（优先 modelController.catalog；退化为 llm 的 provider/model 列表）。 */
  async function modelCatalogOf() {
    try {
      const controller = ctx.get?.('modelController')
      if (controller && typeof controller.catalog === 'function') return await controller.catalog()
    } catch { /* fallthrough */ }
    const llm = ctx.get?.('llm')
    const groups = []
    if (llm && typeof llm.listProviders === 'function') {
      for (const provider of llm.listProviders()) {
        try {
          const models = typeof llm.listModels === 'function' ? await llm.listModels(provider.id) : []
          groups.push({
            id: provider.id,
            name: provider.name ?? provider.id,
            models: models.map(model => ({
              id: model.id,
              name: model.name ?? model.id,
              ...(typeof model.description === 'string' ? { description: model.description } : {}),
              ...(model.reasoning !== undefined ? { reasoning: model.reasoning } : {}),
            })),
          })
        } catch { /* 跳过加载失败的 provider */ }
      }
    }
    return { groups, default: undefined }
  }

  /** agent 预设列表（不可用时为空）。 */
  async function presetListOf() {
    const service = presetServiceOf()
    if (!service || typeof service.list !== 'function') return []
    try {
      const rows = await service.list()
      const defaultId = typeof service.defaultId === 'string' ? service.defaultId : undefined
      return rows.map(row => ({
        id: row.id,
        ...(typeof row.name === 'string' && row.name !== '' ? { name: row.name } : {}),
        ...(typeof row.description === 'string' && row.description !== '' ? { description: row.description } : {}),
        ...(defaultId !== undefined && row.id === defaultId ? { isDefault: true } : {}),
        ...(row.broken !== undefined ? { broken: true } : {}),
      }))
    } catch {
      return []
    }
  }

  /**
   * 解析本次交接新会话的目标配置：用户选择的字段优先，未选的从来源会话当前选择带入。
   * @param {{options?: any, session?: any, header?: any, events?: any[], agent?: any}} input - 输入。
   * @returns {{agentPreset?: string, provider?: string, model?: string, reasoningEffort?: string, teamEnabled: boolean, explicitPreset: boolean}} 目标配置。
   */
  function resolveTargetOptions({ options, session, header, events, agent }) {
    const requested = options !== null && typeof options === 'object' ? options : {}
    const presets = presetServiceOf()
    let defaultPreset = currentPresetOf({ session, header, events })
    if (defaultPreset === undefined && presets && typeof presets.defaultId === 'string') defaultPreset = presets.defaultId
    const defaultModel = currentModelOf({ agent, events })
    const requestedPreset = typeof requested.agentPreset === 'string' && requested.agentPreset.trim() !== '' ? requested.agentPreset.trim() : undefined
    const requestedProvider = typeof requested.provider === 'string' && requested.provider !== '' ? requested.provider : undefined
    const requestedModel = typeof requested.model === 'string' && requested.model !== '' ? requested.model : undefined
    const provider = requestedProvider ?? defaultModel?.provider
    const model = requestedModel ?? defaultModel?.model
    let reasoningEffort
    if (typeof requested.reasoningEffort === 'string' && requested.reasoningEffort !== '') {
      reasoningEffort = requested.reasoningEffort
    } else if (requestedProvider === undefined && requestedModel === undefined && defaultModel?.reasoningEffort !== undefined) {
      reasoningEffort = defaultModel.reasoningEffort
    }
    const teamEnabled = typeof requested.teamEnabled === 'boolean' ? requested.teamEnabled : currentTeamOf({ agent, events })
    return {
      ...(requestedPreset !== undefined ? { agentPreset: requestedPreset } : defaultPreset !== undefined ? { agentPreset: defaultPreset } : {}),
      ...(provider !== undefined && model !== undefined ? { provider, model } : {}),
      ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
      teamEnabled,
      explicitPreset: typeof requested.explicitPreset === 'boolean' ? requested.explicitPreset : requestedPreset !== undefined,
      deferFirstPrompt: requested.deferFirstPrompt === true,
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

  /** 默认模型单次流式文本调用（支持外部 signal 联动中止与超时清理）。 */
  async function runSummaryStream({ system, user, timeoutMs = SUMMARY_TIMEOUT_MS, signal, sessionId, maxTokens = 3072 }) {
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
    const controller = new AbortController()
    const onExternalAbort = () => {
      try { controller.abort(signal?.reason ?? new Error('交接摘要已中止')) } catch { controller.abort() }
    }
    if (signal) {
      if (signal.aborted) onExternalAbort()
      else signal.addEventListener('abort', onExternalAbort, { once: true })
    }
    const timer = setTimeout(() => controller.abort(new Error('交接摘要超时')), timeoutMs)
    timer.unref?.()
    try {
      controller.signal.throwIfAborted()
      const call = await llm.prepareCall({
        provider: selection.provider,
        model: selection.model,
        maxTokens,
      }, controller.signal)
      const options = {
        ...call.config,
        maxTokens,
        messages: [createUserMessage({ content: [{ type: 'text', text: user }], source: { kind: 'user' } })],
        system,
        signal: controller.signal,
        purpose: 'compaction',
        ...(sessionId !== undefined && sessionId !== '' ? { sessionId: String(sessionId) } : {}),
      }
      delete options.tools
      delete options.toolHistory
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
      if (finish && (finish.kind === 'error' || finish.kind === 'aborted' || finish.kind === 'max-tokens')) {
        const failure = finish.failure ?? {}
        const detail = [typeof failure.code === 'string' ? failure.code : '', typeof failure.message === 'string' ? failure.message : '']
          .filter(part => part !== '')
          .join(' — ')
        throw new Error(`模型调用失败（${finish.kind}${detail !== '' ? `：${detail}` : ''}）`)
      }
      if (text === '') throw new Error(`模型返回空摘要（finish: ${finish && typeof finish.kind === 'string' ? finish.kind : 'unknown'}）`)
      return text
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener?.('abort', onExternalAbort)
    }
  }

  /** 默认模型单次调用生成交接摘要（保留原签名与抛错行为）。 */
  async function summarize({ title, transcript, focus, preservationAppendix, timeoutMs = SUMMARY_TIMEOUT_MS }) {
    const { system, user } = buildHandoffSummaryPrompt({ title, transcript, focus, preservationAppendix })
    return runSummaryStream({ system, user, timeoutMs, maxTokens: 3072 })
  }

  /** 生成焦点无关的交接底稿（供后台预写与现场兜底共用，永不向外抛异常）。 */
  async function buildBase({ source, sessionId, signal, timeoutMs = PREBUILD_TIMEOUT_MS }) {
    try {
      const events = Array.isArray(source?.events) ? source.events : []
      const surfaceSeqs = currentSurfaceSeqs(events)
      const material = buildHandoffSourceMaterial(events, { surfaceSeqs })
      if (material.transcript.trim() === '') return { ok: false, error: '来源会话没有可交接的对话内容' }
      let precompactSummary = ''
      try {
        const precompact = typeof getPrecompact === 'function' ? getPrecompact() : undefined
        const markdown = precompact?.peek?.(String(sessionId))?.markdown
        if (typeof markdown === 'string' && markdown !== '') precompactSummary = truncateChars(stripHandoffPersonaSections(markdown), 8_000)
      } catch { /* precompact 参考读取失败不影响底稿 */ }
      const { system, user } = buildHandoffBasePrompt({
        title: source?.title ?? '',
        transcript: material.transcript,
        priorSummaries: material.priorSummaries,
        firstUserText: material.firstUserText,
        precompactSummary,
      })
      const markdown = await runSummaryStream({
        system,
        user,
        timeoutMs,
        signal,
        sessionId: String(sessionId ?? ''),
        maxTokens: 3072,
      })
      return { ok: true, markdown }
    } catch (error) {
      return { ok: false, error: messageOf(error) }
    }
  }

  /** 在来源会话所在 workspace 新建普通会话并发送首条消息。 */
  async function createHandoffSession({ sourceHeader, sourceSessionId, title, firstMessage, options, images = [] }) {
    const imageCheck = normalizeHandoffImages(images)
    if (!imageCheck.ok) throw new Error(imageCheck.error)
    const safeImages = imageCheck.images
    const controller = ctx.get('sessionController')
    if (controller === undefined || typeof controller.create !== 'function') {
      throw new Error('sessionController 服务不可用，无法创建新会话')
    }
    if (typeof controller.prompt !== 'function') throw new Error('sessionController.prompt 不可用')
    if (options?.provider !== undefined && options?.model !== undefined && typeof controller.selectModel !== 'function') {
      throw new Error('sessionController.selectModel 不可用，无法设置模型')
    }
    if (options?.teamEnabled === true) {
      const teamServiceCheck = teamServiceOf()
      if (!teamServiceCheck || typeof teamServiceCheck.setEnabled !== 'function') {
        throw new Error('团队协作服务不可用，无法开启团队协作')
      }
    }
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
    const preset = typeof options?.agentPreset === 'string' && options.agentPreset !== ''
      ? options.agentPreset
      : (typeof sourceHeader?.agentPreset === 'string' && sourceHeader.agentPreset !== '' ? sourceHeader.agentPreset : undefined)
    // 先校验模型/推理等级（不创建空白会话）：provider/model 必须可解析，effort 必须被模型支持。
    if (options?.provider !== undefined && options?.model !== undefined) {
      const llm = ctx.get('llm')
      if (llm && typeof llm.resolveCallConfig === 'function') {
        try {
          await llm.resolveCallConfig({
            provider: options.provider,
            model: options.model,
            ...(options.reasoningEffort === undefined ? {} : { reasoningEffort: options.reasoningEffort }),
          })
        } catch (error) {
          throw new Error(`模型/推理等级不可用：${messageOf(error)}`)
        }
      }
    }
    /** 清理刚创建但初始化失败的孤儿会话（官方归档，失败只警告）。 */
    const cleanupOrphan = async () => {
      try {
        const cleanupRegistry = ctx.get('workspaceRegistry')
        if (cleanupRegistry && typeof cleanupRegistry.archiveSession === 'function') {
          await cleanupRegistry.archiveSession(newId)
          return
        }
      } catch (error) {
        warn(`handoff orphan cleanup failed: ${messageOf(error)}`)
      }
      warn(`handoff orphan session ${newId} could not be cleaned up`)
    }
    let created
    let presetFallback = false
    try {
      created = await controller.create(preset === undefined ? request : { ...request, agentPreset: preset })
    } catch (error) {
      if (preset === undefined || options?.explicitPreset === true) {
        throw new Error(`创建新会话失败${preset !== undefined ? `（agent 预设 ${preset}）` : ''}：${messageOf(error)}`)
      }
      // 继承来的预设可能已失效：按默认预设重试一次
      created = await controller.create(request)
      presetFallback = true
    }
    const newId = String(created?.sessionId ?? '')
    if (newId === '') throw new Error('sessionController.create 未返回 sessionId')
    let warning = ''
    if (presetFallback) warning = `原会话的 agent 预设「${preset}」不可用，已使用默认预设`
    if (preset !== undefined && presetFallback === false && typeof created?.agentPreset === 'string' && created.agentPreset !== preset) {
      warning = `新会话实际使用的 agent 预设为「${created.agentPreset}」，与选择的「${preset}」不同`
    }
    try {
      // 选定模型与推理等级（在首条消息发送之前生效；deferFirstPrompt 时不代设，避免覆盖用户在输入框阶段的选择）。
      if (options?.deferFirstPrompt !== true && options?.provider !== undefined && options?.model !== undefined) {
        try {
          await controller.selectModel({
            sessionId: newId,
            provider: options.provider,
            model: options.model,
            ...(options.reasoningEffort === undefined ? {} : { reasoningEffort: options.reasoningEffort }),
          })
        } catch (error) {
          throw new Error(`设置新会话模型/推理等级失败：${messageOf(error)}`)
        }
      }
      // 团队协作开关（新会话默认关闭；在首条消息前按选择显式设置 true/false）。
      if (typeof options?.teamEnabled === 'boolean') {
        const teamService = teamServiceOf()
        const createdAgent = liveAgentOf(newId)
        if (teamService && typeof teamService.setEnabled === 'function' && createdAgent !== undefined) {
          try {
            await teamService.setEnabled(createdAgent, options.teamEnabled)
          } catch (error) {
            throw new Error(`设置新会话团队协作失败：${messageOf(error)}`)
          }
        } else if (options.teamEnabled === true) {
          throw new Error('团队协作服务不可用，无法开启团队协作')
        }
      }
      // 预设一致性兜底：发首条消息前核对实际挂载组合，不一致且仍在空白窗口时 select 纠正
      if (preset !== undefined && presetFallback === false) {
        const presetsService = presetServiceOf()
        const targetAgent = liveAgentOf(newId)
        if (presetsService && targetAgent) {
          try {
            const composed = typeof presetsService.composedPreset === 'function'
              ? presetsService.composedPreset(targetAgent.ctx)
              : undefined
            const projected = typeof presetsService.presetForSession === 'function'
              ? presetsService.presetForSession(targetAgent.session)
              : undefined
            if ((composed !== undefined && composed !== preset) || (projected !== null && projected !== undefined && projected !== preset)) {
              if (typeof presetsService.select === 'function') await presetsService.select(targetAgent, preset)
            }
          } catch (error) {
            warning = `${warning !== '' ? `${warning}；` : ''}预设「${preset}」挂载核对失败（${messageOf(error)}）`
          }
        }
      }
      if (typeof controller.rename === 'function') {
        try {
          await controller.rename({ sessionId: newId, title })
        } catch (error) {
          warning = `${warning !== '' ? `${warning}；` : ''}新会话标题写入失败（${messageOf(error)}），会话已创建`
        }
      }
      if (options?.deferFirstPrompt === true) {
        let deferredText = firstMessage
        if (safeImages.length > 0) {
          const baseDir = typeof dataDirOf === 'function' ? dataDirOf() : path.join(os.tmpdir(), 'kt-rewind')
          const dir = path.join(baseDir, 'handoff-images', newId)
          await fs.promises.mkdir(dir, { recursive: true })
          const paths = []
          for (let index = 0; index < safeImages.length; index += 1) {
            const image = safeImages[index]
            const safeName = image.name.replace(/[\\/:*?"<>|]/gu, '_')
            const filePath = path.resolve(path.join(dir, `${String(index + 1).padStart(2, '0')}-${safeName}`))
            await fs.promises.writeFile(filePath, Buffer.from(image.data, 'base64'))
            paths.push(filePath)
          }
          deferredText = `${firstMessage}\n\n附带图片（已保存为本地文件，可用 read_image 等工具查看）：\n${paths.map(p => `- ${p}`).join('\n')}`
        }
        return { sessionId: newId, title, warning, deferredPrompt: true, draftText: deferredText }
      }
      const signal = new AbortController().signal
      if (safeImages.length === 0) {
        await controller.prompt({
          requestId: randomUUID(),
          sessionId: newId,
          mode: 'queue',
          content: [{ type: 'text', text: firstMessage }],
        }, signal)
      } else {
        let attachmentsService
        try { attachmentsService = ctx.get('attachments') } catch { attachmentsService = undefined }
        let nativeAllowed = Boolean(attachmentsService)
        if (nativeAllowed) {
          let defaultSelection
          try { defaultSelection = ctx.get('agentDefaultModel')?.currentSelection?.() } catch { defaultSelection = undefined }
          const targetProvider = options?.provider ?? defaultSelection?.provider
          const targetModel = options?.model ?? defaultSelection?.model
          const llm = ctx.get('llm')
          if (llm && typeof llm.resolveModelInfo === 'function') {
            try {
              const info = await llm.resolveModelInfo(targetProvider, targetModel)
              if (info && Array.isArray(info.inputModalities) && !info.inputModalities.includes('image')) nativeAllowed = false
            } catch {
              nativeAllowed = false
            }
          }
        }

        const sendViaDisk = async () => {
          const baseDir = typeof dataDirOf === 'function' ? dataDirOf() : path.join(os.tmpdir(), 'kt-rewind')
          const dir = path.join(baseDir, 'handoff-images', newId)
          await fs.promises.mkdir(dir, { recursive: true })
          const paths = []
          for (let index = 0; index < safeImages.length; index += 1) {
            const image = safeImages[index]
            const safeName = image.name.replace(/[\\/:*?"<>|]/gu, '_')
            const filePath = path.resolve(path.join(dir, `${String(index + 1).padStart(2, '0')}-${safeName}`))
            await fs.promises.writeFile(filePath, Buffer.from(image.data, 'base64'))
            paths.push(filePath)
          }
          const diskText = `${firstMessage}\n\n附带图片（已保存为本地文件，可用 read_image 等工具查看）：\n${paths.map(p => `- ${p}`).join('\n')}`
          await controller.prompt({
            requestId: randomUUID(),
            sessionId: newId,
            mode: 'queue',
            content: [{ type: 'text', text: diskText }],
          }, signal)
          warning = `${warning !== '' ? `${warning}；` : ''}目标模型不支持直接读取图片，已将 ${safeImages.length} 张图片保存到本地并在首条消息附路径`
        }

        if (nativeAllowed) {
          try {
            await controller.prompt({
              requestId: randomUUID(),
              sessionId: newId,
              mode: 'queue',
              content: [
                { type: 'text', text: firstMessage },
                ...safeImages.map(img => ({ type: 'image', data: img.data, mediaType: img.mediaType, name: img.name })),
              ],
            }, signal)
          } catch (error) {
            if (!/MODEL_DOES_NOT_SUPPORT_IMAGES|attachment-invalid|does not support image/iu.test(messageOf(error))) throw error
            // 同一新会话内降级为本地路径，不清理重建会话
            await sendViaDisk()
          }
        } else {
          await sendViaDisk()
        }
      }
    } catch (error) {
      await cleanupOrphan()
      throw error
    }
    return { sessionId: newId, title, warning }
  }

  /** 读取交接对话框所需选项 + 来源会话当前选择（预设/模型/推理等级/团队协作）。 */
  async function handoffOptions(sessionId) {
    try {
      const source = await resolveSource(sessionId)
      const originCheck = checkHandoffSourceHeader(source.header)
      if (!originCheck.ok) return { ok: false, error: originCheck.error }
      const live = liveSessionOf(String(sessionId))
      const agent = liveAgentOf(String(sessionId))
      const [presets, catalog] = await Promise.all([presetListOf(), modelCatalogOf()])
      const currentModel = currentModelOf({ agent, events: source.events }) ?? (catalog.default && typeof catalog.default.provider === 'string' ? catalog.default : undefined)
      let currentPreset = currentPresetOf({ session: live, header: source.header, events: source.events })
      if (currentPreset === undefined) currentPreset = presets.find(preset => preset.isDefault === true)?.id
      const teamService = teamServiceOf()
      const id = String(sessionId)
      const bgEvents = live !== undefined ? eventsOf(live) : source.events
      const bgSeqs = currentSurfaceSeqs(bgEvents)
      const bgKey = keyForSurfaceSeqs(bgSeqs)
      // 非阻塞后台预热底稿（默认关闭，仅 handoffPrebuild 显式开启时运行）：失败静默，绝不影响选项返回
      try {
        if (getLive()?.handoffDialogPrebuild === true && transcriptFromEvents(bgEvents, { surfaceSeqs: bgSeqs }).trim() !== '') {
          const bgSource = { title: source.title, events: bgEvents }
          draftManager.ensure({
            sessionId: id,
            key: bgKey,
            generate: (signal) => buildBase({ source: bgSource, sessionId: id, signal, timeoutMs: PREBUILD_TIMEOUT_MS }),
            background: true,
            switchKey: 'handoffDialogPrebuild',
          })
        }
      } catch { /* 静默 */ }
      const draftState = draftManager.status(id, bgKey)
      const draftCreatedAt = draftState === 'ready' ? draftManager.peek(id, bgKey)?.createdAt : undefined
      return {
        ok: true,
        json: JSON.stringify({
          presets,
          models: { groups: Array.isArray(catalog.groups) ? catalog.groups : [], default: catalog.default ?? null },
          current: {
            ...(currentPreset === undefined ? {} : { agentPreset: currentPreset }),
            ...(currentModel?.provider !== undefined ? { provider: currentModel.provider } : {}),
            ...(currentModel?.model !== undefined ? { model: currentModel.model } : {}),
            ...(currentModel?.reasoningEffort !== undefined ? { reasoningEffort: currentModel.reasoningEffort } : {}),
            teamEnabled: currentTeamOf({ agent, events: source.events }) === true,
          },
          teamAvailable: !!(teamService && typeof teamService.setEnabled === 'function'),
          draft: { status: draftState, ...(draftCreatedAt !== undefined ? { createdAt: draftCreatedAt } : {}) },
        }),
      }
    } catch (error) {
      return { ok: false, error: messageOf(error) }
    }
  }

  /** 同步查询当前会话交接底稿状态（供弹窗轮询，不触发 async 重读或模型调用）。 */
  function handoffDraftStatus(sessionId) {
    try {
      const id = String(sessionId ?? '')
      if (id === '') return { status: 'idle' }
      const live = liveSessionOf(id)
      if (!live) return draftManager.sessionStatus(id)
      const key = keyForSurfaceSeqs(currentSurfaceSeqs(eventsOf(live)))
      const state = draftManager.status(id, key)
      const createdAt = state === 'ready' ? draftManager.peek(id, key)?.createdAt : undefined
      return { status: state, ...(createdAt !== undefined ? { createdAt } : {}) }
    } catch {
      return { status: 'idle' }
    }
  }

  function invalidateDraft(sessionId) {
    draftManager.invalidate(String(sessionId ?? ''))
  }

  /** turn/end 后的防抖后台预写（每 session 6s，触发时按 live surface 精确匹配 key）。 */
  function scheduleTurnEndPrebuild(session) {
    try {
      if (getLive()?.handoffPrebuild !== true) return
      if (hostDisposed || !session || session.id === undefined || session.id === null) return
      if (session.header?.origin === 'subagent' || session.header?.origin === 'side') return
      const id = String(session.id)
      const prev = prebuildTimers.get(id)
      if (prev) clearTimeout(prev)
      const timer = setTimeout(() => {
        prebuildTimers.delete(id)
        try {
          const live = liveSessionOf(id) ?? session
          if (live?.header?.origin === 'subagent' || live?.header?.origin === 'side') return
          const events = eventsOf(live)
          const seqs = currentSurfaceSeqs(events)
          if (transcriptFromEvents(events, { surfaceSeqs: seqs }).trim() === '') return
          const bgSource = { title: '', events }
          draftManager.ensure({
            sessionId: id,
            key: keyForSurfaceSeqs(seqs),
            generate: (signal) => buildBase({ source: bgSource, sessionId: id, signal, timeoutMs: PREBUILD_TIMEOUT_MS }),
            background: true,
          })
        } catch { /* 后台预写失败静默 */ }
      }, 6_000)
      timer.unref?.()
      prebuildTimers.set(id, timer)
    } catch { /* noop */ }
  }

  function dispose() {
    if (hostDisposed) return
    hostDisposed = true
    for (const timer of prebuildTimers.values()) clearTimeout(timer)
    prebuildTimers.clear()
    draftManager.dispose()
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
   * @returns {Promise<{ok: true, sessionId: string, title: string, deferredPrompt?: boolean, draftText?: string, warning?: string} | {ok: false, error: string}>}
   */
  async function handoffWithContent(input) {
    const live = getLive()
    if (live.handoffEnabled === false) return { ok: false, error: '交接功能已在设置中禁用（handoffEnabled=false）' }
    const handoff = typeof input?.handoff === 'string' ? input.handoff : ''
    const task = typeof input?.task === 'string' ? input.task : ''
    if (handoff.trim() === '' && task.trim() === '') return { ok: false, error: 'handoff 与 task 至少一个非空' }
    const imageCheck = normalizeHandoffImages(input?.images)
    if (!imageCheck.ok) return { ok: false, error: imageCheck.error }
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
      const sourceSessionIdForOptions = String(input?.sourceSessionId ?? '')
      const liveForOptions = liveSessionOf(sourceSessionIdForOptions)
      const liveAgentForOptions = liveAgentOf(sourceSessionIdForOptions)
      const optionEvents = liveForOptions !== undefined
        ? eventsOf(liveForOptions)
        : (input?.sourceSession !== undefined && input?.sourceSession !== null ? eventsOf(input.sourceSession) : [])
      const targetOptions = resolveTargetOptions({
        options: input?.options,
        session: liveForOptions ?? input?.sourceSession,
        header: input?.sourceHeader ?? liveForOptions?.header ?? input?.sourceSession?.header,
        events: optionEvents,
        agent: liveAgentForOptions,
      })
      const created = await createHandoffSession({
        sourceHeader: input?.sourceHeader,
        sourceSessionId: sourceSessionIdForOptions,
        title,
        firstMessage: composed.text,
        options: targetOptions,
        images: imageCheck.images,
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
        ...(created.deferredPrompt === true ? { deferredPrompt: true, draftText: created.draftText } : {}),
        ...(warningParts.length > 0 ? { warning: warningParts.join('；') } : {}),
      }
    } catch (error) {
      return { ok: false, error: messageOf(error) }
    }
  }

  /**
   * 来源会话 → 摘要（或降级节选）→ 新会话。remote 右击、/kt-handoff 命令共用。
   * @param {{ sessionId: string, focus?: string, notifySource?: boolean }} input - 输入。
   * @returns {Promise<{ok: true, sessionId: string, title: string, deferredPrompt?: boolean, draftText?: string, warning?: string} | {ok: false, error: string}>}
   */
  async function handoffFromSource(input) {
    try {
      const live = getLive()
      if (live.handoffEnabled === false) return { ok: false, error: '交接功能已在设置中禁用（handoffEnabled=false）' }
      const sessionId = String(input?.sessionId ?? '')
      const focus = typeof input?.focus === 'string' ? truncateChars(input.focus.trim(), MAX_FOCUS_CHARS) : ''
      const imageCheck = normalizeHandoffImages(input?.images !== undefined ? input.images : input?.options?.images)
      if (!imageCheck.ok) return { ok: false, error: imageCheck.error }
      const images = imageCheck.images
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
      const sourceLiveForOptions = liveSessionOf(sessionId)
      const sourceAgentForOptions = liveAgentOf(sessionId)
      const targetOptions = resolveTargetOptions({
        options: input?.options,
        session: sourceLiveForOptions,
        header: source.header,
        events: source.events,
        agent: sourceAgentForOptions,
      })
      const surfaceSeqs = currentSurfaceSeqs(source.events)
      const transcript = transcriptFromEvents(source.events, { maxChars: HANDOFF_MAX_INPUT_CHARS, surfaceSeqs })
      if (transcript.trim() === '') return { ok: false, error: '来源会话没有可交接的对话内容' }
      const rawPreservation = collectPreservationFromEvents(source.events, surfaceSeqs)
      // 只搬运用户点名保留项（Must-Keep），绝不搬运旧摘要里的 Agent Preset / persona 人设节，避免 A 的人设混进新预设的 B。
      const preservation = { ...rawPreservation, agentRules: [] }
      const preservationAppendix = buildPreservationAppendix(preservation)
      const sourceTitle = source.title
      let handoffText
      let warning = ''
      const draftKey = keyForSurfaceSeqs(surfaceSeqs)
      const baseResult = await draftManager.ensureAndWait({
        sessionId,
        key: draftKey,
        generate: (signal) => buildBase({ source, sessionId, signal, timeoutMs: 50_000 }),
        waitMs: 55_000,
      })
      if (baseResult.ok) {
        handoffText = redactSecrets(stripHandoffPersonaSections(baseResult.markdown))
      } else {
        const reason = baseResult.timeout ? '预写摘要超时' : (baseResult.error || '摘要生成失败')
        warning = `自动摘要失败，已降级为最近对话节选（${reason}）`
        handoffText = redactSecrets(stripHandoffPersonaSections(buildFallbackHandoff({ title: sourceTitle, transcript, focus, maxChars: 6_000, preservationAppendix })))
      }
      // 引擎兜底：模型漏写的确定性保留项（规则/用户点名项）补在最前面，防止被字节截断从尾部裁掉。
      const missingPreservation = buildPreservationAppendix(preservation, { existingText: handoffText })
      if (missingPreservation !== '') handoffText = `${missingPreservation}\n\n${handoffText}`
      const sourceLive = liveSessionOf(sessionId)
      const focusMentioned = focus !== '' && handoffText.split(/\r?\n/u).some(line => {
        const trimmed = line.trim()
        return trimmed === focus || trimmed === `下一段对话的重点：${focus}` || trimmed === `下一段对话的重点: ${focus}`
      })
      const result = await handoffWithContent({
        handoff: handoffText,
        // 摘要已按行写入 focus 时不再把它重复当作任务；避免短词在正文中偶然出现就吞掉任务。
        task: focus !== '' && !focusMentioned ? focus : '',
        sourceTitle,
        sourceHeader: source.header,
        sourceSessionId: sessionId,
        requestedTitle: composeHandoffTitle(sourceTitle, Date.now()),
        options: targetOptions,
        images,
        notifySourceSession: input?.notifySource === true ? sourceLive : undefined,
      })
      if (!result.ok) return result
      const warnings = [warning, result.warning].filter(part => typeof part === 'string' && part !== '')
      return {
        ok: true,
        sessionId: result.sessionId,
        title: result.title,
        ...(result.deferredPrompt === true ? { deferredPrompt: true, draftText: result.draftText } : {}),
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

  return {
    resolveSource,
    summarize,
    createHandoffSession,
    handoffWithContent,
    handoffFromSource,
    handoffOptions,
    handoffDraftStatus,
    invalidateDraft,
    scheduleTurnEndPrebuild,
    dispose,
    toolHandoff,
    notifySource,
  }
}
