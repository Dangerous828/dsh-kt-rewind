# 架构 · KT Rewind（dsh-kt-rewind）

纯插件：宿主半跑在 DSH 宿主 Node 进程（Cordis），客户端半跑在 Web 壳；不改 app.asar。

## 宿主半（index.mjs + lib/）

- `lib/constants.mjs` / `lib/settings-schema.mjs` / `lib/errors.mjs` / `lib/compat.mjs`：常量、Config schema、结构化错误、宿主版本声明与运行时版本门。
- `lib/domain.mjs`：存储域 `kt_rewind` 的 `checkpoints` 表与短号水位。
- `lib/checkpoints.mjs` / `lib/truncation-plan.mjs` / `lib/replay.mjs`：检查点文本与短号规划；surface replace 区间规划（回退、删除单条 `planDelete`、删除整轮 `planDeleteTurn`、最后一条用户消息判定 `isLastRealUserMessage`）；undo 的结构化重放计划。
- `lib/gate.mjs`：空闲检查（未闭合 turn/step 拒绝）与确认门（userQuestions / approval）。
- `lib/archive.mjs`：回退/压缩归档 zstd blob + 索引 + 保留上限。
- `lib/projection.mjs`：session projection `kt-rewind` → `{version:1, hidden:[…], handoff?:{to,title,seq,time,open}}`。
- `lib/wire.mjs` / `lib/remote.mjs`：Typert Remote 服务 `ktRewind`（12 个方法，strict codec）与客户端描述符一一对应。
- `lib/compaction.mjs`：压缩规划与摘要提示词纯函数（按 `compactKeepTokens` token 预算与安全边界选择 `planCompact` 切点、单轮超大 `turnSplit` 划分、按完整轮次组/工具对原子单位分批 `groupEventsIntoSummaryBatches`、原文序列化 `serializeEventsForSummary`、6 节模板提示词 `buildCompactionPrompt`、`<compacted-summary>` 包装与证据检索 `searchEvidence`）。
- `lib/compaction-host.mjs`：共享进度摘要内核 `runProgressSummary`（手动 `/kt-rewind compact` 与引擎接管共用；不传 `tools`/`toolHistory`，按 token 预算分批增量合并、turn-split 前缀摘要与空增量短路；拒绝 `max-tokens` 截断与半截摘要）；读取包内压缩指南。
- `lib/preserve-blocks.mjs`：纯函数构造独立于摘要模型的「用户硬规则原话区」（按 `compactRuleBudgetTokens` 从当前 `surface` 真实用户消息与有效压缩文档记录的规则编号回源整条拼接，绝不剪半句，超预算仅列 `seq`）与机械实时清单（`<read-files>`/`<modified-files>`、未完成团队任务 `<active-tasks>`），以及压缩文档元数据注释 `kt-rewind-meta` 的编解码。
- `lib/precompact.mjs`：自动压缩后台预写草稿管理器（纯内存 `Map`，不写会话事件/归档；会话 `epoch` 版本号、在跑流中断、精确 `shadowedSeqs` 匹配复用、回退/删除/撤销后的冷静期直至下一次现场压缩成功）。
- `lib/compaction-engine.mjs`：通过 Cordis `reflect.store` / registry / `ctx.get` 枚举各作用域的原生 `BasicCompactionEngine` 并周期补挂，包装 `summarize()`（开关 `compactReplaceNative` 控制，关闭时原样还原；开启时把 `input.messages` 映射回连续 surface 区间后调共享内核或预写草稿，再经 `buildDocument` 拼接硬规则与机械块后返回给宿主）与 `config` 动态 getter（`compactThresholdPercent` 1–99 调整阈值；0/卸载恢复）。`agent/pre-step` 独立按 `autoPruneToolResults` 执行工具裁剪并触发后台预写检查。
- `lib/preservation.mjs`：压缩摘要标记识别与保留提示相关兼容纯函数。
- `lib/tool-prune.mjs`：日常工具输出清理——由 `autoPruneToolResults` 独立控制（与 `compactReplaceNative` 解耦）。跳过最新 1 个真实用户轮，在最近一个压缩摘要边界之后保护 `min(toolPruneKeepTokens, 模型窗口×10%)` token 的旧工具输出，超出部分攒够 `toolPruneMinPruneTokens` 才批量清理；协作/派单与 `skill` 工具豁免且不占保护额度；整条将旧结果正文替换为带 `kt_recall` 指引的占位符并保留工具参数，`toolPruneKeepRecent` 作为最大条数上限。写入走 `compaction/prune` 影子价格 + `tool/result` replace，原日志不改。
- `lib/handoff.mjs`：交接纯函数（对话记录提取、脱敏、`/handoff` 规范摘要提示词、降级节选、首条消息拼装与字节上限、标题）。
- `lib/handoff-host.mjs`：默认模型摘要（失败降级）、新建同 workspace 会话（create/rename/prompt，支持原生图片块与磁盘图片路径兜底）、`kt_handoff` 工具执行体、向来源会话追加仅日志插件记录 `plugin:kt-rewind/handoff`。
- `lib/handoff-draft.mjs`：交接摘要结果缓存与可选后台预写（纯内存；按当前可见 surface seq 指纹匹配，提交时生成一次并复用已生成结果；`handoffPrebuild` 与 `handoffDialogPrebuild` 均默认 false，分别独立控制回合结束预写与弹窗打开预写；surface 变化或回退删除时作废）。
- `lib/tidy.mjs` / `lib/tidy-store.mjs` / `lib/go-cli.mjs` / `lib/tidy-host.mjs` / `lib/trash-titles.mjs`：整理策略与计划、状态/审计/回收站落盘、Go CLI 调用与 JS 兜底、官方归档/软删护栏/自动检查；`tidyGet` 只读标题缓存，回收站标题走持久缓存（`tidy/trash-titles-cache.json`，按 mtime/size 校验）与独立的 `titles` op，不阻塞快照。
- `lib/context-guard.mjs`：Context Guard——收编全局 MCP（`dsh-mcp-client`）为按对话按需挂载，`auto/keep/ask` 三态、`minTools` 门槛、触发词词边界匹配、`kt_load_mcp_tools` 加载、闲置卸载与 Figma 回写兼容；`<dataDir>/context-guard.json` 保存配置。
- `lib/squad-mode.mjs`：Squad Mode 预设注入与 Host 层约束控制器——通过 `ctx.inject(['agentPresets'])` 调用官方 `agentPresets.register` 注入 `squad` 预设（`squadModeEnabled` 开关支持 `settings/document-updated` 热改，关闭 kt-rewind 时预设同步注销，生命周期与官方 bundle 注入预设一致）；注册前按 `list()` 可用名册裁剪子代理 `allowedAgentPresets`，注册后异步 `resolve` 诊断 `broken` 并告警。同时在 Host 层（无 scope 标签的 `tools/pre-execute` 全局监听）执行小队后代叶子约束（沿 `parentSession` 链识别 `agentPreset === 'squad'` 祖先，禁止其再调 `subagent`）和意外继承 `squad` persona 的非根子代理执行者人设兜底。
- `lib/squad-preset.mjs`：Squad Mode 预设纯数据定义构建器（persona 队长契约、工具面、`subagent` 默认挂载 `engineer` 预设、按可用名册裁剪 `writer`、`maxDepth: 1`、`planning`/`compaction`/`delegation` 组），引用 `squad-lead-gate.mjs` 导出的 `SQUAD_LEAD_DENY_TOOLS` 单一常量；门禁插件 `name` 以 `import.meta.url` 拼为同包内 `squad-lead-gate.mjs` 的绝对 `file://` URL。
- `lib/director-recovery.mjs`：导演模式（director-v2）现场恢复卡——按工具参数/工作目录绑定活跃项目，从 `.short-drama/director/compiled.lock.json`、`registry.json`、`jobs/*.json` 与 `.short-drama/production/{jobs,runs,confirmations,executions}` 只读生成恢复卡；注册 `systemPrompt` 动态段 `director:live-state-card`（每次模型调用前重建）并在 `compaction/end` 后延时追加去重持久消息；状态在 `<dataDir>/director-recovery/`。`directorRecoveryEnabled` 默认 true，无活跃导演项目时不注入。
- `lib/squad-lead-gate.mjs`：Squad Mode 队长执行门禁插件（作为预设插件行被 DSH Loader 加载，单一职责）——导出 `SQUAD_LEAD_DENY_TOOLS` 常量与 `isRootLead`，在 `tools/pre-execute` 实时拦截 `composedPreset === 'squad'` 根队长调用 `bash`/`pwsh`/`write`/`edit`/`apply_patch`/`cua_run_code`（切走预设自动失效，不传染子代理）。
- `index.mjs`：Cordis 入口——自动检查点、`/kt-rewind` 命令、`/kt-handoff`（与 `/kt-rewind handoff` 共用）、`kt_handoff` / `kt_recall` / `kt_load_mcp_tools` 工具注册（`ctx.inject(['tools'])`）、原生压缩接管钩子、Remote 挂载、`tidyCall` 的 `contextGuardGet` / `contextGuardAction` 分派、自动整理定时器（unref）、Squad Mode 挂载（`createSquadMode` + `ctx.effect` 注销，独立 try/catch 失败隔离）。

## 客户端半（client/index.js）

无构建步骤，`window.__ModuleLoader__.load`；React 由壳层提供。注册：底部工具现状胶囊（`conversation.composer.dock`）、消息行动作（`conversation.chat.user-actions` / `assistant-actions`）、自定义会话节点（`kt-rewind-marker` 分隔线）、composer overlay（DOM/CSS 隐藏旧行 + 降级自检 + 交接自动打开 + Context Guard 非阻塞确认横幅）、侧栏会话右键菜单（交接/保护/归档/移入回收站）、设置页 `settings.section`「对话整理」标签（智能压缩 / 会话整理 / 回收站 / 上下文守护）。`REWIND_INVOCATIONS` 必须与 `lib/wire.mjs` 一致。

## 数据

- DSH 存储域 `kt_rewind`：检查点。
- `<dataDir>`（默认 `~/.dsh/kt-rewind`；`DSH_HOME` 优先级见 `lib/archive.mjs`）：`archive/`、`tidy/`、`trash/`、`bin/`、`context-guard.json`、`director-recovery/`（`session-roots.json`、`appended-compactions.json`）。

## Go（../vacuum/）

`kt-rewind-vacuum`：离线日志引擎 `inspect` / `vacuum`（物理截断日志尾部，先备份、锁检查、原子重写）+ 整理批处理 `tidy-scan` / `tidy-purge-trash`。插件绝不调用 `vacuum` 主命令；只对整理扫描/回收站清理做可选加速。
