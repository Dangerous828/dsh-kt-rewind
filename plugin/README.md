# KT Rewind（dsh-kt-rewind）

DeepSeek Harness（DSH）的纯插件对话上下文工具，一个包、一套命令：

- **回退**：同一会话原地回退到某条用户消息之前（官方 surface replace）；模型上下文立刻清掉被回退部分，界面隐藏旧消息并显示「已回退到此处」，日志只追加不删，刷新/重启仍生效。
- **删除单条**：只移除目标一条消息（assistant 连同其工具调用/结果组），后续消息保留。
- **删除整轮**：从目标用户消息移除到下一个真实用户消息之前（用户消息 + 助手回复 + 工具调用/结果），后续轮次保留。
- **撤回重发**：只对最后一条真实用户消息开放；移除该轮并把原文回填到输入框，不自动发送。
- **回退到此**：消息行入口，保留选中的那条消息（用户或助手），只移除它之后的对话。命令 `/kt-rewind <短号>` 仍是回退到该用户消息之前。
- **撤销**：`/kt-rewind undo` 把最近一次回退/删除/撤回的归档事件结构化重放进新 turn；归档有上限并可清空。
- **上下文压缩（交接文档）**：`/kt-rewind compact [重点]` 用一份专门的压缩指南文档（`docs/compaction-guide.md`，可被 `<dataDir>/compaction-guide.md` 覆盖）让模型生成结构化语义状态文档，替换较早历史并保留最近 2 轮原文；旧消息归档可 undo。状态文档里的 `〔seq:N〕` 可用工具 `kt_recall` 或 `/kt-rewind recall <seq|关键词>` 按需取回原始证据（含被隐藏的消息/工具结果），对应 SCH 的「状态–证据分离」与 ACON 的「压缩指南」思路。
- **对话交接**：`/kt-rewind handoff [重点]`（别名 `/kt-handoff`）、LLM 工具 `kt_handoff`、侧栏右键「交接…」——生成 `/handoff` 规范的交接摘要，新建同工作区会话并自动发送首条消息、界面跳转；首条消息的 `## 交接` 开头固定写一行 `来源会话 ID：<来源 session id>`（字节截断也不会裁掉），方便新会话回去查原对话。
- **老对话整理**：设置页「对话整理」+ 侧栏右键「保护对话 / 立即归档 / 移入回收站」+ `/kt-rewind tidy …`；归档用 DSH 官方归档，删除先移入插件回收站（可恢复、到期物理清理），带确认护栏与审计；可选自动归档/自动删除（默认：自动归档开、自动删除关）。
- **兼容自检**：`/kt-rewind selfcheck`。

只针对对话消息：不修改工作区文件、git、config，不做 fork。

## 安装（生产）

npm 包：`dsh-kt-rewind@0.2.0`（[npmjs](https://www.npmjs.com/package/dsh-kt-rewind) · [GitHub](https://github.com/Dangerous828/dsh-kt-rewind)）。

```sh
dsh plugin --profile desktop add dsh-kt-rewind@0.2.0   # 桌面端 profile；Web 用 --profile web
# 重启对应 DSH App / profile 后生效
```

- 可选 Go 加速（整理扫描与回收站清理）：`scripts/build-vacuum.sh --install --data-dir ~/.dsh/kt-rewind`；不装时自动回退 JS。
- 隔离测试 profile（不碰桌面 profile）：见下方「开发与测试」。

## 界面入口

- 消息行（用户/助手末尾消息）：四个图标按钮（悬停/聚焦显示中文）：「撤回重发」「删除整轮」「删除单条」「回退到此」；用户消息没有撤回重发（仅最后一条用户消息有），助手消息只有「删除单条」「回退到此」。
- 侧栏会话右键：「交接…」「保护对话 / 取消保护」「立即归档 / 取消归档」「移入回收站」。
- 设置 →「对话整理」：全局策略、工作区覆盖、待归档/待删除预览与确认、回收站（恢复/永久删除/清理到期/清空）、受保护对话、最近操作审计。
- 回退/删除的确认弹窗走 DSH 用户问题服务（或 approval），展示影响范围与预览；会话生成/工具执行中拒绝操作。

## 命令与工具

| 入口 | 作用 |
|---|---|
| `/kt-rewind` / `/kt-rewind list` | 列出当前会话的检查点（每条用户消息自动记录） |
| `/kt-rewind <短号>` | 回退到该检查点之前（先确认） |
| `/kt-rewind undo` | 撤销最近一次回退/删除/撤回（结构化重放归档） |
| `/kt-rewind compact [重点]` | 生成压缩交接文档并替换较早历史（保留最近 2 轮原文；需空闲；失败不改会话） |
| `/kt-rewind recall <seq\|关键词>` | 按 seq 或关键词查看本会话原始证据（含已压缩/回退隐藏的消息与工具结果） |
| `/kt-rewind archive list` / `archive clear [--all]` | 查看/清空归档 |
| `/kt-rewind tidy [preview\|archive\|delete\|trash\|restore <trashId>\|purge [--all]\|protect <sessionId>\|unprotect <sessionId>\|policy]` | 老对话整理 |
| `/kt-rewind handoff [下一段重点]`（别名 `/kt-handoff`） | 把当前会话交接为新会话 |
| `/kt-rewind selfcheck` | 兼容自检（DSH 包版本、宿主版本、session API、存储域、投影、命令、Remote、归档目录） |
| 工具 `kt_handoff` | 参数 `handoff`/`task`/`title`（至少一个非空）：LLM 自带交接正文直接发起新对话 |
| 工具 `kt_recall` | 参数 `seq` / `query` / `limit`（至少一个）：按需取回原始证据，供压缩后核对细节 |
| Remote `ktRewind` | `listCheckpoints/rewindTo/deleteMessage/deleteTurn/withdrawMessage/undo/handoffSession/tidyGet/tidySavePolicy/tidyCall` |

## 上下文压缩与压缩指南文档

背景调研（2026-12）：DSH 原生 `dsh-compaction-basic` 已经有一个内置的固定压缩提示词（要求交接摘要包含进展/决策、约束/偏好、下一步、关键数据）；另外两篇工作把「压缩不丢东西」做得更系统：

- **ACON**（arXiv:2510.00615，ICML 2026）：把压缩器要遵守的规则写成一份独立的**压缩指南文档**（从失败案例自动优化），让压缩器明确保留任务状态和未来约束。
- **Semantic Context Handoff / SCH**（arXiv:2611.24357）：**状态–证据分离**——上下文只保留紧凑的**语义状态文档**（约束、已确认事实、开放/完成/阻塞工作、当前阶段，关键项带证据编号），原始行动–观察证据归档并可按需重新取回，避免「结论留下了、支撑它的原始证据被永久删掉」。

本插件的实现（子集，不替代原生 `/compact`，也不改宿主文件）：

- `/kt-rewind compact [重点]`：
  1. 保留 system prompt 与最近 2 轮用户对话原文，把更早的连续区间作为压缩范围（边界落在用户消息上，不切开工具调用/结果组）。
  2. 从 `docs/compaction-guide.md` 读取**压缩指南文档**（放一份同名文件到 `<dataDir>/compaction-guide.md` 可自定义）；把带 `〔seq:N〕` 标记的对话/工具摘要交给默认模型，生成结构化交接文档（任务与目标、约束与偏好、当前阶段、事实与决策、关键产物与标识符、已完成/验证、失败与风险、未完成与下一步、未决问题、证据索引）。
  3. 旧消息先归档（`archive` 记录 `kind: 'compact'`），再用官方 surface `replace` 写入交接文档（`source.kind = plugin:kt-rewind-compact`，UI 按普通消息显示）。`/kt-rewind undo` 可恢复被压缩消息。
  4. 失败关闭：会话忙、轮次不足、模型失败/空返回、生成期间会话有新消息，都拒绝且不修改会话。
- **证据按需取回**：工具 `kt_recall`（参数 `seq` 或 `query`，`limit` 1–8）给模型用；命令 `/kt-rewind recall <seq|关键词>` 给人看。查的是本会话完整追加日志（包括被压缩/回退隐藏的 user/assistant 消息、工具调用与结果），返回脱敏截断片段并标注是否仍在当前上下文。因为原始会话日志一直在，证据没有丢，只是不在默认上下文里。

> 注意：原生自动压缩（`dsh-compaction-basic`）仍按它自己的固定提示词运行；想让压缩使用本指南，请在上下文还宽裕时手动执行 `/kt-rewind compact`（或在接近上限前执行），而不是等原生自动压缩先触发。会话生成/工具执行中不可压缩。

## 配置（插件 Config）

`enabled`、`confirmVia`（auto/userQuestions/approval）、`maxArchives`、`maxArchiveBytes`、`dataDir`、`handoffEnabled`、`handoffMaxBytes`（默认 16KB）、`handoffAutoOpen`、`goCliPath`，以及整理策略的首次默认值 `tidyArchiveAfterDays` / `tidyDeleteAfterDays` / `tidyTrashRetentionDays` / `tidyAutoArchive` / `tidyAutoDelete` / `tidyCheckIntervalMinutes`。

> 整理策略首次从上述配置取默认，之后以 `<dataDir>/tidy/state.json`（设置页保存）为准；交接两个开关实时读取配置。

## 数据落点（默认 `<dataDir>` = `~/.dsh/kt-rewind`；`DSH_HOME` 存在时是 `$DSH_HOME/kt-rewind`）

- `archive/index.json`、`archive/<sessionId>/<id>.json.zst`：回退归档（撤销用）。
- `tidy/state.json`：整理状态（全局策略 + 工作区覆盖 + 保护标记）。
- `tidy/audit.jsonl`：整理审计（追加 JSONL）。
- `trash/<trashId>/manifest.json` + `session/`：回收站（原会话目录整目录移入）。
- `bin/kt-rewind-vacuum`：可选 Go 加速/离线 CLI 放置位置。

检查点记录在 DSH 存储域 `kt_rewind`（逻辑名 `kt-rewind`）的 `checkpoints` 表。

## Go CLI（`kt-rewind-vacuum`）

源码在仓库 `../vacuum/`（Go）。包含：

- `inspect <session-dir-or-logfile> [--json]`：只读统计。
- `vacuum <path> --keep-through-seq N [--dry-run] [--yes] [--backup-dir DIR]`：会话关闭/DSH 退出后物理截掉日志尾部（默认先备份、加锁检查、原子重写）。
- `tidy-scan <sessions-root> [--json]`：批量测量会话目录大小/最新活动时间。
- `tidy-purge-trash --trash-dir DIR (--older-than-days N | --trash-id ID...) [--dry-run] [--json]`：物理清理回收站条目。

构建并安装到数据目录：

```sh
scripts/build-vacuum.sh --install --data-dir ~/.dsh/kt-rewind   # 或 $DSH_HOME/kt-rewind
```

插件在 `goCliPath` > `KT_REWIND_VACUUM_BIN` > `<dataDir>/bin/kt-rewind-vacuum` 找到二进制时优先用它做整理扫描与回收站清理，找不到回退等价的 JS 实现。`vacuum` 主命令按设计只在 DSH 退出后手动运行。

## 兼容性

- 已验证宿主：DSH `0.3.0-rc.4`（Node 24，macOS）。详见 [docs/compatibility.md](docs/compatibility.md)。
- 运行时检查 `@deepseek-ai/dsh-session` 版本：可读到且不在已验证清单时插件记录警告并停用（不带着未知差异改会话）；读不到时按 API 能力探测降级。升级 DSH 后先跑 `/kt-rewind selfcheck` 与仓库 `docs/TEST-MATRIX.md` 的清单。

## 开发与测试

```sh
cd plugin && npm test && npm run test:integration && node --test client/*.test.mjs
cd vacuum && go test ./...
# 隔离测试 profile（不碰 desktop profile）
cd .. && scripts/create-test-profile.sh --apply && scripts/install-plugin.sh --apply
scripts/launch-test-profile.sh --apply      # 前台运行，打印带 token 的 URL
```

- `docs/SPEC.md`（仓库根 `../docs/SPEC.md`）：规格与已定决策（Q1–Q52）。
- 许可证：Apache-2.0（保留底座 `dsh-checkpoint-rewind` 的版权与 NOTICE 义务，见 `LICENSE` / `THIRD_PARTY_NOTICES.md`）。

## 磁盘上的日志与清理时机

- 回退/删除/撤回**不改写会话日志**：`session.v4.jsonl.zstd` 只追加，被移除的原事件仍留在磁盘里，只追加一条 `replace` 标记（`plugin:kt-rewind`）。模型上下文与界面按 surface 隐藏。
- 活跃会话里被隐藏的事件**不会自动从磁盘消失**。可选的离线 Go CLI `kt-rewind-vacuum vacuum <session-dir> --keep-through-seq N` 只能在会话关闭且 DSH 退出后截掉日志**尾部**（被移除内容在末尾、后面没有要继续保留的消息时）；如果之后又继续聊了新消息，尾截会连新消息一起丢，当前不支持清理中间的隐藏区间（需要离线重写日志并重排 seq，未实现）。
- 想彻底从磁盘抹掉整个对话：移入回收站（手动或开启自动删除）→ 回收站保留期满（默认 7 天）后的第一次自动检查物理删除；或在回收站里「永久删除 / 清空」；或 `/kt-rewind tidy purge` / `tidy-purge-trash`。
- 自动检查时机：插件启动约 5 秒后一次，之后每 `checkIntervalMinutes`（默认 60 分钟）一次；只在 DSH 运行期间触发，到期但当时 DSH 没开的，下次启动后的第一次检查处理。默认自动归档开、自动删除关。
- 回退归档 blob：受 `maxArchives`（默认 20）与 `maxArchiveBytes`（默认 200MB）限制，超出时从最旧删除；`/kt-rewind archive clear [--all]` 手动清空。检查点记录（小记录）留在 DSH 存储域 `kt_rewind`。
