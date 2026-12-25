// lib/settings-schema.mjs — 'kt-rewind' 最小配置 schema（单一真源）。

import z from '@deepseek-ai/schemastery'
import { CONFIRM_CHANNELS, DEFAULTS, LIMITS, SETTINGS_NS } from './constants.mjs'

const NAMESPACE_PATTERN = /^[a-z][a-z0-9-]*$/

/**
 * 配置命名空间（合法小写 kebab-case）。
 * @returns {string} 'kt-rewind'。
 */
export function ktRewindSettingsNamespace() {
  if (!NAMESPACE_PATTERN.test(SETTINGS_NS)) {
    throw new TypeError(`settings namespace "${SETTINGS_NS}" must match ${String(NAMESPACE_PATTERN)}`)
  }
  return SETTINGS_NS
}

/**
 * 标记字段可热改（兼容有/无 .volatile() 的 schemastery 版本）。
 * @param {any} schema - schemastery 节点。
 * @returns {any} 标记后的节点。
 */
function volatileField(schema) {
  return typeof schema.volatile === 'function'
    ? schema.volatile()
    : /** @type {any} */ (schema).extra('volatile', true)
}

/**
 * 配置形状（Schemastery）：最小 settings。
 * @param {(schema: any) => any} mark - 字段标记函数。
 * @returns {any} schemastery object schema。
 */
function buildKtRewindSettingsSchema(mark) {
  return z.object({
    enabled: mark(z.boolean().default(DEFAULTS.ENABLED)),
    confirmVia: mark(z.union(Object.values(CONFIRM_CHANNELS)).default(DEFAULTS.CONFIRM_VIA)),
    maxArchives: mark(z.number()
      .min(LIMITS.MIN_MAX_ARCHIVES)
      .max(LIMITS.MAX_MAX_ARCHIVES)
      .step(1)
      .default(DEFAULTS.MAX_ARCHIVES)),
    maxArchiveBytes: mark(z.number()
      .min(LIMITS.MIN_MAX_ARCHIVE_BYTES)
      .max(LIMITS.MAX_MAX_ARCHIVE_BYTES)
      .step(1)
      .default(DEFAULTS.MAX_ARCHIVE_BYTES)),
    dataDir: mark(z.string().default(DEFAULTS.DATA_DIR)),
    handoffEnabled: mark(z.boolean().default(DEFAULTS.HANDOFF_ENABLED)),
    handoffMaxBytes: mark(z.number()
      .min(LIMITS.MIN_HANDOFF_MAX_BYTES)
      .max(LIMITS.MAX_HANDOFF_MAX_BYTES)
      .step(1)
      .default(DEFAULTS.HANDOFF_MAX_BYTES)),
    handoffAutoOpen: mark(z.boolean().default(DEFAULTS.HANDOFF_AUTO_OPEN)),
    handoffDialogPrebuild: mark(z.boolean().default(DEFAULTS.HANDOFF_DIALOG_PREBUILD)),
    tidyArchiveAfterDays: mark(z.number()
      .min(LIMITS.MIN_TIDY_DAYS)
      .max(LIMITS.MAX_TIDY_DAYS)
      .step(1)
      .default(DEFAULTS.TIDY_ARCHIVE_AFTER_DAYS)),
    tidyDeleteAfterDays: mark(z.number()
      .min(LIMITS.MIN_TIDY_DAYS)
      .max(LIMITS.MAX_TIDY_DAYS)
      .step(1)
      .default(DEFAULTS.TIDY_DELETE_AFTER_DAYS)),
    tidyTrashRetentionDays: mark(z.number()
      .min(LIMITS.MIN_TIDY_DAYS)
      .max(LIMITS.MAX_TIDY_DAYS)
      .step(1)
      .default(DEFAULTS.TIDY_TRASH_RETENTION_DAYS)),
    tidyAutoArchive: mark(z.boolean().default(DEFAULTS.TIDY_AUTO_ARCHIVE)),
    tidyAutoDelete: mark(z.boolean().default(DEFAULTS.TIDY_AUTO_DELETE)),
    tidyCheckIntervalMinutes: mark(z.number()
      .min(LIMITS.MIN_TIDY_INTERVAL_MINUTES)
      .max(LIMITS.MAX_TIDY_INTERVAL_MINUTES)
      .step(1)
      .default(DEFAULTS.TIDY_CHECK_INTERVAL_MINUTES)),
    goCliPath: mark(z.string().default(DEFAULTS.GO_CLI_PATH)),
    compactReplaceNative: mark(z.boolean().default(DEFAULTS.COMPACT_REPLACE_NATIVE)),
    compactThresholdPercent: mark(z.number().min(0).max(99).step(1).default(DEFAULTS.COMPACT_THRESHOLD_PERCENT)),
    autoPruneToolResults: mark(z.boolean().default(DEFAULTS.AUTO_PRUNE_TOOL_RESULTS)),
    toolPruneKeepRecent: mark(z.number().min(1).max(500).step(1).default(DEFAULTS.TOOL_PRUNE_KEEP_RECENT)),
    compactKeepTokens: mark(z.number().min(2000).max(200000).step(1).default(DEFAULTS.COMPACT_KEEP_TOKENS)),
    compactRuleBudgetTokens: mark(z.number().min(2000).max(64000).step(1).default(DEFAULTS.COMPACT_RULE_BUDGET_TOKENS)),
    compactSummaryBatchTokens: mark(z.number().min(10000).max(200000).step(1).default(DEFAULTS.COMPACT_SUMMARY_BATCH_TOKENS)),
    precompactBackground: mark(z.boolean().default(DEFAULTS.PRECOMPACT_BACKGROUND)),
    handoffPrebuild: mark(z.boolean().default(DEFAULTS.HANDOFF_PREBUILD)),
    toolPruneKeepTokens: mark(z.number().min(1000).max(50000).step(1).default(DEFAULTS.TOOL_PRUNE_KEEP_TOKENS)),
    toolPruneMinPruneTokens: mark(z.number().min(1000).max(50000).step(1).default(DEFAULTS.TOOL_PRUNE_MIN_PRUNE_TOKENS)),
    squadModeEnabled: mark(z.boolean().default(DEFAULTS.SQUAD_MODE_ENABLED)),
    directorRecoveryEnabled: mark(z.boolean().default(DEFAULTS.DIRECTOR_RECOVERY_ENABLED)),
  })
}

/** 插件 Config = 设置页表单 schema。 */
export const ktRewindSettingsSchema = buildKtRewindSettingsSchema(volatileField)

/** 未标 volatile 的同形副本（旧宿主 settings 注册面兼容）。 */
export const ktRewindLegacySettingsSchema = buildKtRewindSettingsSchema(schema => schema)

/**
 * 跨字段语义校验（类型/边界之外的整数约束与枚举词汇）。
 * @param {Record<string, unknown>} value - 完整配置值。
 */
export function validateKtRewindSettings(value) {
  if (typeof value.enabled !== 'boolean') throw new Error('kt-rewind settings: enabled must be a boolean')
  if (!Object.values(CONFIRM_CHANNELS).includes(/** @type {any} */ (value.confirmVia))) {
    throw new Error(`kt-rewind settings: confirmVia ${JSON.stringify(value.confirmVia)} must be one of auto|userQuestions|approval`)
  }
  if (!Number.isInteger(value.maxArchives) || value.maxArchives < LIMITS.MIN_MAX_ARCHIVES || value.maxArchives > LIMITS.MAX_MAX_ARCHIVES) {
    throw new Error(`kt-rewind settings: maxArchives must be an integer in [${LIMITS.MIN_MAX_ARCHIVES}, ${LIMITS.MAX_MAX_ARCHIVES}]`)
  }
  if (!Number.isInteger(value.maxArchiveBytes) || value.maxArchiveBytes < LIMITS.MIN_MAX_ARCHIVE_BYTES || value.maxArchiveBytes > LIMITS.MAX_MAX_ARCHIVE_BYTES) {
    throw new Error(`kt-rewind settings: maxArchiveBytes must be an integer in [${LIMITS.MIN_MAX_ARCHIVE_BYTES}, ${LIMITS.MAX_MAX_ARCHIVE_BYTES}]`)
  }
  if (typeof value.dataDir !== 'string') throw new Error('kt-rewind settings: dataDir must be a string')
  if (typeof value.handoffEnabled !== 'boolean') throw new Error('kt-rewind settings: handoffEnabled must be a boolean')
  if (!Number.isInteger(value.handoffMaxBytes) || value.handoffMaxBytes < LIMITS.MIN_HANDOFF_MAX_BYTES || value.handoffMaxBytes > LIMITS.MAX_HANDOFF_MAX_BYTES) {
    throw new Error(`kt-rewind settings: handoffMaxBytes must be an integer in [${LIMITS.MIN_HANDOFF_MAX_BYTES}, ${LIMITS.MAX_HANDOFF_MAX_BYTES}]`)
  }
  if (typeof value.handoffAutoOpen !== 'boolean') throw new Error('kt-rewind settings: handoffAutoOpen must be a boolean')
  if (typeof value.handoffDialogPrebuild !== 'boolean') throw new Error('kt-rewind settings: handoffDialogPrebuild must be a boolean')
  for (const key of ['tidyArchiveAfterDays', 'tidyDeleteAfterDays', 'tidyTrashRetentionDays']) {
    if (!Number.isInteger(value[key]) || value[key] < LIMITS.MIN_TIDY_DAYS || value[key] > LIMITS.MAX_TIDY_DAYS) {
      throw new Error(`kt-rewind settings: ${key} must be an integer in [${LIMITS.MIN_TIDY_DAYS}, ${LIMITS.MAX_TIDY_DAYS}]`)
    }
  }
  for (const key of ['tidyAutoArchive', 'tidyAutoDelete']) {
    if (typeof value[key] !== 'boolean') throw new Error(`kt-rewind settings: ${key} must be a boolean`)
  }
  if (!Number.isInteger(value.tidyCheckIntervalMinutes) || value.tidyCheckIntervalMinutes < LIMITS.MIN_TIDY_INTERVAL_MINUTES || value.tidyCheckIntervalMinutes > LIMITS.MAX_TIDY_INTERVAL_MINUTES) {
    throw new Error(`kt-rewind settings: tidyCheckIntervalMinutes must be an integer in [${LIMITS.MIN_TIDY_INTERVAL_MINUTES}, ${LIMITS.MAX_TIDY_INTERVAL_MINUTES}]`)
  }
  if (typeof value.goCliPath !== 'string') throw new Error('kt-rewind settings: goCliPath must be a string')
  if (typeof value.compactReplaceNative !== 'boolean') throw new Error('kt-rewind settings: compactReplaceNative must be a boolean')
  if (!Number.isInteger(value.compactThresholdPercent) || value.compactThresholdPercent < 0 || value.compactThresholdPercent > 99) throw new Error('kt-rewind settings: compactThresholdPercent must be an integer in [0, 99]')
  if (typeof value.autoPruneToolResults !== 'boolean') throw new Error('kt-rewind settings: autoPruneToolResults must be a boolean')
  if (!Number.isInteger(value.toolPruneKeepRecent) || value.toolPruneKeepRecent < 1 || value.toolPruneKeepRecent > 500) throw new Error('kt-rewind settings: toolPruneKeepRecent must be an integer in [1, 500]')
  if (typeof value.precompactBackground !== 'boolean') throw new Error('kt-rewind settings: precompactBackground must be a boolean')
  if (typeof value.handoffPrebuild !== 'boolean') throw new Error('kt-rewind settings: handoffPrebuild must be a boolean')
  if (typeof value.squadModeEnabled !== 'boolean') throw new Error('kt-rewind settings: squadModeEnabled must be a boolean')
  if (typeof value.directorRecoveryEnabled !== 'boolean') throw new Error('kt-rewind settings: directorRecoveryEnabled must be a boolean')
  for (const [key, min, max] of [
    ['compactKeepTokens', 2000, 200000],
    ['compactRuleBudgetTokens', 2000, 64000],
    ['compactSummaryBatchTokens', 10000, 200000],
    ['toolPruneKeepTokens', 1000, 50000],
    ['toolPruneMinPruneTokens', 1000, 50000],
  ]) {
    if (!Number.isInteger(value[key]) || value[key] < min || value[key] > max) throw new Error(`kt-rewind settings: ${key} must be an integer in [${min}, ${max}]`)
  }
}
