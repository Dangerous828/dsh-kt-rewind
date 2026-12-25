import { appendPluginRecord } from '@deepseek-ai/dsh-session-store'
// index.mjs — dsh-kt-rewind (KT Rewind) 插件入口（M1 宿主核心）。
//
// 纯插件、只针对对话消息的原地回退：
// - 自动检查点：监听 session/event，每条 user/message（surfaceOp append，且
//   source.kind 不是本插件标记）自动在存储域 'kt-rewind' 记录一条小检查点
//   {id, short, sessionId, seq, time, kind, preview}；每会话短号从 1 递增、永不复用。
// - /kt-rewind：无参/list 列出检查点；<short> 回退到该用户消息之前（空闲检查 →
//   目标校验 → 确认门 → 归档 → 追加 replace 标记事件）；undo 恢复最近一条未撤销
//   归档；archive clear / archive list；selfcheck 兼容自检。
// - 回退原语：官方 user/message + surfaceOp {op:'replace', startSeq, endSeq}，
//   永不覆盖 surface 节点 0；日志只追加不删；被遮蔽事件归档为 zstd 压缩 blob。
// - session projection：key 'kt-rewind'，{version:1, hidden:[{startSeq,endSeq,markerSeq}]}。
// - 只消费公开服务：sessions / commands（inject 硬依赖）；storageDomain /
//   sessionProjections / userQuestions / approval 可选查找（缺失优雅降级或失败关闭）。
// - 对话交接（M5）：/kt-handoff、kt_handoff 工具、handoffSession remote；摘要失败降级对话节选。
// - 对话整理（M6）：/kt-rewind tidy、tidyGet / tidySavePolicy / tidyCall remote；
//   官方归档 + 插件回收站 + 审计 + 可选自动检查（Go CLI 批处理，JS 兜底）。

import fs from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { createRequire } from 'node:module'
import { SessionId } from '@deepseek-ai/dsh-session'
import { defineTool } from '@deepseek-ai/dsh-tools'
import {
  CHECKPOINT_KINDS,
  COMMAND_NAME,
  COMPACT_SOURCE_KIND,
  CONFIRM_CHANNELS,
  DEFAULTS,
  HANDOFF_COMMAND_NAME,
  HANDOFF_TOOL_NAME,
  LIMITS,
  MARKER_SOURCE_KIND,
  PLUGIN_NAME,
  RECALL_TOOL_NAME,
  SETTINGS_NS,
  REWIND_MARKER_TEXT,
  RETRY_MARKER_TEXT, HIDE_RANGE_RECORD_TYPE } from './lib/constants.mjs'
import { badConfig, messageOf, registryUnavailable } from './lib/errors.mjs'
import { ktRewindDomainSpec } from './lib/domain.mjs'
import {
  extractUserMessageText,
  formatCheckpointList,
  isShortNumber,
  planShortNumbers,
  previewOfUserMessage,
} from './lib/checkpoints.mjs'
import { isLastRealUserMessage, planDelete, planDeleteTurn, planRewindAfterMessage, planRewindBeforeMessage, seqsForStorage, planRetryTurn, computeUiHiddenSeqsForPlan, computeUiHiddenSeqsForRange } from './lib/truncation-plan.mjs'
import { busyReason, confirmRewind } from './lib/gate.mjs'
import { ktRewindProjectionDefinition } from './lib/projection.mjs'
import {
  ktRewindLegacySettingsSchema,
  ktRewindSettingsNamespace,
  ktRewindSettingsSchema,
  validateKtRewindSettings,
} from './lib/settings-schema.mjs'
import * as archive from './lib/archive.mjs'
import { KtRewindRemoteService } from './lib/remote.mjs'
import { planUndoReplay } from './lib/replay.mjs'
import { createHandoffHost } from './lib/handoff-host.mjs'
import { composeCompactReplacement, planCompact, searchEvidence, buildManualCompactionLifecycleData } from './lib/compaction.mjs'
import { COMPACTION_PRESERVE_FILENAME } from './lib/compaction-host.mjs'
import { installCompactionOverride } from './lib/compaction-engine.mjs'
import { createPrecompactManager, sameSeqList } from './lib/precompact.mjs'
import { pruneOldToolResults } from './lib/tool-prune.mjs'
import { truncateChars } from './lib/handoff.mjs'
import { createTidyHost } from './lib/tidy-host.mjs'
import { createContextGuard } from './lib/context-guard.mjs'
import { createToolStatusController } from './lib/tool-status.mjs'
import { createSquadMode } from './lib/squad-mode.mjs'
import { installDirectorRecovery } from './lib/director-recovery.mjs'
import { checkHostCompatibility, readHostDshVersion } from './lib/compat.mjs'

export const name = PLUGIN_NAME

/** 必需服务：缺失即加载失败（响亮）。storageDomain / sessionProjections 可选。 */
export const inject = ['sessions', 'commands']

/** 插件 Config = 设置页表单 schema（最小 settings）。 */
export const Config = ktRewindSettingsSchema

/**
 * 会话事件快照（兼容老宿主 .events）。
 * @param {any} session - 宿主 Session。
 * @returns {readonly any[]} 事件数组。
 */
function sessionEvents(session) {
  if (session === undefined || session === null) return []
  if (typeof session.snapshotEvents === 'function') return session.snapshotEvents()
  return Array.isArray(session.events) ? session.events : []
}

/**
 * 当前 surface 节点 seq 列表。
 * @param {any} session - 宿主 Session。
 * @returns {number[]} surface 节点 seq 副本。
 */
function surfaceNodesOf(session) {
  const nodes = session?.surface?.nodes
  return Array.isArray(nodes) ? [...nodes] : []
}

/**
 * 读取一个配置字段（解包 volatile 引用）。
 * @param {unknown} value - 字段原值。
 * @returns {any} 纯值。
 */
function readConfigField(value) {
  return typeof /** @type {any} */ (value)?.get === 'function' ? /** @type {any} */ (value).get() : value
}

const VOLATILE_WRITE = Symbol.for('cosmokit.volatile.write')

/**
 * 收集配置对象里的 volatile 引用。
 * @param {unknown} value - apply 收到的配置。
 * @returns {Array<{get: () => unknown}>} 引用列表。
 */
function collectVolatileRefs(value) {
  /** @type {Array<{get: () => unknown}>} */
  const found = []
  /** @param {unknown} node */
  const visit = (node) => {
    if (typeof node !== 'object' || node === null) return
    if (VOLATILE_WRITE in node) {
      found.push(/** @type {{get: () => unknown}} */ (/** @type {unknown} */ (node)))
      return
    }
    for (const child of Object.values(node)) visit(child)
  }
  visit(value)
  return found
}

/**
 * 显式补齐默认 + 加载期校验（非法配置响亮失败）。
 * @param {Record<string, any>} [config] - 插件配置。
 * @returns {{enabled: boolean, confirmVia: string, maxArchives: number, maxArchiveBytes: number, dataDir: string}} 校验后的配置。
 */
export function resolveConfig(config = {}) {
  const raw = config ?? {}
  const resolved = {
    enabled: readConfigField(raw.enabled) ?? DEFAULTS.ENABLED,
    confirmVia: readConfigField(raw.confirmVia) ?? DEFAULTS.CONFIRM_VIA,
    maxArchives: readConfigField(raw.maxArchives) ?? DEFAULTS.MAX_ARCHIVES,
    maxArchiveBytes: readConfigField(raw.maxArchiveBytes) ?? DEFAULTS.MAX_ARCHIVE_BYTES,
    dataDir: readConfigField(raw.dataDir) ?? DEFAULTS.DATA_DIR,
    handoffEnabled: readConfigField(raw.handoffEnabled) ?? DEFAULTS.HANDOFF_ENABLED,
    handoffMaxBytes: readConfigField(raw.handoffMaxBytes) ?? DEFAULTS.HANDOFF_MAX_BYTES,
    handoffAutoOpen: readConfigField(raw.handoffAutoOpen) ?? DEFAULTS.HANDOFF_AUTO_OPEN,
    handoffDialogPrebuild: readConfigField(raw.handoffDialogPrebuild) ?? DEFAULTS.HANDOFF_DIALOG_PREBUILD,
    tidyArchiveAfterDays: readConfigField(raw.tidyArchiveAfterDays) ?? DEFAULTS.TIDY_ARCHIVE_AFTER_DAYS,
    tidyDeleteAfterDays: readConfigField(raw.tidyDeleteAfterDays) ?? DEFAULTS.TIDY_DELETE_AFTER_DAYS,
    tidyTrashRetentionDays: readConfigField(raw.tidyTrashRetentionDays) ?? DEFAULTS.TIDY_TRASH_RETENTION_DAYS,
    tidyAutoArchive: readConfigField(raw.tidyAutoArchive) ?? DEFAULTS.TIDY_AUTO_ARCHIVE,
    tidyAutoDelete: readConfigField(raw.tidyAutoDelete) ?? DEFAULTS.TIDY_AUTO_DELETE,
    tidyCheckIntervalMinutes: readConfigField(raw.tidyCheckIntervalMinutes) ?? DEFAULTS.TIDY_CHECK_INTERVAL_MINUTES,
    goCliPath: readConfigField(raw.goCliPath) ?? DEFAULTS.GO_CLI_PATH,
    compactReplaceNative: readConfigField(raw.compactReplaceNative) ?? DEFAULTS.COMPACT_REPLACE_NATIVE,
    compactThresholdPercent: readConfigField(raw.compactThresholdPercent) ?? DEFAULTS.COMPACT_THRESHOLD_PERCENT,
    autoPruneToolResults: readConfigField(raw.autoPruneToolResults) ?? DEFAULTS.AUTO_PRUNE_TOOL_RESULTS,
    toolPruneKeepRecent: readConfigField(raw.toolPruneKeepRecent) ?? DEFAULTS.TOOL_PRUNE_KEEP_RECENT,
    compactKeepTokens: readConfigField(raw.compactKeepTokens) ?? DEFAULTS.COMPACT_KEEP_TOKENS,
    compactRuleBudgetTokens: readConfigField(raw.compactRuleBudgetTokens) ?? DEFAULTS.COMPACT_RULE_BUDGET_TOKENS,
    compactSummaryBatchTokens: readConfigField(raw.compactSummaryBatchTokens) ?? DEFAULTS.COMPACT_SUMMARY_BATCH_TOKENS,
    precompactBackground: readConfigField(raw.precompactBackground) ?? DEFAULTS.PRECOMPACT_BACKGROUND,
    handoffPrebuild: readConfigField(raw.handoffPrebuild) ?? DEFAULTS.HANDOFF_PREBUILD,
    toolPruneKeepTokens: readConfigField(raw.toolPruneKeepTokens) ?? DEFAULTS.TOOL_PRUNE_KEEP_TOKENS,
    toolPruneMinPruneTokens: readConfigField(raw.toolPruneMinPruneTokens) ?? DEFAULTS.TOOL_PRUNE_MIN_PRUNE_TOKENS,
    squadModeEnabled: readConfigField(raw.squadModeEnabled) ?? DEFAULTS.SQUAD_MODE_ENABLED,
    directorRecoveryEnabled: readConfigField(raw.directorRecoveryEnabled) ?? DEFAULTS.DIRECTOR_RECOVERY_ENABLED,
  }
  if (resolved.enabled === false) return resolved
  if (typeof resolved.enabled !== 'boolean') throw badConfig('enabled must be a boolean')
  if (!Object.values(CONFIRM_CHANNELS).includes(/** @type {any} */ (resolved.confirmVia))) {
    throw badConfig(`confirmVia ${JSON.stringify(resolved.confirmVia)} must be one of auto|userQuestions|approval`)
  }
  if (!Number.isInteger(resolved.maxArchives) || resolved.maxArchives < LIMITS.MIN_MAX_ARCHIVES || resolved.maxArchives > LIMITS.MAX_MAX_ARCHIVES) {
    throw badConfig(`maxArchives must be an integer in [${LIMITS.MIN_MAX_ARCHIVES}, ${LIMITS.MAX_MAX_ARCHIVES}]`)
  }
  if (!Number.isInteger(resolved.maxArchiveBytes) || resolved.maxArchiveBytes < LIMITS.MIN_MAX_ARCHIVE_BYTES || resolved.maxArchiveBytes > LIMITS.MAX_MAX_ARCHIVE_BYTES) {
    throw badConfig(`maxArchiveBytes must be an integer in [${LIMITS.MIN_MAX_ARCHIVE_BYTES}, ${LIMITS.MAX_MAX_ARCHIVE_BYTES}]`)
  }
  if (typeof resolved.dataDir !== 'string') throw badConfig('dataDir must be a string')
  try {
    validateKtRewindSettings(resolved)
  } catch (error) {
    throw badConfig(messageOf(error).replace(/^kt-rewind settings: /u, ''))
  }
  return resolved
}

/**
 * 插件挂载。enabled:false 时不注册任何东西；非法配置在加载期响亮抛错。
 * @param {import('@deepseek-ai/cordis').Context} ctx - Cordis 上下文。
 * @param {Record<string, any>} [config] - 插件配置。
 */
export async function apply(ctx, config = {}) {
  const resolved = resolveConfig(config)
  if (resolved.enabled === false) return

  const logger = ctx.logger(PLUGIN_NAME)
  /** @type {(message: string) => void} */
  const warn = (message) => logger.warn(message)

  // 运行时版本门（Q24）：版本可读且不在已验证清单 → 记录原因并停用，不带着未知差异改会话。
  const hostCompat = checkHostCompatibility(readHostDshVersion())
  if (!hostCompat.ok) {
    warn(hostCompat.detail)
    return
  }

  // 活配置：新宿主把 volatile 字段解析为引用并就地更新，读值一律走 getLive()。
  let liveConfig = resolved
  const volatileRefs = collectVolatileRefs(config)
  let volatileValues = volatileRefs.map(ref => ref.get())
  const getLive = () => {
    if (volatileRefs.length === 0) return liveConfig
    const current = volatileRefs.map(ref => ref.get())
    if (current.some((value, index) => value !== volatileValues[index])) {
      volatileValues = current
      liveConfig = resolveConfig(config)
    }
    return liveConfig
  }
  const dataDirOf = () => archive.resolveDataDir(getLive().dataDir)
  const handoffHost = createHandoffHost({ ctx, getLive, warn, dataDirOf, getPrecompact: () => precompact })
  try { ctx.effect(() => () => handoffHost.dispose?.(), 'kt-rewind.handoff-draft.dispose') } catch { /* noop */ }
  const tidyHost = createTidyHost({ ctx, getLive, warn, dataDirOf })
  // 上下文守护（Context Guard）：重型全局 MCP 按需挂载/卸载（非遮罩）；独立落盘 context-guard.json，不走 volatile Config。
  // createContextGuard 内部通过 ctx.effect 注册 dispose，插件 fiber 卸载时会自动 dispose 所有按需句柄并关闭 watcher/timer。
  let contextGuard = null
  try {
    contextGuard = createContextGuard({ ctx, dataDir: dataDirOf(), logger, warn })
    ctx.effect(() => () => contextGuard?.dispose(), 'kt-rewind.context-guard.plugin-dispose')
  } catch (error) {
    warn(`context-guard init failed: ${messageOf(error)}`)
  }
  // 小队模式（Squad Mode）：由本插件向 agentPresets 注入 squad 预设与执行门禁，卸载/关闭时自动注销。
  // 失败隔离：注入异常仅告警，不影响回退、交接与整理主功能。
  let squadMode = null
  try {
    squadMode = createSquadMode({ ctx, getLive, warn })
    ctx.effect(() => () => squadMode?.dispose(), 'kt-rewind.squad-mode.dispose')
  } catch (error) {
    warn(`squad-mode init failed: ${messageOf(error)}`)
  }
  // 导演模式现场恢复（director-v2）：回退/压缩后从项目磁盘重建现场卡；
  // 只对当前活跃的导演项目生效，未绑定项目的会话完全不注入。
  // 与其它 host 一致：返回的 dispose 交给 ctx.effect，disable/卸载时释放
  // systemPrompt 段与 ctx.on 监听，避免热重载后旧段残留、同 name 双注册。
  try {
    const directorRecovery = installDirectorRecovery({ ctx, getLive, dataDirOf, warn })
    ctx.effect(() => () => directorRecovery.dispose(), 'kt-rewind.director-recovery.dispose')
  } catch (error) {
    warn(`director recovery init failed: ${messageOf(error)}`)
  }
  const toolStatus = createToolStatusController({ ctx, getContextGuard: () => contextGuard })
  ctx.effect(() => () => toolStatus.dispose(), 'kt-rewind.tool-status.dispose')
  /**
   * @param {{sessionId?: unknown}} [op] - contextGuardGet 入参。
   * @returns {{ok: true, json: string} | {ok: false, error: string}}
   */
  const contextGuardGet = (op = {}) => {
    try {
      if (!contextGuard) return { ok: false, error: '上下文守护未初始化' }
      const sessionId = typeof op?.sessionId === 'string' && op.sessionId !== '' ? op.sessionId : undefined
      return { ok: true, json: JSON.stringify(contextGuard.getSnapshot(sessionId)) }
    } catch (error) {
      return { ok: false, error: messageOf(error) }
    }
  }
  /**
   * @param {Record<string, any>} op - contextGuardAction 入参。
   * @returns {Promise<{ok: true, json: string} | {ok: false, error: string}>}
   */
  const contextGuardAction = async (op) => {
    try {
      if (!contextGuard) return { ok: false, error: '上下文守护未初始化' }
      const data = await contextGuard.applyAction(op)
      return { ok: true, json: JSON.stringify(data) }
    } catch (error) {
      return { ok: false, error: messageOf(error) }
    }
  }
  // 后台预写草稿管理器（纯内存；不写会话事件/归档，回退与压缩时自动作废）
  const precompact = createPrecompactManager({
    getLive,
    warn,
    generate: async ({ sessionId, signal, shadowedSeqs, batchTokens, modelContextWindow }) => {
      const session = resolveSessionForPrecompact(sessionId)
      if (!session) return { ok: false, error: '预写时会话不可用' }
      const { runProgressSummary } = await import('./lib/compaction-host.mjs')
      const r = await runProgressSummary({
        ctx, dataDir: dataDirOf(), sessionId, events: sessionEvents(session),
        plan: { shadowedSeqs, turnSplit: null },
        focus: '', batchTokens, modelContextWindow, signal, warn,
      })
      if (!r || r.ok !== true || typeof r.markdown !== 'string') return { ok: false, error: r?.error || '预写摘要未产出正文' }
      return { ok: true, markdown: r.markdown, provider: r.provider, model: r.model }
    },
  })
  try { ctx.effect(() => () => precompact.dispose(), 'kt-rewind.precompact.dispose') } catch { /* noop */ }

  function resolveSessionForPrecompact(sessionId) {
    try {
      const s = ctx.get('sessions')?.get?.(sessionId)
      if (s) return s
    } catch { /* noop */ }
    try { return ctx.get('agents')?.get?.(sessionId)?.session } catch { return undefined }
  }

  // 非 tool/result 的 surface replace（回退/删除标记、压缩交接文档、撤销标记）一律作废预写草稿；
  // 只有插件回退/删除标记进入回退冷静期，压缩替换只递增 epoch 清草稿。
  ctx.on('session/event', (session, event) => {
    try {
      if (!session || !event || event.type === 'tool/result') return
      if (event.type === 'turn/end') {
        handoffHost.scheduleTurnEndPrebuild?.(session)
        return
      }
      if (event.surfaceOp?.op !== 'replace') return
      const kind = String(event.data?.source?.kind || '')
      precompact.invalidate(String(session.id), { rewind: kind === MARKER_SOURCE_KIND, reason: `surface replace ${kind}` })
      try { handoffHost.invalidateDraft?.(String(session.id)) } catch { /* noop */ }
    } catch { /* 绝不干扰会话事件提交 */ }
  })

  function readContextWindowTokens(session) {
    try {
      const tm = ctx.get('tokenMeter')
      const p = tm?.contextPressure?.(session)
      if (p && Number.isFinite(p.contextWindow) && p.contextWindow > 0) return p.contextWindow
    } catch { /* noop */ }
    return undefined
  }

  /**
   * 统一拼接最终进度摘要正文 + 用户硬规则原话区 + 机械实时清单 + 元数据注释（不含外层 <compacted-summary> 包装）。
   * 手动压缩再用 composeCompactReplacement 包装；引擎接管直接把返回值交给宿主 frameSummary。
   */
  async function buildCompactDocument({ session, progressMarkdown, focus = '' }) {
    const { collectHardRulesBlock, collectMechanicalBlocks, renderMetaComment, parseMetaFromText } = await import('./lib/preserve-blocks.mjs')
    const allEvents = sessionEvents(session)
    const bySeq = new Map(allEvents.map(e => [e.seq, e]))
    const surfaceEvents = (session.surface?.nodes || []).map(seq => bySeq.get(seq)).filter(Boolean)
    const live = getLive()
    const hardRules = collectHardRulesBlock({ allEvents, surfaceEvents, focus, maxTokens: live.compactRuleBudgetTokens })

    let prevMechanical = { readFiles: [], modifiedFiles: [] }
    for (let i = surfaceEvents.length - 1; i >= 0; i -= 1) {
      const e = surfaceEvents[i]
      if (e.type === 'user/message' && String(e.data?.source?.kind || '').includes('compact')) {
        const text = (e.data?.content || []).map(b => b?.text || '').join('')
        const meta = parseMetaFromText(text)
        if (meta && (Array.isArray(meta.readFiles) || Array.isArray(meta.modifiedFiles))) {
          prevMechanical = { readFiles: Array.isArray(meta.readFiles) ? meta.readFiles : [], modifiedFiles: Array.isArray(meta.modifiedFiles) ? meta.modifiedFiles : [] }
        }
        break
      }
    }
    const mech = collectMechanicalBlocks({ surfaceEvents, prevMechanical })
    const parts = [String(progressMarkdown || '').trim(), hardRules.text, mech.text].filter(s => typeof s === 'string' && s.trim() !== '')
    const metaText = renderMetaComment({
      ruleSeqs: Array.isArray(hardRules.ruleSeqs) ? hardRules.ruleSeqs : [],
      readFiles: mech.readFiles || [],
      modifiedFiles: mech.modifiedFiles || [],
    })
    return parts.join('\n\n') + metaText
  }

  // 自动压缩后台预写：只在接近自动压缩触发线（阈值 - 60,000 token）时尝试启动，内部再做开关与冷静期判定。
  function precompactTick(agent) {
    const session = agent?.session
    if (!session) return
    const live = getLive()
    if (live.precompactBackground === false || live.compactReplaceNative !== true) return
    if (precompact.status(String(session.id)).cooldown) return
    let contextTokens
    let contextWindow
    try {
      const tm = ctx.get('tokenMeter')
      const p = tm?.contextPressure?.(session)
      if (p) {
        if (Number.isFinite(p.tokens)) contextTokens = p.tokens
        if (Number.isFinite(p.contextWindow) && p.contextWindow > 0) contextWindow = p.contextWindow
      }
    } catch { /* fallback 到最近 usage */ }
    if (!contextWindow) contextWindow = readContextWindowTokens(session)
    if (!contextWindow || contextWindow <= 0) return
    if (!Number.isFinite(contextTokens)) {
      const tail = sessionEvents(session).slice(-120)
      for (let i = tail.length - 1; i >= 0; i -= 1) {
        const u = tail[i]?.type === 'assistant/message' ? tail[i].data?.usage : undefined
        if (u) { contextTokens = (u.inputTokens || 0) + (u.cacheReadTokens || 0); break }
      }
    }
    if (!Number.isFinite(contextTokens)) return
    const pct = Number(live.compactThresholdPercent)
    const ratio = Number.isFinite(pct) && pct > 0 ? Math.min(pct, 99) / 100 : 0.8
    const triggerTokens = Math.floor(contextWindow * ratio)
    const shadowedSeqs = (() => {
      try {
        const plan = planCompact(sessionEvents(session), surfaceNodesOf(session), { keepTokens: Math.max(2000, Math.floor(contextWindow * 0.16)) })
        return plan.ok ? plan.shadowedSeqs : null
      } catch { return null }
    })()
    if (!shadowedSeqs) return
    precompact.maybeStart({
      sessionId: String(session.id), contextTokens, triggerTokens,
      modelContextWindow: contextWindow, batchTokens: live.compactSummaryBatchTokens,
      shadowedSeqs,
    })
  }

  // 可选：接管宿主原生压缩（compactReplaceNative 开关打开时生效；关闭时原样走原生摘要）。
  const compactionOverride = installCompactionOverride({ ctx, getLive, dataDirOf, warn, buildDocument: buildCompactDocument, precompact, precompactTick })

  // --- 存储领域 'kt-rewind'：惰性解析 + 记忆化（storageDomain 可选；缺失时命令返回结构化错误）。
  /** @type {Promise<any> | undefined} */
  let tablePromise
  /** @type {any} */
  let openedDomain
  const getTablePromise = () => {
    if (tablePromise !== undefined) return tablePromise
    const storageDomain = ctx.get('storageDomain')
    tablePromise = storageDomain === undefined
      ? Promise.reject(registryUnavailable(
        'the storageDomain service is not composed in this profile — add the storage stack rows '
        + '(@deepseek-ai/dsh-storage + @deepseek-ai/dsh-storage-json with config.root + '
        + '@deepseek-ai/dsh-storage-domain with config.backend: json) to enable kt-rewind checkpoints',
      ))
      : (async () => {
          const domain = await storageDomain.open(ktRewindDomainSpec)
          openedDomain = domain
          ctx.effect(() => () => { void domain.close() }, `${PLUGIN_NAME}.domain.close`)
          return domain.table('checkpoints')
        })()
    tablePromise.catch(() => {})
    return tablePromise
  }

  // 领域/归档写操作串行链。
  let ops = Promise.resolve()
  /** @type {any} undo 重放期间正在 append 的会话（同步标志位，抑制自动检查点）。 */
  let undoReplay
  /** @template T @param {() => Promise<T>} fn @returns {Promise<T>} */
  const schedule = (fn) => {
    const run = ops.then(fn, fn)
    ops = run.then(() => undefined, () => undefined)
    return run
  }
  const drain = async () => { await ops.catch(() => {}) }

  // --- 每会话短号：单调、持久、永不复用（记录 short 为权威，领域 global 槽防复用）。
  let warnedNoCounterSlot = false
  const shortCounterSlot = () => {
    const domain = openedDomain
    if (domain === undefined) return undefined
    try {
      return domain.global
    } catch {
      return undefined
    }
  }
  const shortWatermarkOf = (sessionId) => {
    const slot = shortCounterSlot()
    if (slot === undefined) {
      if (!warnedNoCounterSlot) {
        warnedNoCounterSlot = true
        warn('storage domain has no global slot (older host row): checkpoint short numbers fall back to the highest stored number')
      }
      return 0
    }
    const value = slot.get()?.shortCounters?.[sessionId]
    return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : 0
  }
  const raiseShortWatermark = async (sessionId, value) => {
    const slot = shortCounterSlot()
    if (slot === undefined) return
    const current = slot.get() ?? {}
    const counters = { ...current.shortCounters }
    const existing = counters[sessionId]
    if (Number.isInteger(existing) && existing >= value) return
    counters[sessionId] = value
    await slot.set({ ...current, shortCounters: counters })
  }
  /**
   * 短号对账：给缺 short 的记录按创建序补号并持久化；返回对账后的高水位。
   * @param {any} table - 检查点表。
   * @param {string} sessionId - 会话 id。
   * @returns {Promise<number>} 高水位。
   */
  /** @type {Map<string, any[]>} 每会话检查点记录缓存：首次从表加载，后续增量更新，避免每次全表扫描 O(n²)。 */
  const shortRecordsBySession = new Map()
  async function ensureShortNumbers(table, sessionId) {
    let mine = shortRecordsBySession.get(sessionId)
    if (mine === undefined) {
      mine = [...table.entries()]
        .filter(([, record]) => record.sessionId === sessionId)
        .map(([, record]) => record)
      shortRecordsBySession.set(sessionId, mine)
    }
    const watermark = shortWatermarkOf(sessionId)
    const plan = planShortNumbers(mine, watermark)
    for (const assignment of plan.assignments) {
      const current = table.get(assignment.id)
      if (current === undefined) continue
      const updated = { ...current, short: assignment.short }
      await table.put(assignment.id, updated)
      const cached = mine.find(record => record.id === assignment.id)
      if (cached !== undefined) cached.short = assignment.short
    }
    if (plan.high !== watermark) await raiseShortWatermark(sessionId, plan.high)
    return plan.high
  }

  // --- 自动检查点：每条真实用户消息（append、source.kind='user'）记录一条。
  // 宿主注入的 user/message（runtime-context / skill-catalog / time-context 等）不是用户消息，不记录。
  // undo 重放归档事件期间同样不记录（恢复的是历史消息，不是新发送的用户消息）。
  ctx.on('session/event', (session, event) => {
    if (event?.type !== 'user/message') return
    if (event.surfaceOp !== 'append') return
    if (event.data?.source?.kind !== 'user') return
    if (undoReplay === session) return
    const sessionId = String(session.id)
    const seq = event.seq
    const time = typeof event.time === 'number' && Number.isFinite(event.time) ? Math.trunc(event.time) : Date.now()
    const preview = previewOfUserMessage(event.data, LIMITS.PREVIEW_LENGTH)
    void schedule(async () => {
      try {
        const table = await getTablePromise()
        const high = await ensureShortNumbers(table, sessionId)
        const short = high + 1
        const record = {
          id: randomUUID(),
          short,
          sessionId,
          seq,
          time,
          kind: CHECKPOINT_KINDS.AUTO,
          preview,
        }
        await table.put(record.id, record)
        shortRecordsBySession.get(sessionId)?.push(record)
        await raiseShortWatermark(sessionId, short)
      } catch (error) {
        warn(`auto checkpoint failed: ${messageOf(error)}`)
      }
    })
  })

  // --- session projection 'kt-rewind'（可选能力；随插件 fiber 卸载撤销）。
  const projectionStatus = { registered: false, error: undefined, ready: Promise.resolve() }
  ctx.inject(['sessionProjections'], (projectionCtx) => {
    try {
      const handle = projectionCtx.sessionProjections.register(ktRewindProjectionDefinition)
      if (handle !== null && typeof handle === 'object' && typeof handle.then === 'function') {
        projectionStatus.ready = Promise.resolve(handle).then(
          () => { projectionStatus.registered = true; projectionStatus.error = undefined },
          (error) => { projectionStatus.registered = false; projectionStatus.error = error; warn(`session projection registration failed: ${messageOf(error)}`) },
        )
      } else {
        projectionStatus.registered = true
      }
    } catch (error) {
      projectionStatus.error = error
      warn(`session projection registration failed: ${messageOf(error)}`)
    }
  })

  // --- 会话检查点记录读取（含短号对账）。
  async function recordsFor(session) {
    const sessionId = String(session.id)
    const table = await getTablePromise()
    await ensureShortNumbers(table, sessionId)
    const rows = [...table.entries()]
      .filter(([, record]) => record.sessionId === sessionId)
      .map(([, record]) => record)
    rows.sort((a, b) => (a.short ?? 0) - (b.short ?? 0) || a.time - b.time || a.seq - b.seq)
    return rows
  }

  /** @param {any} session */
  async function handleList(session) {
    try {
      await drain()
      const rows = await recordsFor(session)
      const surface = new Set(surfaceNodesOf(session))
      const formatted = rows.map(record => ({ ...record, rewound: !surface.has(record.seq) }))
      return { kind: 'success', text: formatCheckpointList(formatted, { sessionId: String(session.id) }) }
    } catch (error) {
      return { kind: 'error', text: `kt-rewind: 无法读取检查点：${messageOf(error)}` }
    }
  }

  /**
   * 归档被遮蔽的 surface 节点并追加 replace 标记事件（核心原语）。
   * @param {any} session - 会话。
   * @param {any} plan - 成功的截断规划（含 startSeq/endSeq/shadowedSeqs/affected）。
   * @param {{checkpointShort?: number}} [meta] - 归档元数据。
   * @returns {Promise<{ok: true, affected: number, startSeq: number, endSeq: number, markerSeq: number, archiveId: string, warning: string} | {ok: false, error: string}>} 结果。
   */
  /** 给手动压缩 replace 套上官方 compaction/start -> summary -> replace -> end 日志生命周期，触发系统提示按当前预设重建。 */
  async function runManualCompactionWithLifecycle(session, fresh, opts, summaryMeta) {
    const compactionId = randomUUID()
    session.append('compaction/start', buildManualCompactionLifecycleData({ phase: 'start', compactionId }), {})
    const tokenCount = Array.isArray(fresh.shadowedSeqs)
      ? fresh.shadowedSeqs.reduce((sum, seq) => {
          const e = sessionEvents(session).find(item => item.seq === seq)
          const text = JSON.stringify(e?.data?.message?.content ?? e?.data?.content ?? '')
          return sum + Math.ceil(text.length / 3)
        }, 0)
      : 0
    session.append('compaction/summary', buildManualCompactionLifecycleData({
      phase: 'summary',
      compactionId,
      plan: fresh,
      summaryText: opts.replacementText,
      provider: summaryMeta?.provider,
      model: summaryMeta?.model,
      tokenCount,
    }), {})
    let closed = false
    const closeEnd = (errorText) => {
      if (closed) return
      closed = true
      try {
        session.append('compaction/end', buildManualCompactionLifecycleData({ phase: 'end', compactionId, error: errorText }), {})
      } catch (endError) {
        warn(`kt-rewind: compaction/end append failed: ${messageOf(endError)}`)
      }
    }
    try {
      const replaced = await archiveAndReplace(session, fresh, opts)
      if (!replaced.ok) closeEnd(replaced.error)
      else closeEnd()
      return replaced
    } catch (error) {
      closeEnd(messageOf(error))
      throw error
    }
  }

  async function archiveAndReplace(session, plan, meta = {}) {
    const sessionId = String(session.id)
    const events = sessionEvents(session)
    const shadowedEvents = plan.shadowedSeqs
      .map(seq => events.find(event => event.seq === seq))
      .filter(event => event !== undefined)
      .map(event => JSON.parse(JSON.stringify(event)))
    const dataDir = dataDirOf()
    const archiveId = randomUUID()
    const createdAt = Date.now()
    let blob
    try {
      blob = await archive.writeArchiveBlob(dataDir, {
        id: archiveId,
        sessionId,
        startSeq: plan.startSeq,
        endSeq: plan.endSeq,
        checkpointShort: meta.checkpointShort,
        createdAt,
        events: shadowedEvents,
      })
    } catch (error) {
      return { ok: false, error: `归档失败，未执行操作：${messageOf(error)}` }
    }
    const markerData = {
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text: typeof meta.replacementText === 'string' && meta.replacementText !== '' ? meta.replacementText : REWIND_MARKER_TEXT }],
      source: { kind: typeof meta.sourceKind === 'string' && meta.sourceKind !== '' ? meta.sourceKind : MARKER_SOURCE_KIND },
    }
    let marker
    try {
      marker = session.append('user/message', markerData, {
        surfaceOp: { op: 'replace', startSeq: plan.startSeq, endSeq: plan.endSeq },
        sourceEventSeqs: seqsForStorage(plan.shadowedSeqs),
      })
    } catch (error) {
      await archive.removeArchiveFile(dataDir, blob.file).catch(() => {})
      return { ok: false, error: `追加回退标记失败，未修改会话：${messageOf(error)}` }
    }
    let warning = ''
    try {
      await archive.appendArchiveEntry(dataDir, {
        id: archiveId,
        sessionId,
        checkpointShort: meta.checkpointShort ?? null,
        startSeq: plan.startSeq,
        endSeq: plan.endSeq,
        affected: plan.affected,
        markerSeq: marker.seq,
        createdAt,
        file: blob.file,
        bytes: blob.bytes,
        ...(typeof meta.archiveKind === 'string' && meta.archiveKind !== '' ? { kind: meta.archiveKind } : {}),
        undone: false,
      })
      await archive.enforceArchiveLimits(dataDir, {
        maxArchives: getLive().maxArchives,
        maxArchiveBytes: getLive().maxArchiveBytes,
      })
    } catch (error) {
      warning = `（注意：归档索引写入失败，undo 可能不可用：${messageOf(error)}）`
      warn(`archive index update failed: ${messageOf(error)}`)
    }
    return {
      ok: true,
      affected: plan.affected,
      startSeq: plan.startSeq,
      endSeq: plan.endSeq,
      markerSeq: marker.seq,
      archiveId,
      warning,
    }
  }

  /**
   * 按操作类型选截断规划函数（performTruncation 首次规划与串行重校验共用）。
   * @param {'rewind' | 'rewind-to' | 'delete' | 'delete-turn' | 'withdraw'} kind - 操作类型。
   * @param {readonly any[]} events - 会话事件。
   * @param {readonly number[]} surface - surface 节点 seq。
   * @param {number} targetSeq - 目标 seq。
   * @returns {any} 规划结果。
   */
  function planForKind(kind, events, surface, targetSeq) {
    if (kind === 'delete') return planDelete(events, surface, targetSeq)
    if (kind === 'delete-turn') return planDeleteTurn(events, surface, targetSeq)
    if (kind === 'rewind-to') return planRewindAfterMessage(events, surface, targetSeq)
    return planRewindBeforeMessage(events, surface, targetSeq)
  }

  /**
   * 追加 hide-range 记录：把本次 replace 区间内（含该回合收尾）的非 surface 生命周期事件
   * 一并交给界面隐藏，保证 turn/end 上的「本轮运行失败」报错卡随回退/删除/重试一起消失。
   * 删除类沿用 computeUiHiddenSeqsForPlan 的既有口径；回退/重试/撤回按区间所属回合计算。
   * @param {any} session - 会话。
   * @param {any} plan - 成功的截断规划（含 startSeq/endSeq/shadowedSeqs）。
   * @param {number} markerSeq - replace 标记事件 seq（投影按它合并区间）。
   * @param {'rewind' | 'rewind-to' | 'delete' | 'delete-turn' | 'withdraw' | 'retry'} kind - 操作类型。
   */
  function appendHideRangeRecord(session, plan, markerSeq, kind) {
    try {
      const uiSeqs = kind === 'delete' || kind === 'delete-turn'
        ? computeUiHiddenSeqsForPlan(sessionEvents(session), plan, kind, surfaceNodesOf(session))
        : computeUiHiddenSeqsForRange(sessionEvents(session), plan, surfaceNodesOf(session))
      appendPluginRecord(session, HIDE_RANGE_RECORD_TYPE, {
        startSeq: plan.startSeq,
        endSeq: plan.endSeq,
        markerSeq,
        seqs: uiSeqs,
      })
    } catch (error) {
      warn(`kt-rewind: hide-range record append failed: ${messageOf(error)}`)
    }
  }

  /**
   * 通用截断操作（rewind / rewind-to / delete / delete-turn / withdraw）：空闲检查 → 规划 → 可选确认门 →
   * 串行重校验 → 归档 + replace 标记追加。
   * - rewind：命令回退到检查点之前（从目标到末尾）；
   * - rewind-to：消息行「回退到此」（保留目标消息，只移除其后的对话）；
   * - delete：只删目标一条（assistant 连同其工具结果组）；
   * - delete-turn：从目标用户消息删到下一轮用户消息之前（整轮）；
   * - withdraw：仅最后一条真实用户消息；删除该轮到末尾并把原文回填输入框。
   * @param {any} session - 会话。
   * @param {any} agent - agent（确认门用）。
   * @param {{targetSeq: number, kind?: 'rewind' | 'rewind-to' | 'delete' | 'delete-turn' | 'withdraw', requireConfirm?: boolean, signal?: AbortSignal, checkpointShort?: number}} opts - 选项。
   * @returns {Promise<{ok: true, affected: number, startSeq: number, endSeq: number, markerSeq: number, archiveId: string, warning: string, text?: string} | {ok: false, error: string}>} 结果。
   */
  async function performTruncation(session, agent, opts) {
    const { targetSeq, kind = 'rewind', requireConfirm = false, signal } = opts
    if (!Number.isInteger(targetSeq) || targetSeq < 0) {
      return { ok: false, error: `目标 seq 必须是非负整数（收到 ${String(targetSeq)}）` }
    }
    const busy = busyReason(sessionEvents(session))
    if (busy !== null) {
      return { ok: false, error: `会话正忙（${busy}），无法执行；请等待当前生成/工具调用结束并处于空闲状态后再试` }
    }
    const events = sessionEvents(session)
    const surface = surfaceNodesOf(session)
    const targetEvent = events.find(event => event.seq === targetSeq)
    if (kind === 'withdraw' && targetEvent?.type !== 'user/message') {
      return { ok: false, error: `只能撤回用户消息（seq ${targetSeq} 不是 user/message）` }
    }
    // 只允许对真实用户消息（source.kind='user'）做回退/删除/撤回；宿主注入的上下文消息不是用户消息。
    if (targetEvent?.type === 'user/message' && targetEvent?.data?.source?.kind !== 'user') {
      const injectedKind = String(targetEvent?.data?.source?.kind ?? 'unknown')
      return { ok: false, error: `只能对真实用户消息执行该操作（seq ${targetSeq} 是宿主注入的 ${injectedKind} 消息）` }
    }
    // 撤回并重发只针对最后一条用户轮；中间轮用「删除整轮」保留后续对话。
    if (kind === 'withdraw' && targetEvent?.type === 'user/message'
      && targetEvent?.data?.source?.kind === 'user'
      && !isLastRealUserMessage(events, surface, targetSeq)) {
      return { ok: false, error: '撤回并重发只能用于最后一条用户消息；要删掉中间某一轮并保留后面的对话，请用「删除整轮」' }
    }
    const plan = planForKind(kind, events, surface, targetSeq)
    if (!plan.ok) return { ok: false, error: `${plan.error.message}（${plan.error.code}）` }
    const withdrawText = kind === 'withdraw' ? extractUserMessageText(targetEvent?.data) : undefined
    let checkpointShort = opts.checkpointShort
    if (checkpointShort === undefined) {
      try {
        const rows = await recordsFor(session)
        const match = rows.find(row => row.seq === targetSeq) ?? [...rows].reverse().find(row => row.seq <= targetSeq)
        checkpointShort = match?.short
      } catch {
        checkpointShort = undefined
      }
    }
    if (requireConfirm) {
      const action = kind === 'delete'
        ? '删除该消息'
        : kind === 'delete-turn'
          ? '删除整轮（该用户消息及本轮的助手回复/工具调用与结果，后续轮保留）'
          : kind === 'rewind-to'
            ? '回退到此消息（保留该消息，移除其后的对话）'
            : kind === 'withdraw'
              ? '撤回该消息并回填原文'
              : `回退到检查点 #${checkpointShort ?? '?'} 之前`
      const summary = `将${action}：遮蔽当前 surface 的 ${plan.affected} 个节点（seq ${plan.startSeq}..${plan.endSeq}）。被遮蔽内容会先归档，可用 /kt-rewind undo 撤销。`
      const verdict = await confirmRewind({ ctx, confirmVia: getLive().confirmVia, summary }, agent, signal)
      if (!verdict.allowed) {
        const verb = kind === 'delete' ? '删除' : kind === 'delete-turn' ? '删除整轮' : kind === 'withdraw' ? '撤回' : '回退'
        return { ok: false, error: `未执行${verb}（${verdict.reason ?? 'confirmation denied'}）` }
      }
    }
    return schedule(async () => {
      const busyAgain = busyReason(sessionEvents(session))
      if (busyAgain !== null) return { ok: false, error: `会话正忙（${busyAgain}），未执行操作` }
      const fresh = planForKind(kind, sessionEvents(session), surfaceNodesOf(session), targetSeq)
      if (!fresh.ok) return { ok: false, error: `${fresh.error.message}（${fresh.error.code}）` }
      const replaceMeta = { checkpointShort }
      if (kind === 'delete-turn') {
        replaceMeta.replacementText = '此处的一轮对话（含提问、助手回复与工具过程）已被删除，不再进入当前上下文。'
      } else if (kind === 'delete') {
        replaceMeta.replacementText = '此处的一条消息已被删除，不再进入当前上下文。'
      }
      const replaced = await archiveAndReplace(session, fresh, replaceMeta)
      if (!replaced.ok) return replaced
      appendHideRangeRecord(session, fresh, replaced.markerSeq, kind)
      return { ...replaced, text: withdrawText }
    })
  }

  /**
   * 撤销本会话最近一条未撤销归档：空闲检查 → 读取归档 → 重新追加归档事件
   * （surfaceOp append，新 seq）→ 标记归档已撤销。
   * @param {any} session - 会话。
   * @returns {Promise<{ok: true, affected: number, restoredSeqs: number[], entryId: string, text: string} | {ok: false, error: string}>} 结果。
   */
  async function performUndo(session) {
    precompact.invalidate(String(session.id), { rewind: true, reason: 'undo' })
    return schedule(async () => {
      const busy = busyReason(sessionEvents(session))
      if (busy !== null) {
        return { ok: false, error: `会话正忙（${busy}），无法撤销；请等待当前生成/工具调用结束并处于空闲状态后再试` }
      }
      const sessionId = String(session.id)
      const dataDir = dataDirOf()
      let entry
      try {
        const entries = await archive.listSessionArchives(dataDir, sessionId)
        entry = entries.filter(item => item.undone !== true).at(-1)
      } catch (error) {
        return { ok: false, error: `无法读取归档索引：${messageOf(error)}` }
      }
      if (entry === undefined) {
        return { ok: false, error: '当前会话没有可撤销的回退' }
      }
      // 顺序约束：只能撤销日志里最后一个 surface replace，避免连续 undo 顺序颠倒。
      // 回退后继续对话再 undo 是受支持的流程：归档消息会作为新 turn 追加到末尾。
      const logEvents = sessionEvents(session)
      // tool/result 的占位符替换不算结构性回退标记，不能挡住随后立即 undo。
      const lastReplace = [...logEvents].reverse().find(event => event?.surfaceOp?.op === 'replace' && event.type !== 'tool/result')
      if (lastReplace === undefined || lastReplace.seq !== entry.markerSeq) {
        return { ok: false, error: `只能撤销最近一次回退/压缩：归档 ${String(entry.id).slice(0, 8)} 的标记 seq ${String(entry.markerSeq)} 不是当前日志最后一个 surface replace（最新是 ${lastReplace === undefined ? '无' : `seq ${lastReplace.seq}`}）` }
      }
      let blob
      try {
        blob = await archive.readArchiveBlob(dataDir, entry)
      } catch (error) {
        const code = /** @type {{code?: string}} */ (error).code
        if (code === 'ARCHIVE_MISSING') {
          return { ok: false, error: `最近一次回退的归档已被清理，无法撤销（归档 ${entry.id} 不存在）` }
        }
        return { ok: false, error: `读取归档失败，无法撤销：${messageOf(error)}` }
      }
      const archived = blob.events.filter(event => event !== null && typeof event === 'object' && typeof event.type === 'string')
      if (archived.length === 0) {
        return { ok: false, error: `归档 ${entry.id} 为空，无法撤销` }
      }
      // 结构化重放：把归档消息重放进一个完整的新 turn（turn/start → step → … → turn/end），
      // 保持日志的轮次/步骤/工具生命周期不变量，持久化层重载时不会判为 corrupt。
      const plan = planUndoReplay(sessionEvents(session), archived)
      if (!plan.ok) return { ok: false, error: `无法规划撤销重放：${plan.error}` }
      if (plan.restored === 0) return { ok: false, error: `归档 ${entry.id} 没有可重放的消息（跳过 ${plan.skipped} 条）` }
      const restoredSeqs = []
      // undo 重放期间抑制自动检查点：session/event 在 append 内同步触发，故用同步标志位。
      undoReplay = session
      let appendError
      let openTurn
      let openStep
      try {
        for (const item of plan.events) {
          const out = session.append(item.type, item.data, item.opts)
          restoredSeqs.push(out.seq)
          if (item.type === 'turn/start') { openTurn = item.data?.turn; openStep = undefined }
          else if (item.type === 'step/start') { openStep = item.data?.step }
          else if (item.type === 'step/end') { openStep = undefined }
          else if (item.type === 'turn/end') { openStep = undefined; openTurn = undefined }
        }
      } catch (error) {
        appendError = error
      } finally {
        undoReplay = undefined
      }
      if (appendError !== undefined) {
        // 部分 append 失败：尽力补齐未闭合的 step/turn，避免日志留下半开生命周期。
        try {
          if (openStep !== undefined) {
            session.append('step/end', { turn: openTurn ?? plan.turn, step: openStep }, {})
            openStep = undefined
          }
          if (openTurn !== undefined) {
            session.append('turn/end', { turn: openTurn, reason: { kind: 'completed' } }, {})
            openTurn = undefined
          }
        } catch (closeError) {
          warn(`undo partial failure close lifecycle failed: ${messageOf(closeError)}`)
        }
        if (restoredSeqs.length === 0) {
          return {
            ok: false,
            error: `恢复归档事件失败（已重放 0/${plan.events.length} 条，归档保持未撤销）：${messageOf(appendError)}`,
          }
        }
        // 已有消息恢复成功：标记归档为部分撤销，禁止重试导致重复重放。
        try {
          await archive.updateArchiveEntry(dataDir, entry.id, {
            undone: true,
            undoneAt: Date.now(),
            restoredSeqs,
            partial: true,
          })
        } catch (stateError) {
          warn(`archive undo partial state update failed: ${messageOf(stateError)}`)
        }
        return {
          ok: false,
          error: `恢复归档事件中途失败（已重放 ${restoredSeqs.length}/${plan.events.length} 条，已补齐未闭合轮次并标记为部分撤销，不能重试以免重复）：${messageOf(appendError)}`,
          restoredSeqs,
        }
      }
      let undoWarning = ''
      let hiddenDocSeq
      if (entry.kind === 'compact' && Number.isInteger(entry.markerSeq) && surfaceNodesOf(session).includes(entry.markerSeq)) {
        // 撤销手动压缩：重放原始消息后，把当前上下文里的压缩交接文档替换为“已撤销压缩”标记，
        // 避免旧摘要继续留在模型上下文里与原文并存。
        try {
          const hideMarker = session.append('user/message', {
            id: randomUUID(),
            role: 'user',
            content: [{ type: 'text', text: '已撤销压缩，原始对话已恢复。' }],
            source: { kind: MARKER_SOURCE_KIND },
          }, {
            surfaceOp: { op: 'replace', startSeq: entry.markerSeq, endSeq: entry.markerSeq },
            sourceEventSeqs: [entry.markerSeq],
          })
          hiddenDocSeq = hideMarker.seq
        } catch (error) {
          undoWarning = `（注意：隐藏压缩交接文档失败，旧文档仍留在上下文中：${messageOf(error)}）`
          warn(`archive undo hide compact doc failed: ${messageOf(error)}`)
        }
      }
      try {
        await archive.updateArchiveEntry(dataDir, entry.id, {
          undone: true,
          undoneAt: Date.now(),
          restoredSeqs,
          ...(hiddenDocSeq === undefined ? {} : { hiddenDocSeq }),
        })
      } catch (error) {
        warn(`archive undo state update failed: ${messageOf(error)}`)
        return {
          ok: false,
          error: `内容已恢复到会话（${restoredSeqs.length} 条消息），但撤销状态写入归档索引失败，归档仍显示未撤销；请勿重试 undo，以免重复恢复：${messageOf(error)}`,
          restoredSeqs,
          entryId: entry.id,
          ...(hiddenDocSeq === undefined ? {} : { hiddenDocSeq }),
        }
      }
      const firstSeq = restoredSeqs[0]
      const lastSeq = restoredSeqs[restoredSeqs.length - 1]
      const actionLabel = entry.kind === 'compact' ? '已撤销最近一次压缩' : '已撤销最近一次回退'
      return {
        ok: true,
        affected: plan.restored,
        restoredSeqs,
        entryId: entry.id,
        ...(hiddenDocSeq === undefined ? {} : { hiddenDocSeq }),
        text: `${actionLabel}（归档 ${String(entry.id).slice(0, 8)}）：在新 turn ${plan.turn} 中重放 ${plan.restored} 条消息（新 seq ${firstSeq}..${lastSeq}），模型重新可见。${entry.kind === 'compact' ? '原压缩交接文档已移出上下文。' : ''}${plan.degraded > 0 ? `（${plan.degraded} 条缺少工具结果的助手消息已降级为文本）` : ''}${undoWarning}`,
      }
    })
  }

  /** @param {any} session @param {any} agent @param {number} short @param {AbortSignal} signal */
  async function handleRewind(session, agent, short, signal) {
    await drain()
    let record
    try {
      const rows = await recordsFor(session)
      record = rows.find(item => item.short === short)
    } catch (error) {
      return { kind: 'error', text: `kt-rewind: 无法读取检查点：${messageOf(error)}` }
    }
    if (record === undefined) {
      return { kind: 'error', text: `kt-rewind: 找不到检查点 #${short}（用 /kt-rewind 查看当前会话检查点）` }
    }
    const result = await performTruncation(session, agent, {
      targetSeq: record.seq,
      kind: 'rewind',
      requireConfirm: true,
      signal,
      checkpointShort: record.short,
    })
    if (!result.ok) return { kind: 'error', text: `kt-rewind: ${result.error}` }
    return {
      kind: 'success',
      text: `kt-rewind: 已回退到检查点 #${record.short} 之前：影响 ${result.affected} 条消息（区间 seq ${result.startSeq}..${result.endSeq}，marker seq ${result.markerSeq}）。被遮蔽内容已归档，可用 /kt-rewind undo 撤销。${result.warning}`,
    }
  }

  /** @param {any} session */
  async function handleUndo(session) {
    const result = await performUndo(session)
    if (!result.ok) return { kind: 'error', text: `kt-rewind: ${result.error}` }
    return { kind: 'success', text: `kt-rewind: ${result.text}` }
  }

  /** @param {any} session @param {string[]} tokens */
  async function handleArchive(session, tokens) {
    const sub = tokens[1]
    if (sub === 'clear') {
      return schedule(async () => {
        const dataDir = dataDirOf()
        const all = tokens.includes('--all') || tokens.includes('all')
        try {
          const count = await archive.clearArchives(dataDir, all ? undefined : String(session.id))
          return {
            kind: 'success',
            text: all
              ? `kt-rewind: 已清空全部归档（${count} 条）；对应回退之后无法 undo。`
              : `kt-rewind: 已清空本会话归档（${count} 条）；对应回退之后无法 undo。`,
          }
        } catch (error) {
          return { kind: 'error', text: `kt-rewind: 清空归档失败：${messageOf(error)}` }
        }
      })
    }
    if (sub === 'list') {
      try {
        const entries = await archive.listSessionArchives(dataDirOf(), String(session.id))
        if (entries.length === 0) return { kind: 'success', text: 'kt-rewind: 当前会话没有归档。' }
        const lines = entries.map(entry => `  ${String(entry.id).slice(0, 8)}  marker seq ${entry.markerSeq}  区间 ${entry.startSeq}..${entry.endSeq}  ${entry.undone ? '[已撤销]' : '[可撤销]'}`)
        return { kind: 'success', text: ['当前会话归档：', ...lines].join('\n') }
      } catch (error) {
        return { kind: 'error', text: `kt-rewind: 读取归档失败：${messageOf(error)}` }
      }
    }
    return { kind: 'error', text: 'kt-rewind: 用法：/kt-rewind archive clear [--all] | archive list' }
  }

  /** @param {any} session @param {any} agent */
  async function handleSelfcheck(session, agent) {
    const lines = []
    let ok = true
    /** @param {boolean} condition @param {string} label @param {string} detail */
    const item = (condition, label, detail) => {
      if (!condition) ok = false
      lines.push(`[${condition ? 'ok' : 'FAIL'}] ${label}${detail ? `: ${detail}` : ''}`)
    }

    // 1) DSH 包版本
    const require = createRequire(import.meta.url)
    const versions = []
    for (const pkg of ['@deepseek-ai/dsh-session', '@deepseek-ai/dsh-session-store', '@deepseek-ai/dsh-session-projection', '@deepseek-ai/dsh-storage-domain', '@deepseek-ai/dsh-commands']) {
      try {
        const info = require(`${pkg}/package.json`)
        versions.push(`${pkg.replace('@deepseek-ai/', '')}@${info.version}`)
      } catch {
        versions.push(`${pkg.replace('@deepseek-ai/', '')}@unknown`)
      }
    }
    item(versions.every(entry => !entry.endsWith('@unknown')), 'DSH packages', versions.join(', '))
    const hostCheck = checkHostCompatibility(readHostDshVersion())
    item(hostCheck.ok, 'host version', hostCheck.detail)

    // 2) 会话关键 API
    const apiChecks = {
      snapshotEvents: typeof session?.snapshotEvents === 'function',
      deriveMessages: typeof session?.deriveMessages === 'function',
      surface: Array.isArray(session?.surface?.nodes),
      append: typeof session?.append === 'function',
    }
    const missingApi = Object.entries(apiChecks).filter(([, present]) => !present).map(([key]) => key)
    item(missingApi.length === 0, 'session API', missingApi.length === 0 ? 'snapshotEvents/deriveMessages/surface/append' : `missing ${missingApi.join(', ')}`)

    // 3) 存储领域
    let storageOk = false
    let storageDetail = ''
    try {
      if (ctx.get('storageDomain') === undefined) {
        storageDetail = 'storageDomain service is not composed'
      } else {
        const table = await getTablePromise()
        storageOk = typeof table?.get === 'function' && typeof table?.put === 'function' && typeof table?.entries === 'function'
        storageDetail = storageOk ? "domain 'kt_rewind' (logical kt-rewind) table 'checkpoints' open" : 'table handle shape unexpected'
      }
    } catch (error) {
      storageDetail = messageOf(error)
    }
    item(storageOk, 'storageDomain', storageDetail)

    // 4) session projection 注册
    await new Promise(resolve => setImmediate(resolve))
    try { await projectionStatus.ready } catch {}
    let projectionOk = false
    let projectionDetail = ''
    if (ctx.get('sessionProjections') === undefined) {
      projectionDetail = 'sessionProjections service is not composed'
    } else if (!projectionStatus.registered) {
      projectionDetail = projectionStatus.error ? messageOf(projectionStatus.error) : 'registration pending or failed'
    } else {
      projectionOk = true
      projectionDetail = "key 'kt-rewind' registered"
      try {
        const registry = ctx.get('sessionProjections')
        if (typeof registry?.snapshot === 'function' && session) {
          const snapshot = registry.snapshot(session)
          if (snapshot?.values !== undefined && Object.hasOwn(snapshot.values, 'kt-rewind')) {
            projectionDetail = "key 'kt-rewind' registered (snapshot served)"
          }
        }
      } catch (error) {
        projectionDetail = `registered but snapshot failed: ${messageOf(error)}`
      }
    }
    item(projectionOk, 'sessionProjections', projectionDetail)

    // 5) 命令注册
    let commandOk = false
    let commandDetail = ''
    try {
      const listed = typeof ctx.commands?.list === 'function' ? ctx.commands.list(agent) : []
      commandOk = Array.isArray(listed) && listed.some(entry => entry?.name === COMMAND_NAME)
      if (!commandOk && typeof ctx.commands?.find === 'function') {
        commandOk = ctx.commands.find(agent, COMMAND_NAME) !== undefined
      }
      commandDetail = commandOk ? `/${COMMAND_NAME} registered` : `/${COMMAND_NAME} not found`
    } catch (error) {
      commandDetail = messageOf(error)
    }
    item(commandOk, 'command', commandDetail)

    // 5b) Typert Remote 服务
    const remoteOk = ctx.get('ktRewind') !== undefined
    item(remoteOk, 'remote service', remoteOk ? 'ktRewind (10 methods: listCheckpoints/rewindTo/deleteMessage/deleteTurn/withdrawMessage/undo/handoffSession/tidyGet/tidySavePolicy/tidyCall)' : 'ktRewind service missing')

    // 6) 归档目录可写
    let archiveOk = false
    let archiveDetail = ''
    try {
      const dir = archive.archiveRoot(dataDirOf())
      await fs.mkdir(dir, { recursive: true })
      await fs.access(dir)
      archiveOk = true
      archiveDetail = dir
    } catch (error) {
      archiveDetail = messageOf(error)
    }
    item(archiveOk, 'archive dir', archiveDetail)

    return {
      kind: ok ? 'success' : 'error',
      text: [`kt-rewind selfcheck: ${ok ? 'PASS' : 'FAIL'}`, ...lines].join('\n'),
    }
  }

  /** 把当前会话交接为新对话（`/kt-rewind handoff` 与 `/kt-handoff` 共用）。 */
  async function handleHandoff(session, focusRaw) {
    if (session === undefined || session === null) {
      return { kind: 'error', text: 'kt-handoff: 当前没有活动会话' }
    }
    try {
      const focus = typeof focusRaw === 'string' ? focusRaw.trim() : ''
      const result = await handoffHost.handoffFromSource({ sessionId: String(session.id), focus, notifySource: true })
      if (!result.ok) return { kind: 'error', text: `kt-handoff: ${result.error}` }
      return {
        kind: 'success',
        text: `kt-handoff: 已创建交接对话「${result.title}」（session ${result.sessionId}），首条交接消息已发送。${result.warning ? `（${result.warning}）` : ''}`,
      }
    } catch (error) {
      return { kind: 'error', text: `kt-handoff: ${messageOf(error)}` }
    }
  }

  /**
   * /kt-rewind 命令处理器。
   * @param {import('@deepseek-ai/dsh-commands').CommandInvocation} invocation - 命令调用。
   * @returns {Promise<{kind: 'success' | 'error', text: string}>} 命令结果。
   */
  const PRESERVE_DOC_MAX_BYTES = 128 * 1024
  const PRESERVE_PREVIEW_MAX_CHARS = 64 * 1024

  /**
   * 组装压缩与交接设置载荷（设置页读取与写入后共用同一形状）。
   * @param {{replaceNative?: boolean, thresholdPercent?: number, handoffEnabled?: boolean, handoffAutoOpen?: boolean}} patch - 本次写入覆盖（用于 mock settings 未刷新 volatile 时回显）。
   */
  async function compactionSettingsPayload(patch = {}) {
    const preservePath = path.join(dataDirOf(), COMPACTION_PRESERVE_FILENAME)
    let preserveExists = false
    let raw = ''
    try {
      raw = await fs.readFile(preservePath, 'utf8')
      preserveExists = true
    } catch {
      preserveExists = false
    }
    const preserveTruncated = raw.length > PRESERVE_PREVIEW_MAX_CHARS
    const preserveContent = preserveTruncated ? raw.slice(0, PRESERVE_PREVIEW_MAX_CHARS) : raw
    const live = getLive()
    return {
      replaceNative: patch.replaceNative !== undefined ? patch.replaceNative : live.compactReplaceNative === true,
      thresholdPercent: patch.thresholdPercent !== undefined ? patch.thresholdPercent : (live.compactThresholdPercent ?? 0),
      preservePath,
      preserveExists,
      preserveContent,
      preserveTruncated,
      activeEngines: compactionOverride.count(),
      handoffEnabled: patch.handoffEnabled !== undefined ? patch.handoffEnabled : live.handoffEnabled !== false,
      handoffAutoOpen: patch.handoffAutoOpen !== undefined ? patch.handoffAutoOpen : live.handoffAutoOpen !== false,
      handoffDialogPrebuild: patch.handoffDialogPrebuild !== undefined ? patch.handoffDialogPrebuild : live.handoffDialogPrebuild === true,
    }
  }

  /**
   * 读取压缩接管开关、阈值与保留要求文档信息（设置页用）。
   * @returns {Promise<{ok: true, json: string}>} 结果。
   */
  async function compactionSettingsInfo() {
    return { ok: true, json: JSON.stringify(await compactionSettingsPayload()) }
  }

  /**
   * 在线读写保留要求文档（空内容 = 删除该文件、恢复不追加）。
   * @param {{content?: unknown}} input - 写入参数。
   */
  async function setPreserveDocument(input) {
    const content = input?.content
    if (typeof content !== 'string') return { ok: false, error: '保留要求内容必须是字符串' }
    if (Buffer.byteLength(content, 'utf8') > PRESERVE_DOC_MAX_BYTES) {
      return { ok: false, error: '保留要求内容不能超过 128 KB，请精简后再保存' }
    }
    const preservePath = path.join(dataDirOf(), COMPACTION_PRESERVE_FILENAME)
    try {
      if (content.trim() === '') {
        await fs.rm(preservePath, { force: true })
      } else {
        await fs.mkdir(path.dirname(preservePath), { recursive: true })
        const tmp = `${preservePath}.tmp-${process.pid}-${Date.now()}`
        try {
          await fs.writeFile(tmp, content, 'utf8')
          await fs.rename(tmp, preservePath)
        } finally {
          await fs.rm(tmp, { force: true }).catch(() => {})
        }
      }
      return { ok: true, json: JSON.stringify(await compactionSettingsPayload()) }
    } catch (error) {
      return { ok: false, error: messageOf(error) }
    }
  }

  /**
   * 写入压缩/交接设置（通过 DSH Settings 持久化，volatile 即时生效）。
   * @param {{replaceNative?: unknown, thresholdPercent?: unknown, handoffEnabled?: unknown, handoffAutoOpen?: unknown}} patch - 要保存的字段。
   * @returns {Promise<{ok: true, json: string} | {ok: false, error: string}>} 结果。
   */
  async function setCompactionSettings(patch) {
    const settings = ctx.get('settings')
    if (settings === undefined || typeof settings.update !== 'function') {
      return { ok: false, error: 'settings 服务不可用，无法保存压缩设置' }
    }
    const fields = {}
    const echo = {}
    if (patch?.replaceNative !== undefined) {
      if (typeof patch.replaceNative !== 'boolean') return { ok: false, error: 'replaceNative 必须是布尔值' }
      fields.compactReplaceNative = patch.replaceNative
      echo.replaceNative = patch.replaceNative
    }
    if (patch?.thresholdPercent !== undefined) {
      const percent = Number(patch.thresholdPercent)
      if (!Number.isInteger(percent) || percent < 0 || percent > 99) {
        return { ok: false, error: '压缩触发阈值必须是 0–99 的整数（百分数；0 或留空 = 使用宿主原生阈值）' }
      }
      fields.compactThresholdPercent = percent
      echo.thresholdPercent = percent
    }
    for (const key of ['handoffEnabled', 'handoffAutoOpen', 'handoffDialogPrebuild']) {
      if (patch?.[key] !== undefined) {
        if (typeof patch[key] !== 'boolean') return { ok: false, error: `${key} 必须是布尔值` }
        fields[key] = patch[key]
        echo[key] = patch[key]
      }
    }
    if (Object.keys(fields).length === 0) return { ok: false, error: '没有可保存的压缩设置' }
    try {
      await settings.update(SETTINGS_NS, fields)
      compactionOverride.sync()
      return { ok: true, json: JSON.stringify(await compactionSettingsPayload(echo)) }
    } catch (error) {
      return { ok: false, error: messageOf(error) }
    }
  }

  /**
   * 压缩交接文档格式的结果文本（命令与 kt_recall 工具共用）。
   * @param {{total: number, hits: Array<{seq: number, role: string, text: string, inContext?: boolean}>}} result - 检索结果。
   * @returns {string} 文本。
   */
  function renderRecallHits(result) {
    if (result.hits.length === 0) return '没有找到匹配的原始证据；可换关键词或按 seq 查询（只能查本会话的对话/工具事件）。'
    const lines = [`命中 ${result.total} 条（显示 ${result.hits.length} 条）：`]
    for (const hit of result.hits) {
      const where = hit.inContext === false ? '（已不在当前上下文，来自归档日志）' : hit.inContext === true ? '（当前上下文可见）' : ''
      lines.push(`〔seq:${hit.seq}〕 ${hit.role}${where}\n${hit.text}`)
    }
    return lines.join('\n\n')
  }

  /**
   * /kt-rewind compact [重点]：按指南文档生成结构化压缩交接文档，替换较早历史（保留最近 2 轮原文），归档旧消息可 undo。
   * @param {any} session - 会话。
   * @param {any} agent - agent。
   * @param {string} focus - 用户指定的压缩重点。
   * @returns {Promise<{kind: string, text: string}>} 命令结果。
   */
  async function handleCompact(session, agent, focus) {
    await drain()
    const busy = busyReason(sessionEvents(session))
    if (busy !== null) return { kind: 'error', text: `kt-rewind compact: 会话正忙（${busy}），无法压缩；请等待当前生成/工具调用结束后再试` }
    precompact.noteCompactionStarted(String(session.id))
    const events = sessionEvents(session)
    const surface = surfaceNodesOf(session)
    const plan = planCompact(events, surface, { keepTokens: getLive().compactKeepTokens })
    if (!plan.ok) return { kind: 'error', text: `kt-rewind compact: ${plan.error.message}（${plan.error.code}）` }
    const { runProgressSummary } = await import('./lib/compaction-host.mjs')
    const summary = await runProgressSummary({
      ctx, dataDir: dataDirOf(), sessionId: String(session.id), events, plan,
      focus, timeoutMs: 180_000, batchTokens: getLive().compactSummaryBatchTokens,
      modelContextWindow: readContextWindowTokens(session), warn,
    })
    if (!summary.ok) return { kind: 'error', text: `kt-rewind compact: ${summary.error}（未修改会话）` }
    const docBody = await buildCompactDocument({ session, progressMarkdown: summary.markdown, focus })
    const replacementText = composeCompactReplacement(docBody)
    const commitWork = async () => {
      const busyAgain = busyReason(sessionEvents(session))
      if (busyAgain !== null) return { kind: 'error', text: `kt-rewind compact: 会话正忙（${busyAgain}），未执行压缩` }
      const fresh = planCompact(sessionEvents(session), surfaceNodesOf(session), { keepTokens: getLive().compactKeepTokens })
      if (!fresh.ok) return { kind: 'error', text: `kt-rewind compact: ${fresh.error.message}（${fresh.error.code}）` }
      if (fresh.startSeq !== plan.startSeq || fresh.endSeq !== plan.endSeq || !sameSeqList(fresh.shadowedSeqs, plan.shadowedSeqs)) {
        return { kind: 'error', text: 'kt-rewind compact: 生成交接文档期间会话可见区间有变化，未修改会话；请重新执行 /kt-rewind compact' }
      }
      const replaced = await runManualCompactionWithLifecycle(session, fresh, { replacementText, sourceKind: COMPACT_SOURCE_KIND, archiveKind: 'compact' }, { provider: summary.provider, model: summary.model })
      if (!replaced.ok) return { kind: 'error', text: `kt-rewind compact: ${replaced.error}` }
      precompact.noteCompactionSucceeded(String(session.id))
      try {
        const live = getLive()
        const prune = pruneOldToolResults({
          session, tokenMeter: compactionOverride.getTokenMeter(), warn,
          keepRecent: live.toolPruneKeepRecent, keepTokens: live.toolPruneKeepTokens,
          minPruneTokens: live.toolPruneMinPruneTokens, modelContextWindow: readContextWindowTokens(session),
        })
        if (prune.pruned > 0) warn(`kt-rewind: cleared ${prune.pruned} old tool outputs (${prune.charsRemoved} chars) after manual compact`)
      } catch (error) {
        warn(`kt-rewind: manual compact tool prune failed: ${messageOf(error)}`)
      }
      const docLength = Array.from(replacementText).length
      const keptNote = fresh.turnSplit ? `含当前长回合后半段原文，前半段已生成接续摘要` : `含最近 ${fresh.keptTurns} 轮用户对话`
      return {
        kind: 'success',
        text: `kt-rewind compact: 已压缩 ${replaced.affected} 个节点（seq ${replaced.startSeq}..${replaced.endSeq}），保留尾部约 ${fresh.keptTokens ?? getLive().compactKeepTokens} token 原文（${keptNote}）；交接文档 ${docLength} 字已写入上下文。可用 /kt-rewind undo 撤销；文档中的〔seq:N〕可用 kt_recall 或 /kt-rewind recall <seq|关键词> 取回原始证据。${replaced.warning}`,
      }
    }
    return schedule(async () => {
      if (agent && typeof agent.runMaintenance === 'function') {
        try { return await agent.runMaintenance(commitWork) } catch (error) {
          if (/already has active work/.test(messageOf(error))) return { kind: 'error', text: 'kt-rewind compact: 会话正忙，未执行压缩' }
          return { kind: 'error', text: `kt-rewind compact: 维护锁内压缩未执行（未修改会话）：${messageOf(error)}` }
        }
      }
      return commitWork()
    })
  }

  /**
   * /kt-rewind recall <seq|关键词>：人工查看被隐藏/归档的原始证据。
   * @param {any} session - 会话。
   * @param {{seq?: number, query?: string}} args - 查询。
   * @returns {{kind: string, text: string}} 命令结果。
   */
  function handleRecall(session, args) {
    const result = searchEvidence(sessionEvents(session), { ...args, surfaceSeqs: surfaceNodesOf(session) })
    if (!result.ok) return { kind: 'error', text: `kt-rewind recall: ${result.error}` }
    return { kind: 'success', text: `kt-rewind recall: ${renderRecallHits(result)}` }
  }

  async function handleCommand(invocation) {
    const agent = invocation?.agent
    const session = agent?.session
    if (session === undefined || session === null) {
      return { kind: 'error', text: 'kt-rewind: 当前没有活动会话' }
    }
    const raw = typeof invocation.rawInput === 'string' ? invocation.rawInput.trim() : ''
    const tokens = raw === '' ? [] : raw.split(/\s+/u).filter(Boolean)
    try {
      if (tokens.length === 0 || tokens[0] === 'list') return await handleList(session)
      if (tokens[0] === 'undo') return await handleUndo(session)
      if (tokens[0] === 'selfcheck') return await handleSelfcheck(session, agent)
      if (tokens[0] === 'archive') return await handleArchive(session, tokens)
      if (tokens[0] === 'tidy') return await tidyHost.handleCommand(session, agent, tokens.slice(1), invocation.signal ?? new AbortController().signal)
      if (tokens[0] === 'handoff') return await handleHandoff(session, tokens.slice(1).join(' '))
      if (tokens[0] === 'compact') return await handleCompact(session, agent, tokens.slice(1).join(' '))
      if (tokens[0] === 'recall') {
        const rest = tokens.slice(1)
        if (rest.length === 0) return { kind: 'error', text: 'kt-rewind recall: 用法：/kt-rewind recall <seq|关键词>' }
        if (rest.length === 1 && /^\d+$/u.test(rest[0])) return handleRecall(session, { seq: Number(rest[0]) })
        return handleRecall(session, { query: rest.join(' ') })
      }
      if (tokens.length === 1 && /^\d+$/u.test(tokens[0])) {
        const short = Number(tokens[0])
        if (!isShortNumber(short)) return { kind: 'error', text: 'kt-rewind: 短号必须是正整数' }
        return await handleRewind(session, agent, short, invocation.signal ?? new AbortController().signal)
      }
      return { kind: 'error', text: 'kt-rewind: 用法：/kt-rewind [list | <short> | undo | archive clear [--all] | archive list | tidy … | handoff [下一段重点] | compact [重点] | recall <seq|关键词> | selfcheck]' }
    } catch (error) {
      return { kind: 'error', text: `kt-rewind: 命令失败：${messageOf(error)}` }
    }
  }

  ctx.commands.register({
    name: COMMAND_NAME,
    description: '对话上下文工具：原地回退、撤销回退、归档、压缩交接文档、证据检索、整理老对话、交接为新对话与兼容自检。',
    input: { hint: '[list | <short> | undo | archive clear [--all] | archive list | tidy … | handoff [下一段重点] | compact [重点] | recall <seq|关键词> | selfcheck]' },
    handler: handleCommand,
  })

  // --- /kt-handoff 命令：把当前会话交接为同 workspace 的新对话（摘要失败降级节选）。 ---
  ctx.commands.register({
    name: HANDOFF_COMMAND_NAME,
    description: '把当前对话交接为一个新对话：生成交接摘要并新建会话、自动发送首条交接消息（界面自动跳转）。',
    input: { hint: '[下一段重点]' },
    handler: async (invocation) => handleHandoff(invocation?.agent?.session, typeof invocation.rawInput === 'string' ? invocation.rawInput : ''),
  })

  // --- kt_handoff 工具：LLM 自带交接正文直接开新对话（tools 服务可选；缺失时不注册）。 ---
  ctx.inject(['tools'], (scope) => {
    try {
      scope.tools.register(defineTool({
        name: HANDOFF_TOOL_NAME,
        host: 'independent',
        description: 'Create a new conversation in the same workspace and hand off work to it. Write the handoff document yourself (goal, current state, decisions, key file paths, next steps, suggested skills; redact secrets) and pass it as handoff; optionally pass task for what the new conversation should do next. The new conversation receives handoff + task as its first user message, is auto-sent, and the UI switches to it. Use when context is getting long or work should continue in a fresh conversation.',
        parameters: {
          handoff: { type: 'string', description: 'Handoff document body written by you (follow the /handoff format). May be omitted when task is provided.' },
          task: { type: 'string', description: 'Optional next-step task or focus for the new conversation.' },
          title: { type: 'string', description: 'Optional title for the new conversation (default: 交接 · <current title>).' },
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              session_id: { type: 'string', required: true },
              title: { type: 'string' },
              started: { type: 'boolean' },
              warning: { type: 'string' },
            },
          },
          render: (_args, value) => [{
            type: 'text',
            text: `已创建交接对话：「${value.title || '(未命名)'}」 session_id=${value.session_id}；首条交接消息已发送${value.warning ? `；注意：${value.warning}` : ''}`,
          }],
        },
        presentCall: (args) => ({
          card: 'generic',
          kind: 'other',
          title: '交接为新对话',
          rawInput: typeof args?.title === 'string' && args.title !== '' ? args.title : 'kt_handoff',
          content: [{
            type: 'text',
            text: truncateChars(String(args?.task ?? args?.handoff ?? ''), 400),
          }],
        }),
        async execute(args, exec) {
          const result = await handoffHost.toolHandoff(args, exec)
          if (!result.ok) throw new Error(result.error ?? 'kt_handoff failed')
          return {
            session_id: result.session_id,
            title: result.title ?? '',
            started: result.started === true,
            ...(typeof result.warning === 'string' && result.warning !== '' ? { warning: result.warning } : {}),
          }
        },
      }))
    } catch (error) {
      warn(`kt_handoff tool registration failed: ${messageOf(error)}`)
    }
    try {
      scope.tools.register(defineTool({
        name: RECALL_TOOL_NAME,
        host: 'independent',
        description: 'Read-only evidence retrieval for this conversation. Search original user/assistant messages, tool calls and tool results by exact event seq or keyword terms, including messages hidden by /kt-rewind compact or rewind (they stay in the append-only log). After context compaction, use this when a handoff document cites 〔seq:N〕 or when you need to verify an exact file path, command, error, number, identifier or user constraint. Results are redacted and truncated; at least one of seq or query is required.',
        parameters: {
          seq: { type: 'integer', description: 'Exact original event seq, e.g. the N from 〔seq:N〕 in a compaction handoff document.' },
          query: { type: 'string', description: 'Keyword text to search; whitespace-separated terms must all match (case-insensitive).' },
          limit: { type: 'integer', description: 'Max hits for query (1-8, default 3).' },
          offset: { type: 'integer', description: 'Character offset for paging through one seq hit (>=0, default 0).' },
          maxChars: { type: 'integer', description: 'Max characters to return per hit (100-8000, default 1400).' },
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              total: { type: 'number', required: true },
              text: { type: 'string', required: true },
            },
          },
          render: (_args, value) => [{ type: 'text', text: value.text }],
        },
        presentCall: (args) => ({
          card: 'generic',
          kind: 'other',
          title: '取回原始证据',
          rawInput: Number.isInteger(args?.seq) ? `seq ${args.seq}` : String(args?.query ?? ''),
          content: [],
        }),
        async execute(args, exec) {
          const session = exec?.agent?.session
          if (session === undefined || session === null) throw new Error('kt_recall 需要一个活动会话')
          const query = { surfaceSeqs: surfaceNodesOf(session) }
          if (Number.isInteger(args?.seq)) query.seq = args.seq
          if (typeof args?.query === 'string' && args.query.trim() !== '') query.query = args.query
          if (Number.isInteger(args?.limit)) query.limit = args.limit
          if (Number.isInteger(args?.offset) && args.offset >= 0) query.offset = args.offset
          if (Number.isInteger(args?.maxChars)) query.maxChars = Math.min(8000, Math.max(100, args.maxChars))
          const result = searchEvidence(sessionEvents(session), query)
          if (!result.ok) throw new Error(result.error)
          return { total: result.total, text: renderRecallHits(result) }
        },
      }))
    } catch (error) {
      warn(`kt_recall tool registration failed: ${messageOf(error)}`)
    }
  })

  // --- ktRewind Typert Remote 服务（client 消息级动作调用；内层返回 {ok, affected?, text?} | {ok:false, error}）。
  const resolveSession = (sessionId) => {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return undefined
    try {
      return ctx.sessions.get(SessionId(sessionId))
    } catch {
      return undefined
    }
  }
  const withRemoteSession = async (sessionId, fn) => {
    const session = resolveSession(sessionId)
    if (session === undefined) return { ok: false, error: `找不到会话 ${String(sessionId)}` }
    try {
      return await fn(session)
    } catch (error) {
      return { ok: false, error: messageOf(error) }
    }
  }
  const remoteDeps = {
    async listCheckpoints(sessionId) {
      const session = resolveSession(sessionId)
      if (session === undefined) return { ok: false, error: `找不到会话 ${String(sessionId)}`, rows: [] }
      try {
        await drain()
        const rows = await recordsFor(session)
        return {
          ok: true,
          rows: rows.map(row => ({ short: row.short, seq: row.seq, time: row.time, preview: row.preview })),
        }
      } catch (error) {
        return { ok: false, error: messageOf(error), rows: [] }
      }
    },
    async rewindTo(sessionId, seq) {
      return withRemoteSession(sessionId, async (session) => {
        const result = await performTruncation(session, undefined, { targetSeq: seq, kind: 'rewind-to', requireConfirm: false })
        if (!result.ok) return { ok: false, error: result.error }
        return { ok: true, affected: result.affected, text: `已回退到此消息（保留该消息，移除其后 ${result.affected} 条）` }
      })
    },
    async retryTurn(sessionId, seq) {
      return withRemoteSession(sessionId, async (session) => {
        const controller = ctx.get('sessionController')
        if (!controller || typeof controller.prompt !== 'function') {
          return { ok: false, error: 'sessionController 服务不可用，无法重新提问（未做任何改动）' }
        }
        const busyBefore = busyReason(sessionEvents(session))
        if (busyBefore !== null) return { ok: false, error: `会话正忙（${busyBefore}），请等待当前生成/工具调用结束后再重试` }
        if (!Number.isInteger(seq)) return { ok: false, error: `目标 seq 必须是整数（收到 ${String(seq)}）` }
        const targetEvent = sessionEvents(session).find(e => e.seq === seq)
        if (!targetEvent || targetEvent.type !== 'user/message' || targetEvent.data?.source?.kind !== 'user') {
          return { ok: false, error: '只能对当前可见的真实用户消息执行重试本轮回答' }
        }
        const rawBlocks = Array.isArray(targetEvent.data?.content) ? targetEvent.data.content : []
        const promptContent = [
          ...rawBlocks.filter(b => b?.type === 'text' && typeof b.text === 'string' && b.text.trim() !== '').map(b => ({ type: 'text', text: b.text })),
          ...rawBlocks.filter(b => b?.type === 'image' && b.attachment).map(b => ({ type: 'image', attachment: b.attachment })),
        ]
        if (promptContent.length === 0) return { ok: false, error: '这条用户消息没有可重发的文本或图片内容（未做任何改动）' }

        let checkpointShort
        try {
          const rows = await recordsFor(session)
          checkpointShort = rows.find(row => row.seq === seq)?.short ?? [...rows].reverse().find(row => row.seq < seq)?.short
        } catch { checkpointShort = undefined }

        const prep = await schedule(async () => {
          const busyAgain = busyReason(sessionEvents(session))
          if (busyAgain !== null) return { ok: false, error: `会话正忙（${busyAgain}），未执行重试` }
          const fresh = planRetryTurn(sessionEvents(session), surfaceNodesOf(session), seq)
          if (!fresh.ok) return { ok: false, error: `${fresh.error.message}（${fresh.error.code}）` }
          const replaced = await archiveAndReplace(session, fresh, { checkpointShort, replacementText: RETRY_MARKER_TEXT })
          if (!replaced.ok) return replaced
          appendHideRangeRecord(session, fresh, replaced.markerSeq, 'retry')
          return replaced
        })
        if (!prep.ok) return { ok: false, error: prep.error }

        try {
          await controller.prompt({
            requestId: randomUUID(),
            sessionId: String(session.id),
            mode: 'queue',
            content: promptContent,
          }, new AbortController().signal)
        } catch (error) {
          return { ok: false, error: `旧回答已移除并归档，但重新提问失败：${messageOf(error)}。可用 /kt-rewind undo 撤销恢复。` }
        }
        return { ok: true, affected: prep.affected, text: `已重试本轮回答（已移除旧回复与过程，共 ${prep.affected} 个上下文节点）` }
      })
    },
    async deleteMessage(sessionId, seq) {
      return withRemoteSession(sessionId, async (session) => {
        const result = await performTruncation(session, undefined, { targetSeq: seq, kind: 'delete', requireConfirm: false })
        if (!result.ok) return { ok: false, error: result.error }
        return { ok: true, affected: result.affected, text: `已删除该消息（影响 ${result.affected} 条）` }
      })
    },
    async withdrawMessage(sessionId, seq) {
      return withRemoteSession(sessionId, async (session) => {
        const result = await performTruncation(session, undefined, { targetSeq: seq, kind: 'withdraw', requireConfirm: false })
        if (!result.ok) return { ok: false, error: result.error }
        return { ok: true, affected: result.affected, text: typeof result.text === 'string' ? result.text : '' }
      })
    },
    async deleteTurn(sessionId, seq) {
      return withRemoteSession(sessionId, async (session) => {
        const result = await performTruncation(session, undefined, { targetSeq: seq, kind: 'delete-turn', requireConfirm: false })
        if (!result.ok) return { ok: false, error: result.error }
        return { ok: true, affected: result.affected }
      })
    },
    async undo(sessionId) {
      return withRemoteSession(sessionId, async (session) => {
        const result = await performUndo(session)
        if (!result.ok) return { ok: false, error: result.error }
        return { ok: true, affected: result.affected, text: result.text }
      })
    },
    async handoffSession(sessionId, focus) {
      return handoffHost.handoffFromSource({ sessionId, focus, notifySource: false })
    },
    async handoffOptions(sessionId) {
      return handoffHost.handoffOptions(sessionId)
    },
    async handoffSessionWithOptions(sessionId, focus, optionsJson) {
      let options
      try {
        const parsed = JSON.parse(String(optionsJson ?? ''))
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: false, error: '交接选项必须是 JSON 对象' }
        options = parsed
      } catch {
        return { ok: false, error: '交接选项格式错误（需要 JSON 对象）' }
      }
      return handoffHost.handoffFromSource({ sessionId, focus, options, notifySource: false })
    },
    async tidyGet() {
      return tidyHost.snapshot()
    },
    async tidySavePolicy(policyJson) {
      return tidyHost.savePolicy(policyJson)
    },
    async tidyCall(opJson) {
      try {
        const op = JSON.parse(String(opJson ?? ''))
        if (op !== null && typeof op === 'object') {
          if (op.op === 'compactSettingsGet') return await compactionSettingsInfo()
          if (op.op === 'contextGuardGet') return contextGuardGet(op)
          if (op.op === 'contextGuardAction') return await contextGuardAction(op)
          if (op.op === 'toolStatusGet') return { ok: true, json: JSON.stringify(toolStatus.getOverview(typeof op.sessionId === 'string' ? op.sessionId : '')) }
          if (op.op === 'toolStatusSetServer') {
            const out = await toolStatus.setServerEnabled(typeof op.sessionId === 'string' ? op.sessionId : '', typeof op.server === 'string' ? op.server : '', op.enabled === true)
            return out.ok ? { ok: true, json: JSON.stringify(out.data) } : { ok: false, error: out.error || '工具状态操作失败' }
          }
          if (op.op === 'toolStatusSetTool') {
            const out = await toolStatus.setToolEnabled(typeof op.sessionId === 'string' ? op.sessionId : '', typeof op.tool === 'string' ? op.tool : '', op.enabled === true)
            return out.ok ? { ok: true, json: JSON.stringify(out.data) } : { ok: false, error: out.error || '工具开关操作失败' }
          }
          if (op.op === 'compactSettingsSet') return await setCompactionSettings(op)
          if (op.op === 'preserveDocSet') return await setPreserveDocument(op)
          if (op.op === 'handoffDraftStatus') {
            return { ok: true, json: JSON.stringify(handoffHost.handoffDraftStatus(typeof op.sessionId === 'string' ? op.sessionId : '')) }
          }
        }
      } catch {
        // 非 JSON / 其他 op 交给 tidyHost 处理并返回其错误
      }
      return tidyHost.callOp(opJson, 'ui')
    },
  }
  await ctx.plugin(KtRewindRemoteService, remoteDeps)

  // 可选自动整理：启动 5 秒后一次 + 按 checkIntervalMinutes 定时（timer unref，不阻塞退出）。
  try {
    tidyHost.startAutoCheck()
  } catch (error) {
    warn(`auto tidy scheduler failed: ${messageOf(error)}`)
  }

  // 导出内部辅助给同包测试/兼容（不改变公开契约）。
  return undefined
}

export { ktRewindLegacySettingsSchema, ktRewindSettingsNamespace }
