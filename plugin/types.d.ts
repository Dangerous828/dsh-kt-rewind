// types.d.ts — dsh-kt-rewind 对外契约类型（M1 宿主核心）。

export interface KtRewindCheckpointRecord {
  id: string
  short: number
  sessionId: string
  seq: number
  time: number
  kind: 'auto' | 'manual'
  preview: string
}

export interface KtRewindHiddenRange {
  startSeq: number
  endSeq: number
  markerSeq: number
  seqs?: number[]
}

export interface KtRewindHandoffHint {
  to: string
  title: string
  seq: number
  time: number
  open: boolean
}

export interface KtRewindProjectionView {
  version: 1
  hidden: KtRewindHiddenRange[]
  handoff?: KtRewindHandoffHint
}

export interface KtRewindArchiveEntry {
  id: string
  sessionId: string
  checkpointShort: number
  startSeq: number
  endSeq: number
  affected: number
  markerSeq: number
  createdAt: number
  file: string
  bytes: number
  undone: boolean
  undoneAt?: number
  restoredSeqs?: number[]
}

export interface KtRewindConfig {
  enabled?: boolean
  confirmVia?: 'auto' | 'userQuestions' | 'approval'
  maxArchives?: number
  maxArchiveBytes?: number
  dataDir?: string
  handoffEnabled?: boolean
  handoffMaxBytes?: number
  handoffAutoOpen?: boolean
  /** 打开交接对话框时后台预写草稿（默认 false）。 */
  handoffDialogPrebuild?: boolean
  tidyArchiveAfterDays?: number
  tidyDeleteAfterDays?: number
  tidyTrashRetentionDays?: number
  tidyAutoArchive?: boolean
  tidyAutoDelete?: boolean
  tidyCheckIntervalMinutes?: number
  goCliPath?: string
  /** 由插件接管宿主原生压缩（默认 false）。 */
  compactReplaceNative?: boolean
  /** 上下文占用达到该百分比即自动压缩，整数 0–99（默认 0 = 沿用内置 80% 阈值）。 */
  compactThresholdPercent?: number
  /** 自动裁剪旧工具结果（默认 true）。 */
  autoPruneToolResults?: boolean
  /** 工具结果裁剪保留的最近条数，整数 1–500（默认 100）。 */
  toolPruneKeepRecent?: number
  /** 压缩后保留的尾部原文 token 数，整数 2000–200000（默认 20000）。 */
  compactKeepTokens?: number
  /** 压缩规则块预算 token 数，整数 2000–64000（默认 16000）。 */
  compactRuleBudgetTokens?: number
  /** 压缩摘要单批 token 上限，整数 10000–200000（默认 80000）。 */
  compactSummaryBatchTokens?: number
  /** 压缩在后台执行（默认 true）。 */
  precompactBackground?: boolean
  /** 交接正文预写（默认 false）。 */
  handoffPrebuild?: boolean
  /** 工具结果裁剪保留的最近 token 数，整数 1000–50000（默认 15000）。 */
  toolPruneKeepTokens?: number
  /** 工具结果裁剪的最小可裁剪 token 数，整数 1000–50000（默认 8000）。 */
  toolPruneMinPruneTokens?: number
  squadModeEnabled?: boolean
  directorRecoveryEnabled?: boolean
}

export interface KtRewindHandoffResult {
  ok: boolean
  sessionId?: string
  title?: string
  deferredPrompt?: boolean
  draftText?: string
  warning?: string
  error?: string
}

export interface KtRewindJsonResult {
  ok: boolean
  json?: string
  error?: string
}

export interface KtHandoffToolResult {
  ok: boolean
  error?: string
  session_id?: string
  title?: string
  started?: boolean
  warning?: string
}
