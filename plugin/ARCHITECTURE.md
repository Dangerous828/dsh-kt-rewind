# 架构 · KT Rewind（dsh-kt-rewind）

纯插件：宿主半跑在 DSH 宿主 Node 进程（Cordis），客户端半跑在 Web 壳；不改 app.asar。

## 宿主半（index.mjs + lib/）

- `lib/constants.mjs` / `lib/settings-schema.mjs` / `lib/errors.mjs` / `lib/compat.mjs`：常量、Config schema、结构化错误、宿主版本声明与运行时版本门。
- `lib/domain.mjs`：存储域 `kt_rewind` 的 `checkpoints` 表与短号水位。
- `lib/checkpoints.mjs` / `lib/truncation-plan.mjs` / `lib/replay.mjs`：检查点文本与短号规划；surface replace 区间规划（回退、删除单条 `planDelete`、删除整轮 `planDeleteTurn`、最后一条用户消息判定 `isLastRealUserMessage`）；undo 的结构化重放计划。
- `lib/gate.mjs`：空闲检查（未闭合 turn/step 拒绝）与确认门（userQuestions / approval）。
- `lib/archive.mjs`：回退/压缩归档 zstd blob + 索引 + 保留上限。
- `lib/projection.mjs`：session projection `kt-rewind` → `{version:1, hidden:[…], handoff?:{to,title,seq,time,open}}`。
- `lib/wire.mjs` / `lib/remote.mjs`：Typert Remote 服务 `ktRewind`（10 个方法，strict codec）与客户端描述符一一对应。
- `lib/compaction.mjs`：压缩交接纯函数（指南/证据提取、压缩规划 `planCompact`、带 seq 记录、证据检索 `searchEvidence`）。
- `lib/compaction-host.mjs`：读取包内压缩指南 + 追加 `<dataDir>/compaction-preserve.md`；默认模型生成手动交接文档；原生压缩器 `summarize()` 钩子用的指令/路由/SummaryResult 组装。
- `lib/compaction-engine.mjs`：通过 Cordis registry 枚举各作用域的原生 `BasicCompactionEngine`，包装 `summarize()`（开关 `compactReplaceNative` 控制；关闭/卸载还原）与 `config` 动态 getter（`compactThresholdPercent` 1–99 时调整 `thresholdRatio/headroomTokens/retainRatio/modelPolicies`；0/卸载恢复原描述符）。
- `lib/preservation.mjs`：引擎级确定性保留（用户点名必须保留消息→附录、旧交接两节原样搬运、工具结果送入压缩模型前裁成 1200+400 字符；不改会话与日志）。
- `lib/tool-prune.mjs`：引擎级旧工具输出老化（压缩后/pre-step 总量 >300000 时保留最新 20 条，旧且 ≥600 字符的 tool/result 通过 compaction/prune + tool/result replace 写成占位符；原日志不改，kt_recall 可查）。
- `lib/handoff.mjs`：交接纯函数（对话记录提取、脱敏、`/handoff` 规范摘要提示词、降级节选、首条消息拼装与字节上限、标题）。
- `lib/handoff-host.mjs`：默认模型摘要（失败降级）、新建同 workspace 会话（create/rename/prompt）、`kt_handoff` 工具执行体、向来源会话追加仅日志插件记录 `plugin:kt-rewind/handoff`。
- `lib/tidy.mjs` / `lib/tidy-store.mjs` / `lib/go-cli.mjs` / `lib/tidy-host.mjs`：整理策略与计划、状态/审计/回收站落盘、Go CLI 调用与 JS 兜底、官方归档/软删护栏/自动检查。
- `index.mjs`：Cordis 入口——自动检查点、`/kt-rewind` 命令、`/kt-handoff`（与 `/kt-rewind handoff` 共用）、`kt_handoff` / `kt_recall` 工具注册（`ctx.inject(['tools'])`）、原生压缩接管钩子、Remote 挂载、自动整理定时器（unref）。

## 客户端半（client/index.js）

无构建步骤，`window.__ModuleLoader__.load`；React 由壳层提供。注册：消息行动作（`conversation.chat.user-actions` / `assistant-actions`）、自定义会话节点（`kt-rewind-marker` 分隔线）、composer overlay（DOM/CSS 隐藏旧行 + 降级自检 + 交接自动打开）、侧栏会话右键菜单（交接/保护/归档/移入回收站）、设置页 `settings.section`「对话整理」标签。`REWIND_INVOCATIONS` 必须与 `lib/wire.mjs` 一致。

## 数据

- DSH 存储域 `kt_rewind`：检查点。
- `<dataDir>`（默认 `~/.dsh/kt-rewind`；`DSH_HOME` 优先级见 `lib/archive.mjs`）：`archive/`、`tidy/`、`trash/`、`bin/`。

## Go（../vacuum/）

`kt-rewind-vacuum`：离线日志引擎 `inspect` / `vacuum`（物理截断日志尾部，先备份、锁检查、原子重写）+ 整理批处理 `tidy-scan` / `tidy-purge-trash`。插件绝不调用 `vacuum` 主命令；只对整理扫描/回收站清理做可选加速。
