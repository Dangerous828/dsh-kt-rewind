# Changelog

## 0.2.0 — 2026-12-22

- **交接待选项（预设/模型/推理等级/团队协作）+ 全仓评审补漏**：交接弹窗提供新对话 agent 预设、模型、effort、Agent Teams 开关，并按来源会话当前选择预填；新增 Remote `handoffOptions`/`handoffSessionWithOptions`（共 12 个方法）；新建会话按选择设置预设→模型/effort→团队开关→首次 prompt，显式不可用报错。其他修复：交接只读当前 surface 不复活已删内容、交接保留旧规则/用户点名项并拒绝失败/截断摘要；工具老化去掉 600 字下限且仅接管开关打开时生效、手动 compact 保留最近 2 轮供 undo；压缩保留附录去重归一化；不再机械搬运 system/developer 消息；引擎包装失败回滚 summarize/PATCH_MARK；tidy autoDelete 全关时不再自动物理清回收站；`kt_recall` 支持 offset/maxChars 分页；手动压缩范围吸收回退标记。
- **旧工具输出老化（`lib/tool-prune.mjs`，按用户 Alma issue 思路）**：压缩成功（原生 `compactRegion`/`compactNow`、手动 compact）后强制清理，普通步骤前工具输出总字符 >300000 也清理；始终保留最新 20 条输出完整，更旧且 ≥600 字符的 `tool/result` 走 `compaction/prune` 影子价格 + `tool/result` surface replace 替换为一行占位符（带原 seq，可 `kt_recall` 查原文）；保留非文本块，不动用户/助手消息与原始日志/工具配对。
- **底层引擎级确定性保留（`lib/preservation.mjs`）**：不再只靠提示词——两条压缩路径机械提取用户点名必须保留的消息（中英文触发表达，逐字带来源/seq 追加到 `User-Pinned Must-Keep Items (verbatim)`，标 `MUST KEEP — user-stated`）；从旧交接/旧摘要原样搬运 `Agent Preset & Working Rules` 与 `User-Pinned Must-Keep Items` 两节（宿主 system head 不复制）；送入压缩模型前把角色为 tool 的工具结果裁成开头 1200 + 结尾 400 字符（手动 transcript 的 tool/result 同样裁剪，附 `kt_recall` 原文提示），只影响压缩输入，不改会话与日志。新增 `test/preservation.test.mjs` 及两条集成测试。
- **压缩指南改为英文，工程化优先：收窄人设保留 + 新增用户点名必须保留专区 + 工具过程压缩**：`docs/compaction-guide.md` 全文英文（摘要正文按对话主语言输出，verbatim 引文/规则/标识符保持原语言）；第一节改为 `Agent Preset & Working Rules (verbatim)`，只逐字保留影响干活的 agent 预设/system/developer/工具权限/项目规则/用户固定工作约束，明确省略性别、外观、身世、灵魂/角色扮演等非工程人设；新增第二节 `User-Pinned Must-Keep Items (verbatim)`，用户说“很重要/必须保留/千万别忘/关键约束”等时逐字记录并标 `MUST KEEP — user-stated`，跨压缩携带；新增 `User Messages & Feedback`、`Workspace & Runtime State`、`Task Checklist, Verification & Next Step`；`Tool Activity (compressed)` 只写工具→目的→关键结果；参考 Claude Code、Codex CLI、Gemini CLI、Cline、OpenCode 的公开做法（不照抄 star 驱动的 KV/无 LLM 压缩，不照抄 Alma >600 字符清空）。提示词/输出要求改回英文；用户保留要求文件仍可用中文。
- **设置开关替代原生压缩**：新增配置 `compactReplaceNative` 与设置页「对话整理 → 上下文压缩」勾选「用本插件替代原生压缩（自动压缩、溢出恢复与 /compact）」。打开后插件包装宿主 `dsh-compaction-basic` 的 `summarize()` 定制钩子（不替换引擎、不改宿主文件），摘要路由对齐宿主的 answered route + `modelPolicies` 覆盖；自动压缩/溢出恢复/`/compact` 的摘要改用压缩指南文档生成；关闭开关或禁用/卸载插件立即恢复原生摘要。默认关闭。
- **自定义触发压缩百分比**：设置项 `compactThresholdPercent`（设置页同区块数字输入框，留空/0 = 宿主原生；用户填 1–99，如 40/50/67/10）。填了即通过包装引擎 `config` 动态 getter 把 `thresholdRatio=p/100`、`headroomTokens=12288`（安全余量，防止摘要请求自己撑爆窗口）、`maxTokens=min(原值,8192)`、`retainRatio=min(原比例, p/200)`（modelPolicies 同步）应用于原生压力压缩；阈值 = `floor(min(W×p%, W−输出预留−12288))`，保留尾部低于阈值；独立于提示词接管开关，保存即生效。
- **用户保留要求文档**：`<dataDir>/compaction-preserve.md`（默认 `~/.dsh/kt-rewind/compaction-preserve.md`）内容每次压缩时追加到内置指南 `docs/compaction-guide.md` 之后，作为「用户自定义保留要求（必须逐条遵守）」；用户把想保留的东西/注意事项写进去即可，改完即用。
- **手动压缩交接文档**：`/kt-rewind compact [重点]` 保留 system 与最近 2 轮原文，压缩更早区间（含旧交接文档合并，不切开工具组），旧消息归档 `kind:'compact'`；客户端为压缩文档增加可见的可折叠卡片节点；`/kt-rewind undo` 撤销时重放归档原文并把当前交接文档替换为「已撤销压缩」标记；失败关闭（含 max-tokens/部分输出、超 60000 字符、生成期间新消息）。
- **证据按需取回（SCH 状态–证据分离）**：工具 `kt_recall`（`seq`/`query`/`limit`）与命令 `/kt-rewind recall <seq|关键词>` 检索本会话完整追加日志（含被隐藏消息/工具结果），自动脱敏并标注是否在当前上下文。
- 调研依据：ACON（arXiv:2510.00615，失败驱动的压缩指南文档）与 Semantic Context Handoff（arXiv:2611.24357，语义状态 + 证据归档 + 按需恢复）；DSH 原生 compaction-basic 固定交接提示词作为对照。
- 测试：新增 `test/compaction.test.mjs`、`test/compaction-host.test.mjs`、`test/compaction-engine.test.mjs`、`test/preservation.test.mjs` 与客户端压缩节点定义/接线测试；单测共 206 项。

## 0.1.1 — 2026-12-22

- 发布收口：`npm run verify`（单测 + 集成 + 客户端 + lint）并作为 `prepack`；新增 `test:client`。
- 清理 17 条 lint warning（catch 绑定、控制字符正则、未使用变量/参数、冗余 spread），lint 0 warnings。
- 删除底座遗留的 `renovate.json5`、`tsconfig*.json`；`CONTRIBUTING.md`、`.npmrc` 注释改为现项目口径。
- 生产安装文档：npm 包安装与 Go CLI 落位说明。

## 0.1.0 — 2026-12-22

首个 KT Rewind 版本（纯插件，基于 `dsh-checkpoint-rewind` 0.6.48 的会话骨架剥离而来，保留 Apache-2.0 许可与归属）。

- 回退：每用户消息自动检查点、`/kt-rewind [list|<short>|undo|selfcheck]`、官方 surface replace 原地截断、压缩归档 + 结构化重放撤销、空闲检查、确认门、消息行隐藏 + 「已回退到此处」分隔线（DOM 自检降级）。
- 消息级：删除单条、删除整轮、撤回重发（仅最后一条用户消息，原文回填草稿）、回退到此。
- 对话交接：`/kt-rewind handoff`（别名 `/kt-handoff`）、LLM 工具 `kt_handoff`、右键「交接…」；默认模型按 `/handoff` 规范生成摘要（失败降级最近对话节选）、同 workspace 新会话、首条消息自动发送、经 projection 自动打开。
- 老对话整理：设置页「对话整理」、右键保护/归档/移入回收站、官方归档、插件回收站（可恢复/到期清理）、确认护栏、审计、`/kt-rewind tidy …`、可选自动检查。
- Go CLI `kt-rewind-vacuum`：`inspect` / `vacuum` / `tidy-scan` / `tidy-purge-trash`；插件侧可选加速，缺失回退 JS。
- 兼容：验证宿主 `0.3.0-rc.4`，运行时版本门 + `/kt-rewind selfcheck`。
