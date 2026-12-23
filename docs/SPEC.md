# SPEC · dsh-kt-rewind（KT Rewind）

> 状态：M1–M3 PoC 已验收（2026-12-21）；老对话整理 + 对话交接已对齐（2026-12-22）

## 问题陈述

DSH 会话跑偏、说错话、或需要撤回/重发某条消息时，目前没有纯插件的「原地回退对话」能力：

- 现有社区回退插件要么新开 fork 子会话（原会话不变，不是原地回退），要么连带恢复工作区文件 / git / config（会动不该动的文件）。
- DSH 官方会话日志严格只追加；surface `replace` 只把消息从模型可见上下文移除，用户界面 transcript 仍显示旧消息。
- 用户需要：只针对对话消息的原地回退 / 删除 / 撤回重发，模型上下文真正清掉被回退部分，界面干净，不改官方核心，DSH 升级后仍可用或安全降级。

## 解决方案

一个纯插件 **dsh-kt-rewind（KT Rewind）**：

- 每条用户消息发送前自动记录检查点（小记录，不复制消息）。
- 通过 `/kt-rewind` 命令或消息行入口，在同一会话内用官方 surface `replace` 原语把目标区间从模型可见上下文移除；界面隐藏被回退消息并显示「已回退到此处」分隔提示；日志只追加不删。
- 回退前把将被遮蔽的事件归档进插件存储，支持 `/kt-rewind undo` 把归档事件重新追加回会话。
- 支持删除单条消息、撤回并重发。
- 提供兼容性自检命令与版本范围声明，升级后能力不匹配时明确停用、不改坏会话。
- 可选附一个离线 Go CLI（vacuum），在会话关闭后物理截掉被遮蔽的日志尾部。

## 用户故事

1. 作为 DSH 用户，我希望每条用户消息发送前自动生成一个检查点，这样任意一条消息都能被回退或删除，而不必手动记检查点。
2. 作为 DSH 用户，我希望执行 `/kt-rewind` 能列出当前会话的检查点（短号、时间、对应消息摘要），以便选择回退目标。
3. 作为 DSH 用户，我希望执行 `/kt-rewind <short>` 能原地回退到该检查点，会话不新开、不 fork。
4. 作为 DSH 用户，我希望回退后模型上下文窗口里不再包含被回退的消息，后续请求不会带上它们。
5. 作为 DSH 用户，我希望回退在刷新页面或重启 DSH 后依然生效。
6. 作为 DSH 用户，我希望回退前看到确认信息（将影响多少条消息、区间），确认后才执行。
7. 作为 DSH 用户，我希望回退前自动归档被遮蔽内容，并能用 `/kt-rewind undo` 一键撤销上一次回退。
8. 作为 DSH 用户，我希望撤销后归档的消息重新回到模型上下文和界面里，显示在回退标记之后。
9. 作为 DSH 用户，我希望在任意一条用户消息或 assistant 消息上看到「删除单条」入口；删除只遮蔽目标消息（连同它的工具调用/结果组），后续消息保留。
10. 作为 DSH 用户，我希望在用户消息上看到「撤回并重发」入口；执行后该轮从上下文移除，原文回填到输入框，由我编辑后自己按发送，不自动发送。
11. 作为 DSH 用户，我希望消息行有「回退到此」入口：保留选中的这条消息及其之前的对话，只移除它之后的对话。
12. 作为 DSH 用户，我希望被回退/删除的消息在界面上隐藏，只留一条「已回退到此处」分隔提示。
13. 作为 DSH 用户，我希望会话正在生成或执行工具调用时不能回退（按钮禁用、命令拒绝），只在会话空闲时允许。
14. 作为 DSH 用户，我希望这个插件只处理对话消息，绝不修改工作区文件、git 状态、config 设置，也不做 fork。
15. 作为 DSH 用户，我希望插件不修改官方 app.asar，不依赖私有结构，DSH 升级后仍可用；核心 API 不匹配时明确报错并停用，而不是弄坏会话。
16. 作为 DSH 用户，我希望有一个兼容性自检命令和测试矩阵，每次 DSH 升级后能确认插件可用。
17. 作为 DSH 用户，我希望归档占用有上限（默认保留最近 20 次回退或总量 200MB，可配置），并能手动清空。
18. 作为 DSH 用户，我希望离线 vacuum CLI 只在会话关闭/DSH 退出后执行，先备份、原子重写；检测到会话仍被占用就拒绝。
19. 作为 DSH 用户，我希望插件以 macOS 为先验收，但代码兼容 Windows/Linux。
20. 作为 DSH 用户，我希望日志永远只追加不删，被遮蔽的历史在磁盘上仍可审计（除非我主动跑 vacuum）。
21. 作为 DSH 用户，我希望插件名、命令名带 kt：包名 `dsh-kt-rewind`、显示名 KT Rewind、命令 `/kt-rewind`、存储域 `kt-rewind`。
22. 作为 DSH 用户，我希望删除/回退/撤回的操作记录有明确反馈（成功、被拒绝原因、受影响条数）。
23. 作为 DSH 用户，我希望撤销只能恢复最近一次回退（或按归档条目选择），归档被上限清理后对应撤销不可用并明确提示。
24. 作为 DSH 用户，我希望插件可以独立安装到任意 DSH profile，不与官方功能冲突，也不要求同时安装其他回退插件。

## 实现决策

**插件形态与命名**
- 以 `dsh-checkpoint-rewind` 为起点 fork 出插件包，剥离工作区快照（git / copy provider）、config 恢复、fork 重放相关能力，只保留会话检查点、存储领域、session projection、面板/设置骨架。
- 包名 `dsh-kt-rewind`，显示名 KT Rewind，命令 `/kt-rewind`，存储域 `kt-rewind`。
- 保留 Apache-2.0 许可证与 NOTICE 义务。

**检查点与快照**
- 检查点是一条小记录：id、每会话有界短号、sessionId、事件游标 seq、时间、kind（当前自动记录为 'auto'）、preview（用户消息前 ~80 字）；回退边界由 surface 规划即时推导，不存消息副本。存储域使用 per-record 布局（每条检查点一个文件，旧单文件布局自动迁移）。
- 不复制消息副本；会话日志只追加，seq 前缀始终有效。
- 每条用户消息发送前自动生成一条检查点；命令入口也支持手动列出与寻址。

**回退**
- 使用官方 surface `replace` 原语：追加一个 `user/message` 事件，带 `surfaceOp: { op: 'replace', startSeq, endSeq }` 遮蔽目标区间；不物理删事件。
- 永远不遮蔽 surface 节点 0（system prompt）。
- 模型可见历史由 `deriveMessages()` 从 surface 派生，被替换节点不再进入模型上下文。
- 仅在会话空闲（轮次之间、无进行中生成/工具调用）时允许执行。
- 执行前弹确认：命令与整理操作展示受影响数量/字节与区间；消息行动作展示原文预览与消息序号，完成后提示实际影响条数。

**删除单条 / 删除整轮 / 撤回重发**
- 删除单条：只替换目标消息节点（含其工具调用/结果组），后续消息保留。
- 删除整轮：从目标用户消息起，到下一个真实用户消息（或 surface 末尾）之前的全部 surface 节点（用户消息 + 助手回复 + 工具调用/结果），后续轮次保留。会话日志只追加不删。
- 撤回重发：只允许最后一条真实用户消息（后面还有用户消息时按钮不显示，host 也拒绝并提示改用「删除整轮」）；移除后原文回填输入框，用户编辑后手动发送，不自动发送。
- 回退语义：命令 `/kt-rewind <短号>` 回退到该检查点对应的用户消息**之前**（移除该消息及其之后）；消息行「回退到此」**保留选中的那条消息**（用户或助手），只移除它之后的节点。
- 四者与回退共用同一套替换、归档、空闲检查、投影隐藏与降级机制；消息行动作顺序：最后一条用户消息为「撤回重发 / 删除整轮 / 删除单条 / 回退到此」，其余用户消息为「删除整轮 / 删除单条 / 回退到此」，助手消息为「删除单条 / 回退到此」；按钮只显示图标，悬停/聚焦显示中文提示。

**对话交接目标选项（0.2.0）**
- 交接弹窗调 `handoffOptions(sessionId)` 取可选 agent 预设、模型目录（含 reasoning efforts/defaultEffort）、来源会话当前选择（预设/provider/model/reasoningEffort/teamEnabled）与团队协作可用性，并用当前选择预填。
- `handoffSessionWithOptions(sessionId, focus, optionsJson)` 与默认 `handoffSession`/工具/命令：未显式给的选项从来源当前选择带入；新会话按选择预设 `sessionController.create` → `selectModel`（先 `llm.resolveCallConfig` 校验，失败不创建/不发消息）→ `agentTeams.setEnabled`（按 teamEnabled 显式设 true/false）→ rename → prompt。显式预设/模型不可用返回错误；继承的旧预设失效才回退默认并 warning。
- 交接摘要只取当前 surface 事件（`currentSurfaceSeqs` 折叠 surfaceOp，被隐藏消息不复活）；旧交接规则与用户点名项按语义判断保留、显式 `必须保留：` / `MUST KEEP:` 行首标记确定性兜底，并补在最前；模型 finish 为 error/aborted/max-tokens 时拒绝（即使已有部分文字）。

**上下文压缩（压缩交接文档 / 替代原生压缩，0.2.0）**
- 调研依据：ACON（arXiv:2510.00615）的独立压缩指南文档；SCH（arXiv:2611.24357）的状态–证据分离与按需证据恢复；DSH 原生 `dsh-compaction-basic` 的固定交接摘要提示词作为对照。完整 SCH（逐轮稀疏状态增量、确定性控制器）不在本期范围。
- **设置开关 `compactReplaceNative`**（默认关；DSH Settings 持久化，volatile 即时生效；设置页「对话整理 → 上下文压缩」勾选）：打开后插件包装宿主 `dsh-compaction-basic` 的 `summarize()` 定制钩子（通过 Cordis registry 枚举各隔离作用域中的压缩引擎实例），不改宿主文件、不替换压缩引擎；自动压缩（压力/模型切换）、溢出恢复、`/compact` 仍由原生引擎决定时机/保留/锁/surface replace，但摘要改用本插件指南文档（路由对齐宿主：最近助手回答路由 → 最新请求头 → agent options → 默认模型，并应用 `modelPolicies` 的 summarization/maxTokens 覆盖）；关闭时原样调用原生 `summarize()`，禁用/卸载插件时还原。插件加载后短暂补捞晚注册的引擎。
- **触发阈值百分比 `compactThresholdPercent`**（默认 0=不控制；1–99 整数，用户自填）：设置页同区块数字输入框。>0 时插件把各压缩引擎实例的 `config` 包装为动态 getter（原配置冻结不动），返回调整副本：`thresholdRatio=p/100`、`headroomTokens=12288`（安全余量，防止摘要调用自身超出窗口）、`maxTokens=min(原值,8192)`、`retainRatio=min(原 retainRatio, p/200)` 并去掉绝对 `retainTokens`，`modelPolicies` 逐项同样覆盖；触发阈值按宿主公式 `floor(min(W×p%, W−输出预留−12288))`，保留尾部低于阈值；超过安全上限时封顶。填 0/留空或插件卸载返回/恢复原配置。独立于 `compactReplaceNative`，保存即生效。
- **引擎级确定性保留（`lib/preservation.mjs`）**：原生接管与手动压缩共用，采用「模型语义判断 + 显式标记确定性兜底」分层——① 自然语言里的强调（“这个很重要，别动”“一字不能改”“硬性要求”“原样保留”等）不再用关键词正则分类，由压缩模型按 `docs/compaction-guide.md` 逐条语义检查压缩范围内真实用户消息并逐字写入 `## User-Pinned Must-Keep Items (verbatim)`；引擎只认显式标记：真实用户消息中有一行以 `必须保留：` / `必须保留:` / `MUST KEEP:` / `MUST-KEEP:` 开头（允许行首空白和可选列表符号）时，`hasExplicitKeepMarker` 命中并把该消息原话逐字追加为 `## User-Pinned Must-Keep Items (verbatim)`，标 `MUST KEEP — user-stated` 与来源（手动 `〔seq:N〕`，原生 `message #N`；单条上限 6000 字符并注明原文位置）；② 从旧交接文档/旧 `<compacted-summary>` 原样搬运 `Agent Preset & Working Rules` 与 `User-Pinned Must-Keep Items` 两节；宿主首个 system head 不复制（不在压缩范围）；③ 送入压缩模型前将 `role=tool` 文本与手动 transcript 的 `tool/result` 裁成头 1200 + 尾 400 字符并带 `kt_recall` 提示（仅压缩输入，原消息/日志不变）。附录总预算 3000 字符，优先最新规则/点名项，超出截断并留检索提示；去重只在对应受保护节内判断（模型放错章节或漏写部分条目时由引擎补进正确章节）。附录机械追加到模型摘要之后（模型漏写也会保留）。
- **指南语言与保留优先级**：内置指南 `docs/compaction-guide.md` 与最终输出要求为英文；摘要正文按对话主语言书写，verbatim 引文/规则/标识符保持原语言。工程化优先顺序：① `Agent Preset & Working Rules (verbatim)` 只逐字保留影响干活的 agent 预设/system/developer 指令、工具/权限/审批/安全/输出规则、AGENTS.md/CLAUDE.md 等项目规则、技能强制规则、用户固定工作约束；性别、年龄、外观、虚拟身世、灵魂/世界观、人际关系、口癖、娱乐性角色扮演设定等非工程人设内容明确省略或最多一句带过（宿主 system prompt 不在压缩范围，由宿主每轮重发）。② `User-Pinned Must-Keep Items (verbatim)`：摘要模型逐条语义检查真实用户消息，凡用户明确强调、要求保留、禁止改动或点名数字/文件路径/接口/结论的，把原话与被点名内容逐字记入并标 `MUST KEEP — user-stated`，不依赖固定关键词；带显式 `必须保留：`/`MUST KEEP:` 行首标记的消息同时由引擎确定性收集兜底。跨多次压缩原样携带，用户明确改口则保留新要求并把旧项标 superseded。③ 其余：`User Messages & Feedback`（所有真实用户消息/反馈/最新请求原文）、`Key Technical Concepts & Decisions`、`Files, Code & Artifacts`、`Workspace & Runtime State`（cwd/分支/改动文件/运行服务，密钥仅名称位置）、`Errors, Fixes & Failed Attempts`、`Tool Activity (compressed)`（工具→目的→关键结果，不抄原始输出/日志）、`Task Checklist, Verification & Next Step`、`Open Questions & Risks`、`Evidence Index`。参考 Claude Code 9 节摘要、Codex CLI 保留用户消息并重新下发指令/AGENTS.md、Gemini CLI 结构化文件/计划状态、Cline 任务清单、OpenCode 旧工具输出优先清理、Alma issue/0.4.1551 的旧工具输出清理等公开做法；不照抄 star 驱动的 KV/无 LLM 压缩。
- **压缩指南与用户保留要求**：包内 `docs/compaction-guide.md` 是默认规则/模板；可选 `<dataDir>/compaction-preserve.md`（默认 `~/.dsh/kt-rewind/compaction-preserve.md`）每次压缩时读取并追加为 `## User-Defined Preservation Requirements (follow every item; overrides conflicting guidance above)`。用户把想保留的内容/注意事项写在此文件；两种压缩路径共用。原生压缩输入没有 seq 编号时，指南要求保留可检索关键词/短语供 `kt_recall` 查询。
- **旧工具输出清理（`lib/tool-prune.mjs`）**：参考用户给 Alma 提的 issue（根因：调用次数 × 每份输出完整留痕；思路：旧输出降级为引用）与 Alma 0.4.1551 的原生实现。① 触发：以真实用户消息（`user/message` 且 `source.kind === 'user'`）为轮次边界；`pre-step` 清理仅在 `compactReplaceNative` 打开时执行，原生压缩成功后（`compactRegion`/`compactNow`）与手动 `/kt-rewind compact` 应用后也各执行一次；关闭 `compactReplaceNative` 时 `pre-step` 不改 surface。② 规则：早于最新真实用户轮的旧 `tool/result` 全部清理；当前轮只保留最近 10 条（`TOOL_OUTPUT_PRUNE_KEEP_RECENT`）完整，更早的同样清理；替换后更短就替换为 `[tool output cleared to save context: N chars; original at 〔seq:S〕; use kt_recall to inspect]`，已清过的占位符跳过；非文本块（图片等）保留，只处理 role=tool 的 tool/result，不动用户/助手消息与工具配对。③ 写入：先追加 `compaction/prune` 影子价格事件（`shadowedRange/shadowedSeqs/shadowedTokenCount`，优先 `tokenMeter.estimateMessage(original)`，缺失/异常时按 `ceil(chars/4)` 粗估继续），紧邻 `tool/result` surface replace（`surfaceOp:{op:'replace',startSeq:seq,endSeq:seq}`、`sourceEventSeqs:[seq]`），遵循宿主影子价格协议；原事件/日志不删除。仅 session API 缺失时安全跳过。
- **手动 `/kt-rewind compact [重点]`**：空闲时保留 system 与最近 2 个真实用户轮次的消息原文（保留轮里早于最新轮的旧 `tool/result` 仍会被清理成占位符），压缩更早的连续区间（含旧压缩交接文档、不切开工具调用/结果组）；默认模型输出结构化交接文档；旧消息先归档（记录 `kind:'compact'`）再用官方 surface `replace` 写入文档（`source.kind='plugin:kt-rewind-compact'`，客户端注册自定义会话节点以可折叠卡片显示文档）；`/kt-rewind undo` 撤销时先重放归档原文，再把当前交接文档替换为「已撤销压缩」标记并移出上下文。失败关闭：会话忙、轮次不足、模型结束状态异常（error/aborted/max-tokens，即使已有部分文字）、空返回、送入压缩模型的记录（用户/助手原文不截断，工具结果按头 1200 + 尾 400 裁剪后）超过 60000 字符、生成期间新消息都拒绝且不修改会话。
- **证据按需取回**：工具 `kt_recall`（`seq`/`query`/`limit`）与命令 `/kt-rewind recall <seq|关键词>` 查本会话完整追加日志（含回退/压缩隐藏的消息、工具调用与结果），返回脱敏截断片段并标注是否在当前上下文。
- 原生压缩接管的前置条件不满足（引擎/LLM/指南不可用）或模型调用失败（非取消）时记录警告并回退原生摘要；取消则抛出。

**界面**
- 消息级入口用官方槽位：`conversation.chat.user-actions`、`conversation.chat.assistant-actions`（拿到 `messageId`，动作经 `ctx.remote` 调宿主）。
- 「已回退到此处」分隔提示：注册自定义会话节点 Definition + keyed 渲染器，锚定 replace 事件（参照官方 `inherited-history` 分隔条先例）。
- 隐藏被遮蔽的旧消息行：官方无过滤/包装钩子，transcript 故意只读 append 事件，刷新/重拉无效。候选方案见「补充说明 · 未决项」。

**撤销与归档**
- 回退前把将被遮蔽区间的事件归档为压缩 blob 存入插件存储；检查点记录格式不变。
- `/kt-rewind undo` 把归档事件重新追加回会话（模型重新可见，界面显示在回退标记之后）；不是时光倒流抹掉回退痕迹。官方 `session.append` 能否原样重放归档事件由 PoC 验证。
- 归档保留上限：默认最近 20 次回退或总量 200MB（可配置），超限从最旧清理；支持手动清空；归档被清理后对应撤销不可用并提示。

**离线 vacuum（可选）**
- 独立 Go CLI，子命令 `vacuum <session-id>`，仅在会话关闭 / DSH 退出后手动执行。
- 读取多帧 zstd 会话日志、流式解析 JSONL、保留前缀、原子重写、默认先备份、写完校验；检测到会话仍被占用/进程在跑就拒绝。
- 不在主流程内，不修改官方 app 文件。

**兼容与升级**
- 声明支持的 DSH 版本范围（当前白名单仅 0.3.0-rc.4）；加载期读取宿主版本，不在白名单则记录警告并停用；版本不可读时按服务注入与调用期能力探测兜底，缺 API 明确报错或降级，绝不改坏会话。
- 提供兼容性自检命令（`/kt-rewind selfcheck`）与测试矩阵（`docs/TEST-MATRIX.md`）；每次 DSH 升级后运行确认可用。
- 不依赖私有结构；客户端隐藏若依赖 DOM 属性，需自检并在失效时降级。

**Go 边界**
- 在线路径（记游标、算边界、追加事件、时间线、消息级操作）全部 JS，毫秒级。
- Go 只做离线日志引擎：多帧 zstd 解压、JSONL 流式解析、截断重写、归档压缩、校验。Node 内置 zstd 实测读不了多帧会话文件。
- 先 macOS，后续交叉编译 Windows/Linux。

## 测试决策

- 以当前插件的自动化测试为基线：`plugin` 单测（`npm test`）、真实组装集成（`npm run test:integration`）、客户端（`node --test client/*.test.mjs`）、Go（`cd vacuum && go test ./...`）；真实界面验收记录在 `docs/TEST-PROFILE.md`，升级矩阵在 `docs/TEST-MATRIX.md`。
- 新逻辑先写失败测试再实现；好测试只验证外部行为，不测私有实现细节。
- 测试缝：截断规划纯函数（输入事件数组 + surface，输出替换区间/事件）、检查点记录存储、归档读写、命令处理器（复用底座的 Cordis + SessionStore 组装测试方式）、兼容自检。
- PoC 验收（独立测试 profile，不碰 desktop profile）：
  1. 真实会话至少 3 轮消息 + 1 条工具调用，执行 `/kt-rewind` 回到第 2 条消息前；
  2. `deriveMessages()` 不再含被回退消息，下一轮请求正常，模型无法复述被回退消息里的暗号；
  3. 界面被回退消息隐藏，出现「已回退到此处」分隔线；
  4. 事件只追加不删，刷新/重启会话后回退仍生效；
  5. `/kt-rewind undo` 把归档事件重新追加回来，模型重新可见；
  6. 生成中拒绝执行；
  7. 兼容自检命令通过。

## 范围之外

- 工作区文件快照与恢复、git 快照、config 恢复、fork 子会话重放。
- 修改官方 app.asar / DSH 核心（不在线物理截断日志）。
- 跨会话 / 跨项目回退、云同步、多分支对话树、多人协作、把回退记录写进 git 提交。
- 在线物理删除磁盘日志（离线 vacuum 是可选补充，不是主流程）。

## 补充说明

**环境事实（2026-12-21 实测）**
- DSH 0.3.0-rc.4 desktop profile；Node 24.11.1；Go 1.25.3；Rust 1.94.1。
- 本机最大真实会话：压缩 20.15MB → 解压 56.2MB 文本 / 9300 事件；Node 解析 135ms，全量保留对象 RSS 423MB。
- Node 内置 zstd 读不了多帧会话文件（`Unknown frame descriptor`）；系统 `zstd` CLI 0.16s 读完。
- 官方会话持久化只追加（append/read/flush/close），无 truncate/delete；官方 compaction 也隐藏不删。

**客户端调研摘要**
- 可做：消息级动作槽位、自定义分隔条节点、follow 流实时收到 replace 事件。
- 不可做：官方无消息过滤/包装钩子，transcript 只读 append 事件，隐藏旧行只能 DOM/CSS 或另开自定义视图。
- 消息行 DOM 属性 `data-chat-node-key` 可被样式选择器命中；副作用是 turn-process 分组/导航/统计仍含旧节点。

**已决项**
- 界面隐藏方式（Q36）：选 A —— DOM/CSS 隐藏旧行 + 自检降级（失效时退到灰显标记）。

**里程碑**
- M0 文档对齐（本文件 + ADR + GLOSSARY）——完成。
- M1 PoC：官方原语原地回退链路 + 归档/撤销 + 空闲检查 + 自检（独立测试 profile 验收）。
- M2 消息级入口（删除单条 / 撤回重发 / 回退到此）+ 界面隐藏与分隔线。
- M3 离线 vacuum Go CLI。
- M4 兼容自检命令、测试矩阵、打包与文档。


## 老对话整理（对齐 2026-12-21 · Q37–Q45）

### 问题

老工作区积累大量会话（本机 kTool 工作区 925 个 / 854MB，其中 639 个超过 30 天未动）。DSH 自带官方归档（隐藏不删日志、可恢复），但没有按龄批量整理、删除或回收站；用户需要可控地决定对话何时归档、何时可删。

### 方案

并入 `dsh-kt-rewind` 同包（新命令前缀 `/kt-rewind tidy`），规则引擎只调用官方 `workspaceRegistry.archiveSession / unarchiveSession`；删除 = 把会话目录移入插件回收站（`<dataDir>/trash/`），默认保留 7 天可恢复。「保留 N 天后清理」只在 `autoDelete` 为 `true` 时自动清理，且受工作区覆盖控制（工作区策略优先于全局）；`autoDelete` 关闭时不自动清理，仅可手动永久删除/清空。批量扫描 / 大小统计 / 回收站过期清理 / 物理删除优先走 Go CLI `kt-rewind-vacuum tidy-*` 子命令（JS 侧提供等价兜底）。

### 已定决策（Q37–Q45）

- Q37：并进 KT Rewind 同包；命令 `/kt-rewind tidy …`。
- Q38：归档直接用 DSH 官方归档，不自造隐藏列表。
- Q39：删除用插件回收站（默认保留 7 天，可恢复）；运行中/打开的会话拒绝删除。
- Q40：「老」= 最后活动时间（会话文件 mtime）超过 N 天；排除置顶、当前打开/存活、保护标记、最近 N 天内的会话。
- Q41：手动（预览 → 确认 → 执行）+ 可选自动检查（启动后 + 定时）；自动归档默认开，自动删除默认关且必须用户显式打开；任何手动删除都要先预览。
- Q42：全局默认 + 每工作区覆盖 + 单会话保护标记。
- Q43：设置页新增「对话整理」标签页（策略 + 待处理预览 + 回收站 + 审计）；会话右键菜单加「保护 / 立即归档 / 移入回收站」；侧栏「展开其余」旁入口（C）暂不做。
- Q44：删除护栏——二次确认（数量 + 总大小）、只处理空闲会话、默认软删进回收站、置顶/当前/保护永不删、每次执行写审计记录。
- Q45：批量扫描、大小统计、回收站过期清理、物理删除走 Go 子命令；在线命令与 UI 仍 JS。

### 用户故事

1. 作为用户，我在设置页「对话整理」能看到当前策略、待归档/待删除预览（条数与总大小）、回收站与审计记录。
2. 作为用户，我可以改全局策略（归档龄、删除龄、回收站保留天数、自动检查间隔、自动归档/删除开关），也能按工作区覆盖。
3. 作为用户，我在会话右键菜单能标记保护/取消保护、立即归档、移入回收站；受保护/置顶/当前会话不会被删除。
4. 作为用户，我删对话时先看到确认（数量、总大小、可恢复），删除只进回收站，可一键恢复。
5. 作为用户，回收站条目在 `autoDelete` 开启且按生效策略（工作区覆盖优先）到期后自动清理，或由我手动永久删除/清空；每次操作留审计记录。
6. 作为用户，自动归档默认开启但自动删除默认关闭；打开自动删后也只移入回收站。
7. 作为用户，归档/取消归档立即同步到侧栏（官方归档机制）。

### 实现决策

- 策略状态存 `<dataDir>/tidy/state.json`（version 1）：`{ global: Policy, workspaces: { [workspaceId]: Partial<Policy> }, protectedSessionIds, updatedAt }`；`Policy = { archiveAfterDays, deleteAfterDays, trashRetentionDays, autoArchive, autoDelete, checkIntervalMinutes }`。首次由 Config 的 tidy* 字段作默认值。
- 审计追加 JSONL：`<dataDir>/tidy/audit.jsonl`（action、actor、时间、涉及会话/回收站 id、条数、总字节、跳过原因）。
- 回收站布局：`<dataDir>/trash/<trashId>/manifest.json` + `<trashId>/session/`（原会话目录）。清单记录 sessionId、原标题、workspaceId、原绝对路径、字节数、trashedAt、来源。删除确认文案按生效策略（工作区覆盖优先）生成：`autoDelete` 开启时说明保留 N 天后自动清理，关闭时明确显示「不会自动清理」。
- 归档候选：未归档且 `idleDays ≥ archiveAfterDays`；删除候选：已归档且 `idleDays ≥ deleteAfterDays`；两者都排除 live（宿主 `ctx.sessions.get` 命中）、置顶、保护、传入的当前会话、`formatStatus === 'migration-required'`。
- 手动右键「立即归档」：live / 置顶 / 已归档拒绝；「移入回收站」：live / 置顶 / 保护拒绝。
- 会话目录路径取自 `sessionPersistence.list()` 的 `location.path`（`dirname` 即会话目录），不按目录名猜 id；移动/恢复前校验路径在会话根下且非符号链接。
- 自动检查：插件挂载后延迟执行一次，此后按 `checkIntervalMinutes` 定时；执行归档候选（autoArchive）与回收站过期清理（仅 `autoDelete` 为 `true` 且按工作区覆盖后的生效策略）；失败只记日志不抛。
- Go CLI 增加 `tidy-scan <sessions-root> [--json]` 与 `tidy-purge-trash --trash-dir DIR (--older-than-days N | --trash-id ID...) [--dry-run] [--json]`；插件在配置 `goCliPath` / `KT_REWIND_VACUUM_BIN` / `<dataDir>/bin/kt-rewind-vacuum` 找到二进制时优先调用，否则用 JS 等价实现并在结果中标注。

### 测试决策

- 纯函数：策略归一化/合并、planTidy（候选、排除、门槛）、回收站过期计划、审计/清单形状。
- IO：真实临时目录测试会话目录移动→回收站→恢复→物理清理；路径越界/符号链接拒绝；live/置顶/保护/当前会话拒绝。
- Go：tidy-scan 与 tidy-purge-trash 的临时目录测试（含 dry-run、未知/损坏 manifest 忽略但不删除、符号链接跳过）。
- Remote/命令：用 fake workspaceRegistry/sessionPersistence 验证预览、批量归档/软删、右键单操作与确认门；确认显示数量与字节。
- 真实 profile：创建旧时间戳的测试会话 → 预览 → 确认归档/移入回收站 → 恢复 → 清理。

## 对话交接（对齐 2026-12-22 · Q46–Q52）

### 问题

上下文变长或要换会话继续时，用户得手工让模型写 handoff、复制交接文档、新建对话、粘进去，人工搬运成本高。需要让 LLM 直接发起一个带交接的新对话，或右键任意对话选择「交接」自动生成并进入新会话。

### 已定决策（Q46–Q52）

- Q46：同包 KT Rewind 新增交接模块 + `/kt-handoff [下一段重点]` 命令（同一入口也挂在 `/kt-rewind handoff [下一段重点]` 子命令下）。
- Q47：注册工具 `kt_handoff`，参数 `handoff`（交接正文）、`task`（可选，下一步任务）、`title`（可选）；至少一个非空。在**当前会话同一 workspace** 创建普通新会话，把交接正文 + task 作为首条用户消息自动发送，首条消息的 `## 交接` 开头固定带 `来源会话 ID：<来源 session id>`（截断时保留），返回新 `sessionId` 与标题。不走确认门（设置 `handoffEnabled` 可关）。
- Q48：右键会话菜单「交接…」→ 小弹框（可选填「下一段重点」）→ 宿主用默认模型把来源会话压成交接摘要（按 `/handoff` 规范）→ 新建同 workspace 会话 → 自动发送首条消息 → 界面跳到新会话；摘要模型失败时降级为最近对话节选并提示。
- Q49：新会话首条消息作为用户消息自动发送并开始首轮。
- Q50：LLM 发起/命令发起后自动把 GUI 切到新会话（旧会话当轮继续跑完；设置 `handoffAutoOpen` 可关）；右键路径由客户端直接跳转。
- Q51：工作区沿用来源会话 workspace（无则 cwd、再否则默认）；agentPreset 沿用来源；标题默认 `交接 · <原标题>`（原标题空则 `交接 · <时间>`）；模型走默认选择，不再让 LLM 起标题。
- Q52：交接正文遵循 `/handoff` 规范（目标、现状、已决事项、关键路径引用、下一步、建议技能）；密钥/口令与常见个人信息（邮箱、手机号）脱敏；上限默认 16KB（`handoffMaxBytes`），超出截断并提示；来源会话任何状态都可（只读，运行中也不停止它）；子代理/侧边（subagent / side）会话不提供交接入口。

### 用户故事

1. 作为用户，我右键任意普通对话选「交接…」，填可选重点后确认，就得到一个新对话，里面已有按 `/handoff` 规范写的交接摘要并已自动开始首轮，界面自动跳过去。
2. 作为用户，LLM 在上下文变长或要换手时能调用 `kt_handoff` 自己开新对话接手，返回新会话 id/标题，界面自动切（可在设置关）。
3. 作为用户，也能 `/kt-handoff [下一段重点]` 手动触发交接。
4. 作为用户，交接正文里不会泄漏密钥/口令；超长会截断并提示；模型不可用时退回最近对话节选并明确告知。
5. 作为用户，新对话沿用来源会话的工作区/预设，标题以「交接 · 」开头，方便辨认。
6. 作为用户，子代理/侧边会话不显示交接菜单，不会误交接。

### 实现决策

- 纯函数模块 `lib/handoff.mjs`：事件 → 对话记录（只取真实用户消息 + 助手文本，跳过注入/标记/工具流水）、脱敏、摘要 prompt、降级节选、首条消息拼装、字节上限截断、标题生成。
- 读来源会话：`sessionQuery.readSession(sessionId)`（live/preferred，冷会话可读）+ `readTitle(sessionId)`；服务缺失时退回 live `ctx.sessions.get` 的事件。
- 摘要模型：`ctx.get('agentDefaultModel').currentSelection()` 取默认 provider/model，`ctx.get('llm').prepareCall` + `call.stream` 单次调用（不使用工具、不支持时降级）。默认 60 秒超时。
- 建新会话：`sessionController.create({workspaceId | cwd, agentPreset?})` → `rename({sessionId, title})` → `prompt({requestId, sessionId, mode: 'queue', content:[{type:'text', text: firstMessage}]})`。workspace 由 `workspaceRegistry.list()` 中 `sessionIds` 包含来源 id 的项决定；find 不到则用 header.cwd。
- LLM 工具：`ctx.tools.register(defineTool({ name: 'kt_handoff', host: 'independent', … }))`（`ctx.inject(['tools'])` 可选挂载）。参数 `handoff`/`task`/`title` 均为 string；执行校验至少一个非空、clamp 后建会话。`handoffEnabled=false` 时拒绝。
- 自动打开：工具/命令/交接创建成功后，用 `appendPluginRecord(session, 'plugin:kt-rewind/handoff', { to, title, open })` 写一条仅日志的插件记录（不进模型可见 surface）；`kt-rewind` projection 折叠出 `handoff: { to, title, seq, time, open }`；当前会话客户端 overlay 在 `open === true` 且记录新鲜（120 秒内，时间戳必须为正）且未处理过时调用 `uiWorkspace.openSession(to)`。右键路径由客户端在 remote 成功后直接 `openSession`。
- 入口：客户端 `sidebar.workspaces.session.menu.item` 槽位加「交接…」；客户端 `settings.section` 加「对话整理」标签页。`dsh.client.inject` 需包含 `@deepseek-ai/dsh-client-ui-workspace`、`@deepseek-ai/dsh-client-ui-settings`、`@deepseek-ai/dsh-client-locale`。
- Remote 新增：`handoffSession(sessionId, focus)`；`tidyGet()`、`tidySavePolicy(policyJson)`、`tidyCall(opJson)`（见 CONTRACT）。

### 测试决策

- 纯函数单测：transcript 提取/截断、脱敏、prompt、首条消息拼装与 16KB 上限、标题规则、降级节选。
- host 行为（fake 服务）：`kt_handoff` 工具创建会话参数（workspace 沿用、preset、title、首条消息）、手写 handoff 优先、至少一个非空校验；右键 `handoffSession` 摘要成功与降级；LLM 禁用；子代理/侧边来源拒绝；插件记录写入与 projection handoff 字段。
- 客户端：projection handoff → 只自动打开一次/过期不打开；菜单槽位注册；设置页标签注册；descriptor 两端逐项一致。
- 真实 profile：右键当前会话交接 → 新会话出现、自动跳转、首条消息含摘要；`kt_handoff` 工具调用路径。

### 里程碑

- M5：对话交接（工具 + 右键 + 命令 + 自动跳转）。

## 上下文守护（Context Guard · 对齐 2026-12-23）

### 问题

全局 MCP（`dsh-mcp-client`）把所有服务工具一次性挂进每个对话，未使用的工具长期占用上下文；需要按对话按需挂载，同时保留用户显式「始终全局」和「先问一下」的选择。

### 已定决策

- 收编对象：通过 `dsh-mcp-client` 挂载的全局 MCP 服务；Figma 走官方 MCP 时保留兼容处理。配置存 `<dataDir>/context-guard.json`。
- 三态模式：`auto`（命中触发词或模型调用 `kt_load_mcp_tools` 时加载，闲置后卸载）、`keep`（保持全局常驻，不接管）、`ask`（达到 `minTools` 门槛时在界面弹非阻塞确认横幅，由用户选择按需加载或保持全局）。
- 触发词：按词边界匹配，避免短词命中无关文本；每个 server 可单独配置。
- `minTools`：工具数门槛，只有达到门槛的 server 才进入 `ask` 提示/收编流程。
- 状态条：显示收编的 MCP 与加载状态（`unmounted` / `loading` / `connected` / `error`），提供「关闭」按钮；关闭只隐藏状态条，不卸载已加载工具。所有状态（`connected` / `loading` / `error`）的关闭记录按 `sessionId` 存 `localStorage` 的 `kt-rewind:cg-dismissed:<sessionId>`，按 `${serverName}:${status}` 区分，刷新后保持；状态变化时自动清理失效记录，兼容并迁移旧的 `kt-rewind:cg-connected:<sessionId>` 键。
- 加载/卸载：模型可调用 `kt_load_mcp_tools` 显式加载；会话内闲置超过 `idleUnloadMinutes` 自动卸载；`enableForSession` 可对指定会话单独开关。
- 已知限制：只管理 `dsh-mcp-client` 挂载的全局 MCP 工具；挂载状态按会话隔离、跨会话不共享；`contextGuardGet` 快照反映本次会话真实可见工具；运行时插件提供或未在 patch 配置的 server 无法按需挂载，会记录 error 状态。

### 实现决策

- `lib/context-guard.mjs` 负责扫描 server、模式判定、挂载/卸载与快照；`index.mjs` 通过 `tidyCall` 的 `contextGuardGet` / `contextGuardAction` 分派给客户端（契约见 `docs/CONTRACT-host-client.md`）。
- 客户端在 composer overlay 注册非阻塞确认横幅，在设置页「对话整理」增加「上下文守护」子页签（全局/按会话模式、触发词、`minTools`、工具状态）。
- 状态条与横幅只展示/收集选择，不阻塞对话输入；关闭状态按 `sessionId` 与 `${serverName}:${status}` 持久化到 `localStorage`（`kt-rewind:cg-dismissed:<sessionId>`）。

## 回收站标题（对齐 2026-12-23）

- 回收站/保护/审计/整理候选的标题由 `tidyGet` 快照内的标题缓存提供；缓存未命中的条目以 `titleRequests`（`{ id, revision? }`，上限 180，按回收站/保护/审计/计划候选优先级）返回，不阻塞快照。
- 客户端拿到快照后调用独立 `titles` op 异步补全标题，结果写回界面；该 op 只读、不占写操作串行队列，最多 2000 项，同时查询会话标题缓存与回收站标题缓存。
- 回收站标题持久缓存于 `<dataDir>/tidy/trash-titles-cache.json`，按会话文件 mtime/size 校验，失效重取；读不到时回退原标题或空串。
- 删除确认文案按生效策略（工作区覆盖优先）生成：`autoDelete` 关闭时明确显示不会自动清理。
- M6：老对话整理（策略/预览/归档/回收站/审计 + Go tidy 子命令 + 设置页）。
