# KT Rewind（dsh-kt-rewind）

DeepSeek Harness（DSH）的纯插件对话上下文工具，一个包、一套命令：

- **回退**：同一会话原地回退到某条用户消息之前（官方 surface replace）；模型上下文立刻清掉被回退部分，界面隐藏旧消息并显示「已回退到此处」，日志只追加不删，刷新/重启仍生效。
- **删除单条**：只移除目标一条消息（assistant 连同其工具调用/结果组），后续消息保留。
- **删除整轮**：从目标用户消息移除到下一个真实用户消息之前（用户消息 + 助手回复 + 工具调用/结果），后续轮次保留（包括该轮的 AI 回复与报错卡片，界面与模型上下文同步移除）。
- **对话工具现状控制器**：会话底部「轮次 / 用量」行新增「工具现状」胶囊，点开可查看当前对话里所有 MCP 的工具数与挂载状态，误放行的 MCP 可一键「收回」（只影响当前对话、不写配置文件），随时「恢复 / 开启」。

**撤回重发**：只对最后一条真实用户消息开放；移除该轮并把原文回填到输入框，不自动发送。
- **重试本轮回答**：消息行入口（图标按钮 + 二次确认，所有真实用户消息可用）；把这条用户消息及其后的回复、思考过程、工具调用与结果（其后若还有其它轮次也一并移除）从当前上下文移除并归档，然后按原用户内容（文本与原图片附件）立即重新让模型回答；新会话轮次使用当前会话的模型与推理等级设置，旧内容可通过「撤销」恢复。
- **回退到此**：消息行入口，保留选中的那条消息（用户或助手），只移除它之后的对话。命令 `/kt-rewind <短号>` 仍是回退到该用户消息之前。
- **撤销**：`/kt-rewind undo` 把最近一次回退/删除/撤回的归档事件结构化重放进新 turn；归档有上限并可清空。
- **上下文压缩（交接文档）**：设置页「智能压缩」可选 KT 交接压缩引擎并用滑块/档位调整触发百分比；手动 `/kt-rewind compact [重点]` 用内置压缩指南文档 `docs/compaction-guide.md` + 用户保留要求 `compaction-preserve.md` 生成结构化语义状态文档，替换较早历史并保留最近 2 轮消息原文（保留轮里的旧工具输出仍会被清理成占位符）；旧消息归档可 undo（撤销时同时移出交接文档）。状态文档里的 `〔seq:N〕` 可用工具 `kt_recall` 或 `/kt-rewind recall <seq|关键词>` 按需取回原始证据（含被隐藏的消息/工具结果），对应 SCH 的「状态–证据分离」与 ACON 的「压缩指南」思路。
- **对话交接**：`/kt-rewind handoff [重点]`（别名 `/kt-handoff`）、LLM 工具 `kt_handoff`、侧栏右键「交接…」——生成 `/handoff` 规范的交接摘要，新建同工作区会话并自动发送首条消息、界面跳转；首条消息的 `## 交接` 开头固定写一行 `来源会话 ID：<来源 session id>`（字节截断也不会裁掉），方便新会话回去查原对话。**交接弹窗可带入并选择新对话的 Agent 预设、模型、推理等级（effort）和是否开启团队协作（Agent Teams）**：弹窗先用当前会话的选择预填；默认交接（命令/工具）也沿用当前选择；新会话先设模型/effort/团队开关，并在发送首条消息前核对实际挂载预设与所选一致，再发送首条消息。弹窗「自动发送首条消息」开关默认开启（记住上次选择）：关闭后交接正文只填入新会话输入框而不自动发送，新会话保持空白、agent 预设不被首回合锁定，可先换好预设再发送。**弹窗支持图片输入**：在「下一段重点」中直接粘贴、拖入或点击「添加图片」选择 PNG/JPEG/WebP/GIF（最多 6 张，带缩略图预览与删除）；新会话模型支持图片输入时作为原生图片块随首条消息发送并在对话里直接显示，不支持图片输入时自动把图片保存到本地 `handoff-images/` 目录并把绝对路径写进首条消息（附提示，不中断交接）。**省 token 的精简摘要与结果复用**：默认不做后台预写（`handoffDialogPrebuild` 与 `handoffPrebuild` 默认均为 `false`），打开弹窗、回合结束都不会额外调模型；只在真正提交交接时现场生成一次不含「下一段重点」的 6 节摘要正文（输入只取对话文字与已有压缩摘要、不喂工具原始日志，输出上限 3072 token），并融合可见压缩摘要与压缩预写草稿上下文，「下一段重点」单独作为下一步任务发送。同一可见 surface 指纹下已生成结果在内存中直接复用，重复交接不重复消耗 token；回退、删除、撤销或压缩替换导致可见 surface 变化时立即作废。「打开弹窗预写」可在设置页「对话交接偏好」勾选 `handoffDialogPrebuild`（开启后取消弹窗也会消耗一次预写摘要的模型 token）；回合结束防抖预写可由 `handoffPrebuild: true` 单独开启。交接摘要只读当前 surface（被回退/删除/压缩隐藏的消息不会复活），旧规则与用户点名项由代码确定性兜底保留。交接不搬运旧摘要里的 `Agent Preset` 人设节（目标新会话的人设完全由所选 agent 预设决定），只保留用户点名 Must-Keep 项。压缩后由宿主按当前实际 preset 重建系统提示，避免旧 persona 残留在保留区。
- **导演模式现场恢复卡（director-v2，`directorRecoveryEnabled` 默认 true）**：当会话通过工具参数/工作目录绑定到某个 director-v2 项目时，KT Rewind 从项目磁盘实时构建现场卡（片名、锁哈希、阶段、关键帧/已批准状态、各生产 job 当前 prepare/确认/运行状态），经两路恢复：`systemPrompt` 动态段 `director:live-state-card` 每次模型调用前重建；`compaction/end` 后追加一条去重、持久的 `user/message` 恢复消息。卡内固定写明当前分镜口径（5–8s 常规镜整条采用、单窗 long_take ≤10.125s、>15s 走 multishot 多窗），只读项目文件、不修改项目、不携带任何确认码；找不到活跃导演项目时完全不注入。状态保存在 `<dataDir>/director-recovery/`（session→project 映射、compaction 去重记录）；`directorRecoveryEnabled: false` 可关闭。该功能原先内嵌在 `skill-tool-guard`，现已整体迁入 KT Rewind，原插件只保留 bypassGuard。

- **老对话整理**：设置页「对话整理」+ 侧栏右键「保护对话 / 立即归档 / 移入回收站」+ `/kt-rewind tidy …`；归档用 DSH 官方归档，删除先移入插件回收站（可恢复；`autoDelete` 开启时才按保留天数到期物理清理，受工作区覆盖控制），带确认护栏与审计；回收站标题走缓存 + 独立 `titles` op 异步补全，不阻塞快照；可选自动归档/自动删除（默认：自动归档开、自动删除关）。
- **上下文守护（Context Guard）**：把全局 MCP 收编为按对话按需挂载，支持 `auto`（触发后自动加载）/ `keep`（始终全局）/ `ask`（达到 `minTools` 门槛时在界面询问）三态；触发词按词边界匹配；状态条提供「关闭」按钮（不卸载工具；关闭状态按 sessionId + `serverName:status` 存 `localStorage` 的 `kt-rewind:cg-dismissed:<sessionId>`）。
- **兼容自检**：`/kt-rewind selfcheck`。

只针对对话消息：不修改工作区文件、git、宿主代码/宿主配置文件、不做 fork；插件的开关与阈值只通过 DSH Settings 保存到本插件自己的 profile 配置项。

## 安装（生产）

npm 包：`dsh-kt-rewind@0.3.2`（[npmjs](https://www.npmjs.com/package/dsh-kt-rewind) · [GitHub](https://github.com/Dangerous828/dsh-kt-rewind)）。

```sh
dsh plugin --profile desktop add dsh-kt-rewind@0.3.2   # 桌面端 profile；Web 用 --profile web
# 重启对应 DSH App / profile 后生效
```

- 可选 Go 加速（整理扫描与回收站清理）：`scripts/build-vacuum.sh --install --data-dir ~/.dsh/kt-rewind`；不装时自动回退 JS。
- 隔离测试 profile（不碰桌面 profile）：见下方「开发与测试」。

## 界面入口

- 消息行（用户/助手末尾消息）：四个图标按钮（悬停/聚焦显示中文）：「撤回重发」「删除整轮」「删除单条」「回退到此」；用户消息还有「重试本轮回答」图标按钮（撤回重发仅最后一条用户消息有），助手消息只有「删除单条」「回退到此」。
- 侧栏会话右键：「交接…」「保护对话 / 取消保护」「立即归档 / 取消归档」「移入回收站」。
- 设置 →「对话整理」：分「智能压缩」「会话整理」「回收站」「上下文守护」四个子页签。「会话整理」含智能预设、生命周期流水线预览、全局策略与精细参数、工作区独立规则；「回收站」页签管理回收站恢复/永久删除/到期清理/清空、受保护对话与中文操作审计；「上下文守护」配置全局/按会话模式与触发词、`minTools` 门槛及工具状态。归档、移入回收站与应用预设后可在底部提示里一键「撤销」。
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
| 工具 `kt_load_mcp_tools` | 按 serverName 加载 Context Guard 收编的 MCP 服务工具 |
| Remote `ktRewind` | `listCheckpoints/rewindTo/deleteMessage/deleteTurn/withdrawMessage/undo/handoffSession/handoffOptions/handoffSessionWithOptions/tidyGet/tidySavePolicy/tidyCall`（12 个） |

## 上下文压缩（设置开关：用本插件替代原生压缩）

### 背景调研（2026-12）

DSH 原生 `dsh-compaction-basic` 已有固定提示词的交接摘要压缩；另两篇工作把「压缩不丢东西」做得更系统：

- **ACON**（arXiv:2510.00615，ICML 2026）：压缩器遵守一份独立的**压缩指南文档**（由失败案例自动优化），明确保留任务状态与未来约束。
- **Semantic Context Handoff / SCH**（arXiv:2611.24357）：**状态–证据分离**——上下文只留紧凑语义状态文档（约束、事实、工作/阶段、带证据编号），原始证据归档并按需取回，避免「结论留下了、支撑它的原始证据被永久删掉」。
- **Claude Code 当前做法**（公开逆向资料/官方文档）：全量压缩用固定 9 节结构——Primary Request and Intent、Key Technical Concepts、Files and Code Sections（含完整代码片段）、Errors and fixes、Problem Solving、**All user messages**、Pending Tasks、Current Work、Optional Next Step；另有 MicroCompact 专门清旧工具结果、压缩后重新注入最近读过的文件/计划等。本插件借鉴：**Agent 预设/工作规则逐字保留（不收非工程人设）、所有真实用户消息及反馈、文件与产物、错误与修复、当前工作与下一步、工具过程强压缩**。
- **Alma 之前用的做法**（本机历史记录）：人格/系统提示词作为固定 system prompt 每轮重发，不放进被摘要的历史；压缩前会清理保留消息里较旧的工具输出，原文留在日志/溢出文件。你当时在 Alma 提的 issue 指出根因是「调用次数 × 每份输出都完整留痕」：300 多次工具调用累积 55 万字符，单条都没超限却把上下文吃爆；建议把旧工具输出降级成磁盘引用。本插件按这个思路实现了引擎级工具清理（见下）。
- **DSH 社区压缩插件**：`dsh-compaction-instant`（确定性、近无损、工具结果用 seq 指针）、`fan56/dsh-dcp`（无 LLM 确定性压缩）、`yoza10635/dsh-argp`（按实体标签修剪过期工具结果、原文可回查）、`ljsysfurryace/dsh-compaction`（语义+物理双轨 KV 压缩）、`YaoQC-Ai/dsh-compaction-manager`（`compaction-basic` 配置设置页）。共同思路是**工具结果用指针/引用而不是原文留在上下文里**；本插件保留官方引擎+指南模式，用证据序号/关键词 + `kt_recall` 实现按需回查。
- **Codex CLI（OpenAI 开源、用户量大，值得看）**：本地路径压缩会把最近的用户消息逐字保留（约 20k token 预算；OpenAI 远程路径最多约 64k），并且**压缩后重新加载 developer instructions、`AGENTS.md`、环境与权限上下文、技能目录**，不靠摘要记这些；自动触发约 90%。值得学的是「硬指令/用户消息原文保留，别让摘要承担重新下发规则的责任」。
- **Gemini CLI**：压缩时保留最近约 30% 轮次原文，摘要用固定结构化字段：`overall_goal`、`key_knowledge`、`file_system_state`、`recent_actions`、`current_plan`。值得学的是**显式的文件/运行状态与当前计划**；我们改成了 Markdown 的 `Workspace & Runtime State` 和 `Task Checklist, Verification & Next Step`，没照抄 XML schema。
- **Cline**：Auto Compact 摘要保留初始需求、改动文件、架构决策、检查清单和下一步，并支持从检查点回滚。值得学的是**任务清单 + 文件/决策**；已并入工程状态与 Task Checklist。
- **OpenCode**：两阶段——先从后往前清理旧工具输出（默认保护最近约 40k token 的工具输出、保护最近 2 个用户轮次、`skill` 等特定工具不清理），还不够再让 LLM 摘要；原文仍在存储里。值得学的是「工具输出优先清旧、保留近期、原文可查」；我们按 Alma issue 的思路实现：以真实用户消息为轮次边界清理——早于最新真实用户轮的旧工具输出全部清成占位符，当前轮只保留最近 10 条完整；`pre-step` 仅在 `compactReplaceNative` 打开时执行，原生压缩后与手动 `/kt-rewind compact` 后也执行。
- **不照抄的东西**：DSH 社区里刷 star/评分的 KV 双轨、无 LLM「近无损」、纯确定性压缩插件，理念可以（工具结果用指针/引用、原文可查），但没有足够证据说明它们比语义交接更能保住约束和工程细节；不把 star 数当质量依据。
- **当前压缩提示词是英文**（`docs/compaction-guide.md` 与最终输出要求都是英文）；只要求摘要正文按对话主语言书写，verbatim 引文/工作规则/标识符保持原语言；中文对话的交接文档仍用中文。

### 开关（设置页）

**设置 →「对话整理」→「智能压缩」**，在「压缩引擎」卡中选择 **KT 交接压缩**（选回 **原生摘要** 即关闭接管）：

- 对应插件配置 `compactReplaceNative`（默认 **关**）；通过 DSH Settings 写入当前 profile 配置，**即时生效**，无需重启（首次安装/升级插件后仍需重启 DSH App 加载新代码）。
- **开启后**：DSH 的自动压缩（token 压力/模型切换）、上下文溢出恢复、手动 `/compact` 都仍由宿主原生引擎决定时机、保留近期尾部、surface replace 与锁；唯一变化是摘要请求改用本插件的**指南文档**生成结构化交接文档（替代原生固定提示词）。原生引擎的 `summarize()` 钩子被插件包装；关闭开关立即恢复原生 `summarize()`；禁用/卸载插件时还原。
- **关闭时**：完全走 DSH 原生压缩提示词，本插件不干预（手动 `/kt-rewind compact` 仍可单独使用）。
- **工程化优先：Agent 预设/工作规则逐字保留，人设娱乐内容不重点保留**：宿主 system prompt 本身不在被压缩范围内（每轮由宿主重新下发）；会话历史/开场上下文/旧交接文档里出现的 **agent 预设中会影响干活的指令**（职责边界、工具使用/权限/审批/安全规则、输出格式、技能强制规则）、`AGENTS.md`/`CLAUDE.md` 等项目规则、用户固定工作约束，逐字抄进第一节 `## Agent Preset & Working Rules (verbatim)`。**性别、年龄、外观、虚拟身世、灵魂/世界观、人际关系、口癖、娱乐性角色扮演设定不保留**（最多在不影响任务时一句话带过，绝不能挤掉工程信息）。手动 `/kt-rewind compact` 也会原样保留第一条真实用户消息之前的所有前导上下文。
- **用户点名必须保留的单独置顶**：摘要模型会按指南逐条语义检查压缩范围内的真实用户消息——凡用户明确强调、要求保留、禁止改动，或点名某个数字/文件路径/接口/结论的（如“这个很重要，别动”“一字不能改”“硬性要求”“原样保留”，不依赖固定关键词），都把用户原话和被点名的内容逐字写进第二节 `## User-Pinned Must-Keep Items (verbatim)`，标 `MUST KEEP — user-stated`；后续每次压缩继续原样带过去，不许概括或丢掉（如果用户后来明确改口，保留新要求并把旧项标注 superseded）。用户消息里有一行以 `必须保留：` / `必须保留:` / `MUST KEEP:` / `MUST-KEEP:` 开头时（允许行首空白和列表符号），引擎还会确定性地收集该消息原话兜底。长期固定要留的也可以写进 `compaction-preserve.md`。
- **工具调用过程尽量压缩**：指南要求不逐条复述工具调用、工具结果、日志或文件转储，只在 `## Tool Activity (compressed)` 里按目标写紧凑结论（工具名 → 目的 → 关键结果/路径/错误码/验证结论）；原始工具输出仍留在追加日志，可用 `kt_recall` 按序号/关键词回查。
- **旧工具输出老化（Alma issue 方案，`lib/tool-prune.mjs`）**：不只裁剪“送给摘要模型的输入”，还会真正清理留在当前上下文里的旧工具输出——这是你当时 issue 的核心（几百次小输出累积、压缩后保留区仍然很胀）。
  - **按轮次/预算清理**：以真实用户消息（`user/message` 且 `source.kind === 'user'`）为轮次边界；早于最新真实用户轮次的旧工具输出全部替换为占位符（不设总字符阈值、不受保留窗口保护），当前轮次只保留最近 **10 条**完整。
  - `pre-step` 清理以 `compactReplaceNative=true` 为前提；关闭时 `pre-step` 不改 surface。原生压缩后与手动 `/kt-rewind compact` 应用后也会执行清理。
  - 替换为一行占位符 `[tool output cleared to save context: N chars; original at 〔seq:S〕; use kt_recall to inspect]`（不设 600 字符下限，500 字小输出也会清；图片等非文本块保留，不拆工具调用配对）；已清过的占位符不会重复替换。
  - `tokenMeter` 缺失或异常时按字符数粗估 `shadowedTokenCount` 继续清理，不再静默跳过。
  - 走 DSH 的 shadow-price 协议：紧邻追加 `compaction/prune` 影子价格事件 + `tool/result` surface replace（`sourceEventSeqs:[原seq]`）；**原始事件一条不删、日志不改**，用户/助手消息不动，原文用 `kt_recall <seq>` 查。
  - 送入摘要/压缩模型的输入侧仍然做头 1200 + 尾 400 的裁剪，减少一次性大输出占用。
- **引擎级确定性兜底（语义归模型，确定性只认显式标记）**：`lib/preservation.mjs` 在原生接管和手动压缩两条路径上机械执行（只复制显式标记项和旧交接里的受保护两节；宿主 system/developer 消息不机械复制，由宿主每轮重发/指南按需保留）：
  - 自然语言强调由摘要模型按 `docs/compaction-guide.md` 语义判断并逐字写入，引擎不再用关键词正则猜语义；引擎只扫描被压缩范围内的真实用户消息，若其中有一行以 `必须保留：` / `必须保留:` / `MUST KEEP:` / `MUST-KEEP:` 开头（允许行首空白和可选列表符号），就把该用户消息原话逐字追加到交接文档的 `## User-Pinned Must-Keep Items (verbatim)`，标 `MUST KEEP — user-stated` 和来源（手动有 `〔seq:N〕`，原生按消息序号）；
  - 从旧交接文档/旧 `<compacted-summary>` 里原样搬运 `Agent Preset & Working Rules` 与 `User-Pinned Must-Keep Items` 两节；宿主 system head 不复制（它本来就不在压缩范围）；
  - 送进压缩模型前，把 `role=tool` 的工具结果文本裁成**开头 1200 + 结尾 400 字符**（超出部分标 `tool output trimmed for compaction input` 并注明可用 `kt_recall` 查原文）；手动 transcript 里的 `tool/result` 同样裁剪。只影响压缩模型的输入，不改会话/原始日志。
  - 保留附录总预算 **3000 字符**，优先最新工作规则/最新点名项；超出时截断并留 `kt_recall` / 原文位置提示，不会把摘要或压缩请求撑爆。
  - 去重只在对应受保护节内判断：模型把点名内容写进普通章节不算已保留，引擎仍会补进 `User-Pinned Must-Keep Items`；模型漏写部分条目也只补缺失项。
- **新增工程状态章节**：`## Workspace & Runtime State`（当前目录、分支、改动/未跟踪文件、运行服务/端口、环境约束；密钥只写名称/位置不抄值）与 `## Task Checklist, Verification & Next Step`（`[done]/[in progress]/[pending]` 清单、验证结果、当前工作与下一步）。
- **触发压缩的上下文占比（%）**：同一区块的数字输入框（`compactThresholdPercent`，默认空/0）。填 `1–99` 即由插件控制原生压缩的触发点，**用户自己填**（例如 40、50、67、10）；留空或 0 = 使用宿主原生阈值。
  - 实际触发阈值按宿主公式 `floor(min(窗口 × p%, 窗口 − 输出预留 − 12288))` 计算：插件把该引擎的 `headroomTokens` 调成安全余量 `12288`（比宿主默认 65536 小，不把阈值过早压低），同时把摘要输出上限 `maxTokens` 压到 `min(原值, 8192)`，给摘要调用留出「输出 ≤8192 + 指南/指令约 4096」的空间，避免调高百分比后摘要请求自己撑爆窗口。若填的值高于 `(窗口 − 输出预留 − 12288) / 窗口` 的安全上限，会先顶到上限（例如 128k 窗口、主请求预留 8k 时最高约 84%）。
  - 同时把保留尾部的比例降到 `min(原保留比例, p% / 2)`（例如填 10% → 保留最近约 5%），保证「保留 < 阈值」；所以填很小（如 10%）会压缩得很频繁。
  - 该设置**独立生效**，不要求打开上方「替代原生压缩」开关；打开时两者叠加（早触发 + 指南摘要）。修改保存后立即生效，无需重启。

### 把你想要保留的东西写进文档

新建并编辑（默认 `<dataDir>` = `~/.dsh/kt-rewind`，`DSH_HOME` 存在时为 `$DSH_HOME/kt-rewind`）：

```
~/.dsh/kt-rewind/compaction-preserve.md
```

- 写什么：你想让压缩器**必须原样保留**的内容 / 注意事项。纯文本或 Markdown 均可，例如：

  ```markdown
  - 始终保留：当前分支、未提交文件清单、正在跑的测试命令和最近一次失败输出。
  - 用户原话「先别改数据库」必须原样保留，不许概括掉。
  - 必须记住：接口版本 v2、超时 30 秒、配置文件 config/prod.yaml。
  ```

- 怎么生效：每次压缩时，插件把这份文件内容追加在内置指南 `docs/compaction-guide.md` 的末尾，作为 `## User-Defined Preservation Requirements (follow every item; overrides conflicting guidance above)` 交给压缩模型（中英文都可以写）；内置指南的英文规则/模板保持不变。文件不存在或为空时只用内置指南；每次压缩都会重新读取最新内容，改完即用，无需重启。它同时作用于「原生压缩接管」和手动 `/kt-rewind compact`。
- 注意事项：
  - 这里写的是给压缩模型的**保留要求/注意事项**，不是要原样回放的聊天记录；不要把密钥、口令、Token 写进去（内容会作为压缩请求的一部分发给当前默认模型）。
  - 想改整体压缩模板/字段规则，请改插件包里的 `docs/compaction-guide.md`（或复制一份自行构建），不要改 `compaction-preserve.md` 的结构——后者只是追加要求。
  - 指南约束的是模型输出；它不能突破模型上下文窗口，也不能替代宿主对超大工具结果的修剪（`dsh-compaction-tool-result-pruner`）或图片卸载。

### 手动命令（与开关独立）

- `/kt-rewind compact [重点]`：保留 system 与尾部约 `compactKeepTokens`（默认 20,000 token）原文（切点落在助手或用户消息边界，绝不拆开工具调用与结果，最近一次真实用户输入整轮保留）；与「替代原生压缩」共用同一摘要内核，按完整轮次组分批增量合并生成 6 节结构化进度摘要，并将**用户硬规则原话**（`compactRuleBudgetTokens` 预算内整条保留）与代码统计的文件/任务清单独立拼在文档中；旧消息归档（`archive` 记录 `kind: 'compact'`）后写入当前上下文，文档在聊天界面显示为可折叠卡片，`/kt-rewind undo` 可撤销。记录超单批预算（`compactSummaryBatchTokens`）时按完整轮次分批摘要合并，全程不从消息中间剪断。失败关闭：会话忙、轮次不足、摘要模型结束状态异常（error/aborted/max-tokens）、模型返回空、生成期间有新消息时，不修改会话。
- 证据按需取回：工具 `kt_recall`（参数 `seq` / `query` / `limit` 1–8）与命令 `/kt-rewind recall <seq|关键词>` 查本会话完整追加日志（含被压缩/回退隐藏的用户/助手消息、工具调用与结果），返回脱敏截断片段并标注是否在当前上下文。手动压缩会写 `〔seq:N〕` 引用；原生压缩模式下模型输入没有 seq 编号，指南要求它保留可检索的关键词/短语（路径、命令、错误码、数字、用户原话），`kt_recall` 按关键词同样能取回。
- 原生引擎接管依赖 `@deepseek-ai/dsh-compaction-basic` 的 `summarize()` 定制钩子（本插件验证宿主 0.3.0-rc.4；不支持时不会破坏原生压缩，会自动回退）；压缩模型失败时插件记录警告并回退原生摘要。

### 基准测试：长上下文主动压缩

![长上下文主动压缩基准测试](assets/compaction-benchmark-subq.png)

测试环境：SubQ Savant 1.4 Free（上下文窗口 4,194,304 token），Node.js 多模块项目开发与数据核对负载，`engineer` 与 `squad` 预设连续执行多工具任务，并在累计 token 达到 50M 量级关口时触发 `/kt-rewind compact` 主动压缩（累计口径为各次模型请求的 `inputTokens + cacheReadTokens` 之和）。

| 指标 | 工程师模式（`engineer`） | 小队模式（`squad`） |
|---|---:|---:|
| 累计处理 token（输入 + KV 缓存前缀） | 142.25M | 183.94M |
| 模型请求次数 / 工具调用次数 | 620 / 628 | 779 / 772 |
| 交接压缩次数 | 4 | 5 |
| 单请求上下文（均值 / P95 / 峰值） | 22.94 万 / 35.72 万 / 37.37 万 | 23.61 万 / 35.73 万 / 37.72 万 |
| 系统提示词与核心规则保留率 | 100% | 100% |

工具裁剪与交接压缩协同下，长时间多工具运行的单请求上下文保持稳定区间（峰值约为模型窗口的 9%）；多轮交接压缩后系统提示词与核心工作规则持续保留（初始规则随交接文档传递），后续开发任务正常执行。

## 上下文守护（Context Guard）

把全局 MCP（`dsh-mcp-client`）收编为按对话按需挂载：会话内没有相关需求时不把全部工具塞进上下文，命中触发词或模型调用 `kt_load_mcp_tools` 时再加载，闲置后卸载。

- **三态**：`auto`（命中触发词或显式加载时自动挂载）、`keep`（保持全局常驻，不接管）、`ask`（达到 `minTools` 门槛时在界面弹非阻塞确认横幅，由用户选择按需加载或保持全局）。
- **触发词**：按词边界匹配，避免短词命中无关文本。
- **状态条与「关闭」**：状态条显示收编的 MCP 及加载状态，提供「关闭」按钮；关闭只隐藏状态条，不卸载已加载工具。所有状态（`connected` / `loading` / `error`）的关闭记录按 `sessionId` 存 `localStorage` 的 `kt-rewind:cg-dismissed:<sessionId>`，按 `${serverName}:${status}` 区分，刷新后保持；状态变化时自动清理失效记录，兼容并迁移旧的 `kt-rewind:cg-connected:<sessionId>` 键。
- **已知限制**：只管理通过 `dsh-mcp-client` 挂载的全局 MCP 工具；Figma 走官方 MCP 时保留兼容处理；工具列表/连接状态以本次会话的 `contextGuardGet` 快照为准，跨会话不共享挂载状态。

## 配置（插件 Config）

`enabled`、`confirmVia`（auto/userQuestions/approval）、`maxArchives`、`maxArchiveBytes`、`dataDir`、`handoffEnabled`、`handoffMaxBytes`（默认 16KB）、`handoffAutoOpen`、`handoffPrebuild`（默认 false，回合结束后台预写交接底稿）、`handoffDialogPrebuild`（默认 false，设置页可勾选：打开交接弹窗时预写底稿）、`goCliPath`、`squadModeEnabled`（默认 true：注入 squad 小队模式预设与队长执行门禁）、`directorRecoveryEnabled`（默认 true：导演模式现场恢复卡）、`compactReplaceNative`（默认 false）、`compactThresholdPercent`（默认 0 = 宿主原生；1–99 自填百分比），以及整理策略的首次默认值 `tidyArchiveAfterDays` / `tidyDeleteAfterDays` / `tidyTrashRetentionDays` / `tidyAutoArchive` / `tidyAutoDelete` / `tidyCheckIntervalMinutes`。

> 整理策略首次从上述配置取默认，之后以 `<dataDir>/tidy/state.json`（设置页保存）为准；交接两个开关实时读取配置。

## 数据落点（默认 `<dataDir>` = `~/.dsh/kt-rewind`；`DSH_HOME` 存在时是 `$DSH_HOME/kt-rewind`）

- `archive/index.json`、`archive/<sessionId>/<id>.json.zst`：回退归档（撤销用）。
- `tidy/state.json`：整理状态（全局策略 + 工作区覆盖 + 保护标记）。
- `tidy/audit.jsonl`：整理审计（追加 JSONL）。
- `tidy/trash-titles-cache.json`：回收站标题持久缓存（按会话文件 mtime/size 校验，失效重取）。
- `trash/<trashId>/manifest.json` + `session/`：回收站（原会话目录整目录移入）。
- `bin/kt-rewind-vacuum`：可选 Go 加速/离线 CLI 放置位置。
- `context-guard.json`：Context Guard 配置（各 MCP 的模式、触发词、`minTools` 等）。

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
