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
  tidyArchiveAfterDays?: number
  tidyDeleteAfterDays?: number
  tidyTrashRetentionDays?: number
  tidyAutoArchive?: boolean
  tidyAutoDelete?: boolean
  tidyCheckIntervalMinutes?: number
  goCliPath?: string
}

export interface KtRewindHandoffResult {
  ok: boolean
  sessionId?: string
  title?: string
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
