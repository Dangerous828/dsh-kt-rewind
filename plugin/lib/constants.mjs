// lib/constants.mjs — dsh-kt-rewind 词汇表与协议常量（零依赖）。

/** 插件标识（Cordis 插件名 / 日志命名空间）。 */
export const PLUGIN_NAME = 'kt-rewind'
/** npm 包名。 */
export const PACKAGE_NAME = 'dsh-kt-rewind'
/** 显示名。 */
export const DISPLAY_NAME = 'KT Rewind'
/** 斜杠命令名（不带前导 /）。 */
export const COMMAND_NAME = 'kt-rewind'
/** 交接命令名（不带前导 /）。 */
export const HANDOFF_COMMAND_NAME = 'kt-handoff'
/** storageDomain 领域名（逻辑名 kt-rewind；DSH UNIT_NAME_RE 只允许 [a-z][a-z0-9_]*，故实际单元名为 kt_rewind）。 */
export const DOMAIN_NAME = 'kt_rewind'
/** 契约里的逻辑存储域名（仅展示/文档口径）。 */
export const DOMAIN_LABEL = 'kt-rewind'
/** session projection key。 */
export const PROJECTION_KEY = 'kt-rewind'
/** settings 命名空间 / Loader 条目 id。 */
export const SETTINGS_NS = 'kt-rewind'

/** 回退标记事件的 source.kind（生产者自有格式，DSH format v4 接受）。 */
export const MARKER_SOURCE_KIND = 'plugin:kt-rewind'
/** 压缩交接文档替换事件的 source.kind（与回退标记区分：客户端按普通用户消息渲染文档）。 */
export const COMPACT_SOURCE_KIND = 'plugin:kt-rewind-compact'
/** 压缩交接工具名。 */
export const RECALL_TOOL_NAME = 'kt_recall'
/** 交接自动打开用的仅日志插件记录类型（ignorable，不进模型可见 surface）。 */
export const HANDOFF_RECORD_TYPE = 'plugin:kt-rewind/handoff'
export const HIDE_RANGE_RECORD_TYPE = 'plugin:kt-rewind/hide-range'
/** 交接工具名。 */
export const HANDOFF_TOOL_NAME = 'kt_handoff'

/** 回退标记的模型可见提示文案（简短；不引用被移除内容）。 */
export const REWIND_MARKER_TEXT =
  '此前的对话已在此处回退；被移除的消息不再属于当前上下文，请不要复述或引用它们。'

/** 重试本轮回答的 replace 标记文本（前缀同时供前端分隔条识别显示文案）。 */
export const RETRY_MARKER_TEXT =
  '本轮已重试：此处之前的一次模型回复与工具过程已被移除，请根据紧随其后的用户问题重新作答，不要复述旧回复。'

/** 确认通道取值。 */
export const CONFIRM_CHANNELS = Object.freeze({
  AUTO: 'auto',
  USER_QUESTIONS: 'userQuestions',
  APPROVAL: 'approval',
})

/** 确认问题稳定 id 与选项标签。 */
export const CONFIRM_QUESTION_ID = 'kt-rewind-confirm'
export const CONFIRM_APPROVE_LABEL = '回退'
export const CONFIRM_CANCEL_LABEL = '取消'

/** 检查点来源分类。 */
export const CHECKPOINT_KINDS = Object.freeze({
  AUTO: 'auto',
  MANUAL: 'manual',
})

/** 默认值（Config schema 的默认与 DEFAULT_* 常量同源）。 */
export const DEFAULTS = Object.freeze({
  ENABLED: true,
  CONFIRM_VIA: CONFIRM_CHANNELS.AUTO,
  MAX_ARCHIVES: 20,
  MAX_ARCHIVE_BYTES: 200 * 1024 * 1024,
  DATA_DIR: '',
  HANDOFF_ENABLED: true,
  HANDOFF_MAX_BYTES: 16 * 1024,
  HANDOFF_AUTO_OPEN: true,
  TIDY_ARCHIVE_AFTER_DAYS: 30,
  TIDY_DELETE_AFTER_DAYS: 30,
  TIDY_TRASH_RETENTION_DAYS: 7,
  TIDY_AUTO_ARCHIVE: true,
  TIDY_AUTO_DELETE: false,
  TIDY_CHECK_INTERVAL_MINUTES: 60,
  GO_CLI_PATH: '',
  COMPACT_REPLACE_NATIVE: false,
  COMPACT_THRESHOLD_PERCENT: 0,
  AUTO_PRUNE_TOOL_RESULTS: true,
  TOOL_PRUNE_KEEP_RECENT: 100,
  COMPACT_KEEP_TOKENS: 20000,
  COMPACT_RULE_BUDGET_TOKENS: 16000,
  COMPACT_SUMMARY_BATCH_TOKENS: 80000,
  PRECOMPACT_BACKGROUND: true,
  HANDOFF_PREBUILD: false,
  HANDOFF_DIALOG_PREBUILD: false,
  TOOL_PRUNE_KEEP_TOKENS: 15000,
  TOOL_PRUNE_MIN_PRUNE_TOKENS: 8000,
  SQUAD_MODE_ENABLED: true,
  DIRECTOR_RECOVERY_ENABLED: true,
})

/** 合法性与边界。 */
export const LIMITS = Object.freeze({
  MIN_MAX_ARCHIVES: 1,
  MAX_MAX_ARCHIVES: 1000,
  MIN_MAX_ARCHIVE_BYTES: 1024,
  MAX_MAX_ARCHIVE_BYTES: 2 * 1024 * 1024 * 1024,
  PREVIEW_LENGTH: 80,
  DEFAULT_CONFIRM_TIMEOUT_MS: 60_000,
  MIN_HANDOFF_MAX_BYTES: 1024,
  MAX_HANDOFF_MAX_BYTES: 256 * 1024,
  MIN_TIDY_DAYS: 1,
  MAX_TIDY_DAYS: 3650,
  MIN_TIDY_INTERVAL_MINUTES: 1,
  MAX_TIDY_INTERVAL_MINUTES: 1440,
})
