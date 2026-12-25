# Host ↔ Client 契约（M1 PoC）

插件包：`dsh-kt-rewind` · 命令：`/kt-rewind` · 存储域：`kt-rewind`

## 回退标记事件（host 写，client 读）

- 类型：`user/message`
- 载荷：`{ role: 'user', content: [{ type: 'text', text: <回退提示文案> }], source: { kind: 'plugin:kt-rewind' } }`
- surfaceOp：`{ op: 'replace', startSeq, endSeq }`（端点为包含边界的 surface 节点 seq；永不覆盖节点 0）
- 识别：`event.type === 'user/message' && event.data?.source?.kind === 'plugin:kt-rewind' && event.surfaceOp?.op === 'replace'`

## Session projection

- key：`kt-rewind`
- wire/state 形状（client 用 `useProjection('kt-rewind')` 读）：

```json
{
  "version": 1,
  "hidden": [{ "startSeq": 12, "endSeq": 48, "markerSeq": 49, "seqs": [50, 51, 53] }]
}
```

- `hidden` 每条区间的 `startSeq/endSeq/markerSeq` 表示一条标记区间：`startSeq/endSeq` 取标记事件的 `surfaceOp`，`markerSeq` 为标记事件自身 seq；可选字段 `seqs` 是该区间内需要一并隐藏的非 surface 生命周期事件 seq（升序去重，如失败轮锚在 `turn/end` 的「本轮运行失败」报错卡、过程卡与工具卡）。
- `hidden` 由两类日志事件折叠得到：回退/压缩标记事件（`source.kind` 为 `plugin:kt-rewind` / `plugin:kt-rewind-compact` 的 replace 事件）产生标记区间，自身不带 `seqs`；仅日志的 `hide-range` 记录（`ignorable: true`，类型 `plugin:kt-rewind/hide-range`，载荷 `{ startSeq, endSeq, markerSeq, seqs }`）在回退 / 回退到此 / 重试 / 撤回 / 删除单条 / 删除整轮成功后追加，补上 `seqs`。
- 同一 `markerSeq` 的标记区间与 `hide-range` 记录合并为一条：`startSeq` 取最小、`endSeq` 取最大、`seqs` 取并集，两者不互相顶掉；旧日志只有标记事件时，区间保持 `{ startSeq, endSeq, markerSeq }` 形状、不出现 `seqs`。
- 客户端把 `hidden` 与 `useChat` 快照节点（`anchorSeq`/`location`/`messageId`）对应，隐藏落在区间内或落在 `seqs` 内的旧消息行；`markerSeq` 的节点显示为「已回退到此处」分隔线。

## Typert Remote 服务（client 按钮调 host）

- service：`ktRewind`（`TypertRemoteService`，typert.host.mjs 清单，client `ctx.remote.$mount`）
- 方法（PoC 最小面）：
  - `listCheckpoints(sessionId)` → `{ rows: [{ short, seq, time, preview }] }`
  - `rewindTo(sessionId, seq)` → `{ ok: true, affected: number } | { ok: false, error: string }`（消息行「回退到此」：保留目标 user/assistant 消息，只 replace 它之后的 surface 节点；目标之后为空返回 EMPTY_RANGE）
  - `deleteMessage(sessionId, seq)` → 同上（只删目标消息；assistant 连同其工具结果组）
  - `deleteTurn(sessionId, seq)` → 同上（目标必须是真实用户消息；删除该轮全部节点，后续轮保留）
  - `withdrawMessage(sessionId, seq)` → 同上并返回 `text` 供输入框回填（目标必须是最后一条真实用户消息；非最后一条返回 ok:false 并提示「删除整轮」）
  - `undo(sessionId)` → 同上
- 客户端点击按钮时先弹自己的确认弹窗，再调 remote；host 端仍做空闲检查与参数校验。

## 消息行槽位

- `conversation.chat.user-actions`（list，owner `{messageId}`）：最后一条用户消息 = 撤回重发 / 删除整轮 / 删除单条 / 回退到此；其余用户消息 = 删除整轮 / 删除单条 / 回退到此
- `conversation.chat.assistant-actions`（list，owner `{messageId}`）：删除单条 / 回退到此
- 分隔线：自定义 ConversationNodeDefinition + keyed 渲染器，锚定回退标记事件。
- 隐藏旧行：DOM/CSS（`[data-chat-node-key="…"]{display:none}`），失效时降级为灰显标记。

## 对话交接（M5）

### 仅日志的插件记录 + projection.handoff

- 工具/命令路径成功后，host 用 `appendPluginRecord(session, 'plugin:kt-rewind/handoff', { to, title, open })` 向**来源会话**追加一条 `ignorable: true` 的记录（不进模型可见 surface，客户端 chat 不渲染为消息）。
- projection `kt-rewind` 折叠为可选字段：

```json
{
  "version": 1,
  "hidden": [],
  "handoff": { "to": "session-…", "title": "交接 · …", "seq": 12, "time": 1766300000000, "open": true }
}
```

- 客户端 overlay：`handoff.open === true`、`Date.now() - handoff.time < 120000`、且 `seq` 未被本标签页处理过（sessionStorage `kt-rewind:handoff-opened:<sourceSessionId>`）时调用 `ctx.uiWorkspace.openSession(handoff.to)` 并记忆 seq。

### Remote 方法

- `handoffSession(sessionId, focus)` → `{ ok: true, sessionId: newSessionId, title, warning? } | { ok: false, error }`（默认沿用来源会话当前预设/模型/effort/团队状态）
- `handoffOptions(sessionId)` → `{ ok: true, json }`，json: `{ presets, models:{groups,default}, current:{agentPreset,provider,model,reasoningEffort,teamEnabled}, teamAvailable }`
- `handoffSessionWithOptions(sessionId, focus, optionsJson)` → 同 handoffResult；optionsJson: `{ agentPreset?, provider?, model?, reasoningEffort?, teamEnabled? }`，显式预设/模型不可用时报错不静默降级；创建后先 `selectModel`、按选择 `agentTeams.setEnabled`（true/false）、rename、再 prompt。
  - 右击路径：读来源会话（冷/热均可）→ 脱敏、截断（`handoffMaxBytes`）→ 默认模型摘要（失败降级对话节选 + warning）→ 同 workspace 新建普通会话 → 自动发送首条消息 → 返回新 id/标题。客户端拿到结果后自行 `uiWorkspace.openSession(newId)`。
  - 首条消息格式：`## 交接\n\n来源会话 ID：<sourceSessionId>\n\n<交接正文>\n\n## 下一步任务\n\n<task>`（无 task 则省略最后一节；仅 task 时仍带 `## 交接` + 来源会话 ID 一节）。来源会话 ID 来自工具/命令/右击的来源会话，始终写在最前，字节截断只裁尾部。

### LLM 工具

- 名称：`kt_handoff`；host `independent`
- 参数：`handoff?: string`（交接正文）、`task?: string`（下一步任务）、`title?: string`；`handoff` 与 `task` 至少一个非空。
- 返回：`{ session_id: string, title: string, started: boolean }`。
- 来源 = 调用者当前会话；新会话建在同一 workspace（沿用 agentPreset）；`handoffEnabled=false` 时拒绝。

### 命令

- `/kt-handoff [下一段重点]`：与右击同逻辑，在当前会话所在 workspace/当前会话为来源；同一处理器的别名 `/kt-rewind handoff [下一段重点]`。

## 对话整理（M6）

### 命令

- `/kt-rewind tidy` → 打印策略 + 待归档/待删除计划（数量与总大小）+ 回收站概况
- `/kt-rewind tidy archive` → 确认门（展示数量、字节）→ 批量官方归档计划内候选
- `/kt-rewind tidy delete` → 确认门 → 把计划内删除候选移入回收站
- `/kt-rewind tidy trash` → 列出回收站
- `/kt-rewind tidy restore <trashId>` → 恢复
- `/kt-rewind tidy purge [--all]` → 清理过期（或全部）回收站条目
- `/kt-rewind tidy protect <sessionId>` / `unprotect <sessionId>`
- `/kt-rewind tidy policy` → 打印策略

### Remote 方法（均为 `{ ok, json?, error? }`，json 为 JSON 字符串）

- `tidyGet()`：返回 `{ state, workspaces, plan, trash, audit, titles, titleRequests, stats, scanSource, goCliPath, now }`。`plan = { archive: Candidate[], delete: Candidate[], archiveBytes, deleteBytes, skipped }`；`Candidate = { sessionId, title, workspaceId, bytes, lastActivity, idleDays }`；`trash = [{ id, sessionId, title, bytes, trashedAt, expired, originalPath, workspaceId }]`。`titles`（`{ [sessionId]: title }`）只读标题缓存（会话标题缓存与回收站标题缓存），`titleRequests` 为未命中缓存的 `[{ id, revision? }]`（上限 180，按回收站/保护/审计/计划候选优先级）；快照不阻塞读盘，客户端拿到后调用独立 `titles` op 异步补全。`stats = { total, active, archived, pinned, live }` 为会话库存计数。
- `tidySavePolicy(policyJson)`：`{"global"?: Partial<Policy>, "workspaces"?: {id: Partial<Policy>}}`；返回更新后的 `{ state }`。
- `tidyCall(opJson)`：`{op, …}`：
  - `protect` `{sessionId, protect: boolean}`
  - `archive` `{sessionId}`
  - `unarchive` `{sessionId}`
  - `trash` `{sessionId}`（软删；host 再做护栏校验）
  - `batchArchive` `{sessionIds: string[]}`
  - `batchTrash` `{sessionIds: string[]}`
  - `restore` `{trashId}`
  - `purge` `{trashId}`
  - `purgeExpired()`
  - `sessionInfo` `{sessionId}` → `{sessionId, protected, archived, pinned, live}`
  - `titles` `{requests: [{id, revision?}]}`（或 `{ids: string[]}`，最多 2000 项；不占写操作串行队列）→ `{ ok: true, json: JSON.stringify({ titles: { [sessionId]: title } }) }`
  - `contextGuardGet` `{sessionId?}` → `{ ok: true, json: JSON.stringify(snapshot) }`；`snapshot = { enabled, askOnSession, minTools, idleUnloadMinutes, defaultMode, restartRequired, servers }`，每个 server 含 `serverName, displayName, prefix, toolCount, knownToolCount, estimatedTokens, source, configFile, mode, triggers, acknowledged, activeForSession, sessionOverride, maskedAgentCount, mountedStatus, mountError, mountedSessionsCount, managedInPatch, hasStoredConfig, canManage, restartRequired`
  - `contextGuardAction` `{action, …}` → 返回最新 snapshot（json 同上）：
    - `setSettings` `{enabled?, askOnSession?, minTools?, idleUnloadMinutes?, defaultMode?}`
    - `setMode` `{server, mode: 'auto'|'keep'|'ask'}`
    - `acknowledge` `{server}`
    - `setTriggers` `{server, triggers: string[]}`
    - `enableForSession` `{server, sessionId, enabled: boolean}`
- `Policy = { archiveAfterDays, deleteAfterDays, trashRetentionDays, autoArchive, autoDelete, checkIntervalMinutes }`。

### 客户端入口

- 右键菜单槽位 `sidebar.workspaces.session.menu.item`：交接… / 保护·取消保护 / 立即归档 / 移入回收站（危险操作弹确认）。
- 设置页标签 `settings.section` id `kt-rewind-tidy`，label「对话整理」。面板内分 4 个子页签（`role="tablist"`，支持方向键切换与滑动指示器）：`智能压缩`（`data-kt-r-tab="compact"`）、`会话整理`（`tidy`）、`回收站`（`trash`，带回收站计数徽标）、`上下文守护`（`context`，带待确认计数徽标）。
- `dsh.client.inject` 增补 `@deepseek-ai/dsh-client-ui-workspace` 与 `@deepseek-ai/dsh-client-ui-settings`。

## 压缩接管设置（0.2.0）

- 配置字段：`compactReplaceNative`（boolean，默认 false；volatile）。设置页「对话整理」通过既有 `tidyCall` 转发 op `compactSettingsGet` / `compactSettingsSet`（`{op:'compactSettingsSet', replaceNative:boolean}`）读写；写入走 DSH `settings.update('kt-rewind', {compactReplaceNative})`。
- 设置页以两张单选卡（`role="radio"`，`data-kt-r-engine="native" | "kt"`）切换 `replaceNative`；另展示 `compactSettingsGet` 返回的 `activeEngines`（已挂载压缩钩子的引擎实例数）。
- 用户保留要求文档：`<dataDir>/compaction-preserve.md`，每轮压缩读取追加在 `docs/compaction-guide.md` 之后。
  - `compactSettingsGet` 返回 `{ replaceNative, thresholdPercent, preservePath, preserveExists, preserveContent, preserveTruncated, activeEngines, handoffEnabled, handoffAutoOpen }`；`preserveContent` 上限 64K 字符（超出时 `preserveTruncated: true` 并截断返回）。
  - `preserveDocSet` `{ content: string }`：把自定义保留要求写入 `<dataDir>/compaction-preserve.md`（原子写入，上限 128 KB，超出返回结构化错误）；`content` 去空白后为空时删除该文件（即停用附加规则）；成功返回与 `compactSettingsGet` 相同的完整设置载荷。
  - `compactSettingsSet` 同时支持可选布尔字段 `handoffEnabled`、`handoffAutoOpen`（经 `settings.update('kt-rewind', …)` 持久化并立即回显），返回完整设置载荷；失败返回 `{ ok: false, error }`，客户端保留原开关状态并提示。
- 原生压缩接管：包装各 `BasicCompactionEngine.summarize(input, agent, signal)`；开关打开时走指南摘要（prefix 保持 `input.messages` + `tools` + `toolHistory`，末尾追加指南 user 消息），失败/不可用回退原生 `summarize`；关闭或卸载时还原。

- 触发阈值：配置字段 `compactThresholdPercent`（0–99 整数，0=原生；1–99 时引擎 `config` getter 返回 `thresholdRatio=p/100, headroomTokens=12288, maxTokens=min(orig,8192), retainRatio=min(orig,p/200)`、去 `retainTokens`，`modelPolicies` 同步）。同一 `tidyCall` op `compactSettingsSet` 可带 `thresholdPercent`（也可与 `replaceNative` 同次）；`compactSettingsGet` 返回 `thresholdPercent`。
