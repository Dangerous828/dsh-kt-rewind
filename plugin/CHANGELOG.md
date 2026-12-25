# Changelog

## 0.4.0 — 2026-12-25

- **导演模式现场恢复卡并入 KT Rewind（修复长短镜口径漂移）**：原 `skill-tool-guard` 内嵌的 `directorContinuity` 恢复卡迁为 KT Rewind 的正式模块 `lib/director-recovery.mjs`（`directorRecoveryEnabled` 默认 true，可在配置关闭），由 `index.mjs` 挂载：`systemPrompt` 动态段 `director:live-state-card` + `compaction/end` 后追加去重持久消息，只读项目磁盘状态、不写项目、不泄漏确认码，未绑定导演项目时不注入；状态落 `<dataDir>/director-recovery/`，并兼容读取旧的 `~/.dsh/director-continuity/session-roots.json` 映射。恢复卡同步新口径：常规覆盖镜 5–8s 整条采用、在 take 之间剪；单窗 `long_take` ≤10.125s；连续动作超过单次生成上限（>15s/362 帧）走 `multishot` 多窗（名义总数 >362f、实交须 >362f）；不再出现旧的「拆短覆盖镜 0.8–3.0s」硬编码。`skill-tool-guard` 只保留 bypassGuard（MCP/SSH 绕过检测），media-studio 预设移除 `directorContinuity` 配置。

- **「删除整轮」连 AI 回复与报错卡片彻底移除**：① 修复失败轮/部分轮点「删除整轮」后界面仍残留「处理失败 / 本轮运行失败」卡片的问题——删除时额外写入精确的仅日志 `hide-range` 记录，覆盖该轮 `turn/start` 到 `turn/end` 全部生命周期事件 seq，界面过程卡/报错卡/工具卡与模型上下文同步隐藏（不动相邻轮与保留节点）；② 助手消息下方新增「删除整轮」按钮，在 AI 回答上点删除整轮会自动定位所属轮用户提问并连提问一起删除整轮；③ 删除单条/删除整轮的分隔条分别显示「已删除一条消息」「已删除整轮对话」，不再误写「已回退到此」。

- **修复压缩保留区残留旧 persona 与交接串入 A 预设人设**：① 手动 `/kt-rewind compact` 在表面替换后追加零 token 的系统提示重建触发器，下一轮由宿主按当前实际挂载的 preset 重建系统提示并清空保留区残留的旧 `system/message` 人设块（此前压缩会遮蔽新的 persona `system/message` 而让旧 persona 留在未压缩区）；② `undo` 撤销重放不再回放归档中的 `system/message`/`developer/message`，并在恢复后触发同样的当前预设重建；③ 压缩与交接统一剥除旧摘要中的 `Agent Preset` 人设节（压缩读取上一轮摘要、压缩模型输出落盘前、交接参考摘要输入与交接正文均强制过滤），交接进一步全量去旧人设（所有交接入口统一剥除 `Agent Preset`、`Standing Instructions`、`Persona`、`人设` 等节与系统提示替换提示句，只保留任务事实与用户点名的 Must-Keep 项），避免 A 对话的人设经压缩循环、参考摘要或工具参数混进选了不同预设的 B 对话。

- **小队模式（Squad Mode）收编为插件内建模块并改为运行时注入**：新增 `lib/squad-mode.mjs` / `lib/squad-preset.mjs` / `lib/squad-lead-gate.mjs` 三个模块，`squad`（「小队模式」）预设不再依赖 profile `cordis.patch.yml` 的静态声明或外部插件文件路径，改由 kt-rewind 通过 `agentPresets.register` 注入名册（`squadModeEnabled` 默认 `true`，监听 `settings/document-updated` 支持热开关，卸载插件时自动注销；与官方 bundle 注入预设一致，kt-rewind 被禁用/卸载期间名册内不再有 `squad`，既有 squad 会话需在模块启用后打开）。内置队长执行层硬门禁（根会话拒绝直接调用 `bash`/`pwsh`/`write`/`edit`/`apply_patch`/`cua_run_code`、切走预设自动解锁）；子代理叶子门禁与子代理人设兜底放在 Host 层全局监听，避免 `tools/pre-execute` 的 `scopeTarget` 作用域过滤让挂到 `engineer` 预设下的子代理绕过拦截。`subagent` 默认挂载 `engineer` 预设并按名册可用性动态决定是否开放 `writer`（避免 writer 不可用时 `agent-preset/not-found`）；注册后异步诊断预设 `broken` 状态，防「列表可见但挂载失败」静默失效。队长契约对齐五态与 Team 任务板 `action` 枚举映射（仅队长复审通过后可 `complete`）、截图/图片本地绝对路径传递与 `read_image` 看图、角色名与 `agent_preset` 参数取值区分，并调和松手结束本轮与工具自带「最终答复前收集结果」提示的口径；默认不自增独立 evaluator 复审与每单强制技能加载开销。模块初始化与注册异常独立隔离，不影响回退、交接、整理等主功能。
- **交接不串扰新选 agent 预设**：修复交接弹窗在选项未加载成功时回退无参交接、丢掉所选 agent 预设的问题；建会话后在首条消息前核对实际挂载预设并纠正不一致。交接弹窗新增「自动发送首条消息」开关（默认开启并记住上次选择）：关闭后交接正文只填入新会话输入框而不自动发送，新会话保持空白、agent 预设选择器不被 DSH 回合锁死，可先换好预设再发送。

- **修复回退 / 重试后残留失败轮的「本轮运行失败」错误卡**：① 症状——在失败轮（生成中断或报错收尾）上执行「回退到此」「重试本轮回答」「撤回重发」或 `/kt-rewind` 回退后，界面仍残留「处理失败 / 本轮运行失败」卡片与过程卡，界面所见与模型上下文不一致；② 根因——界面隐藏区间只覆盖到最后一条 surface 节点，失败轮的报错卡锚在非 surface 的 `turn/end` 上，落在区间之外；③ 修复——新增 `computeUiHiddenSeqsForRange`（`lib/truncation-plan.mjs`）按 replace 区间定位所属日志回合（向前找最近 `turn/start`、向后找本回合 `turn/end`，不越界吞相邻回合），把该回合内 `turn/start`、`step/start|end`、`assistant/attempt`、`llm/retry`、`turn/end` 等非 surface 生命周期事件并入隐藏 seq 集合；`performTruncation` 去掉类型白名单，回退 / 回退到此 / 撤回 / 删除单条 / 删除整轮与 `retryTurn` 规划成功即追加仅日志的 `hide-range` 记录 `{ startSeq, endSeq, markerSeq, seqs }`；投影新增 `mergeHiddenRange`（`lib/projection.mjs`），同一 `markerSeq` 的标记区间与 `hide-range` 记录合并为一条（区间取并、`seqs` 取并集），不再互相顶掉，旧日志无 `hide-range` 记录时保持原形状且不报错；④ 前端兜底——`computeEffectiveUiRanges` 的 `endSeq` 兜底放宽到回退 / 重试标记，`toolStatusPillVisible` 让「工具现状」胶囊在正常态不占 composer dock 行（仅异常、挂载中、挂载失败、工具被收回或禁用时显示），胶囊渲染异常返回 `null` 而不连带整行消失。新增 `test/hide-range.test.mjs`、`test/client-hidden.test.mjs` 覆盖区间计算、投影合并与前端兜底。

- **修复回退 / 删除整轮后回合尾部与失败卡残留，并收口契约与热重载**：① 前端兜底在生产形状下失效（阻断）——`markerNodeText`（`client/index.js`）只认 `data.content` / `node.content` 等旧形状，不读生产节点上由 `buildMarkerState` 写入的 `data.text`，导致回退 / 删除整轮后标记文案识别失败、`endSeq` 不抬升，无 `anchorSeq` 的回合尾部与失败卡残留在界面上；改为优先读 `data.text`，其余形状仅作旧快照兼容兜底，`test/client-hidden.test.mjs` 夹具同步改为生产形状（`{ seq, startSeq, endSeq, text }`）。② 「回退到此」误伤保留消息（高危）——`computeHiddenNodeKeys` 的 `turn` 兜底按回合号隐藏时会把同轮里 `seq` 早于移除起点的保留消息一起隐藏，现排除 `anchorSeq < range.startSeq` 的节点。③ 交接「不自动发送」结果被严格 codec 剥除（高危）——`handoffResultSchema`（`lib/wire.mjs`）补 `deferredPrompt` / `draftText`，关闭自动发送时 `deferredPrompt: true` 与草稿正文不再在 Remote 序列化时丢失。④ `types.d.ts` 契约补漏——`KtRewindHiddenRange` 补 `seqs`；`KtRewindConfig` 补 `handoffDialogPrebuild`、`handoffPrebuild`、`compactKeepTokens`、`compactRuleBudgetTokens`、`compactSummaryBatchTokens`、`precompactBackground`、`autoPruneToolResults`、`toolPruneKeepRecent`、`toolPruneKeepTokens`、`toolPruneMinPruneTokens`、`squadModeEnabled`、`directorRecoveryEnabled`；`KtRewindHandoffResult` 补 `deferredPrompt` / `draftText`。⑤ `squadModeEnabled` 补默认值 `true` 与布尔类型校验（传非布尔值直接报错），`test/settings-schema.test.mjs` 覆盖默认值与非法输入。⑥ 热重载泄漏——`director-recovery` 与 `squad-mode` 的 `systemPrompt.section()` disposer 与监听未收集，disable→enable 后旧段残留压住新段（同名双注册）；现统一收集句柄并返回 `dispose`，调用方在 `index.mjs` 用 `ctx.effect` 注册释放。⑦ 仓库卫生——删除未跟踪的 `pnpm-lock.yaml` / `pnpm-workspace.yaml`；桌面端 profile 移除已无对应模块的死配置 `directorContinuity`。⑧ 文档——README 补 `squadModeEnabled`，`docs/CONTRACT-host-client.md` 补 `hidden.seqs` 契约，`handoffFromSource` / `handoffWithContent` 的 JSDoc 补 `deferredPrompt` / `draftText`。测试：单测 456 项、集成 7 项、客户端 48 项（`npm run verify`），oxlint 0 warnings。

## 0.3.2 — 2026-12-24

- **工具挂载成功提示自动消失**：Context Guard「XX 工具已挂载到当前对话」确认提示显示 5 秒后自动关闭，无需手动点「关闭」；下次重新挂载仍会正常提示，挂载失败提示继续保留供重试。

## 0.3.1 — 2026-12-24

- **工具现状面板双标签（MCP / 工具）**：底部「工具现状」面板拆分为「MCP」与「工具」两个标签——MCP 标签保留单会话收回/开启（未挂载且未加载工具清单的服务器不再误显示「共 0 个工具」）；新增「工具」标签列出本会话非 MCP 工具的名称、描述与可用状态，支持关键字搜索过滤与单个「禁用 / 启用」（基于会话级 `tools.restrict`，只影响当前对话、不改配置，可随时恢复）。

## 0.3.0 — 2026-12-24

- **上下文守护确认横幅稳定性与排布修复**：修复宿主热重载/重启通信服务间隙横幅误报 `remote.ktRewind 未挂载` 红框的问题——通信短暂断开自动等待恢复（上限 12 秒），后台状态轮询失败静默重试（仅用户主动点击操作失败才展示错误）；横幅改为实色卡片背景并实时测量同层浮层高度自动排在上方，修复与其它用量/时长横幅重叠透字。
- **底部工具现状与 MCP 后悔控制器**：对话底部轮次/用量行新增「工具现状」胶囊，实时显示当前对话可用 MCP 数；点开面板查看本会话全部 MCP（含外部挂载）的工具数、模式与实时状态，对误放行的 MCP 可一键「收回」（会话级卸载或 `tools.restrict` 遮罩，双拦截模型与执行、不写任何 patch 文件）或「恢复 / 开启」，作用范围严格限定当前会话。
- **重试本轮回答按钮**：用户消息下方操作行新增重试图标（二次确认后生效）：把该条用户消息及其后的模型回复、思考与工具过程（含后续轮次，如有）从当前 surface 与模型上下文中移除并归档，然后保留原文与原图片附件重新向当前会话模型发起回答；被替换的旧内容先落盘归档，可通过撤销恢复；会话正忙或原消息无可用内容时不做任何改动。
- **对话交接图片输入与摘要精简提速**：交接弹窗「下一段重点」支持粘贴、拖拽或文件选择添加图片（PNG/JPEG/WebP/GIF，最多 6 张，带缩略图预览与移除），目标模型支持图片输入时以原生图片块随首条消息发送并直接显示，不支持时自动落盘到 `handoff-images/` 并在首条消息附绝对路径。交接摘要改为精简单次调用：输入只取对话文字与已有压缩摘要/压缩预写草稿、不喂工具原始日志，输出上限 3072 token，硬规则与点名保留项由代码确定性拼接不占摘要模型输出；同一可见 surface 下结果内存复用，重复交接不重复调模型，surface 变化或回退/删除/撤销/压缩替换立即作废。默认不做后台预写（`handoffDialogPrebuild` 与 `handoffPrebuild` 默认均为 `false`，避免未交接时额外消耗 token）；其中「打开交接弹窗时预写」做成独立开关 `handoffDialogPrebuild`，在设置页「对话交接偏好」可直接勾选，开启时打开弹窗即后台预写（取消弹窗也会花掉该次预写 token），与回合结束预写 `handoffPrebuild` 互不影响。
- **统一压缩内核与用户硬规则原话保留**：手动 `/kt-rewind compact` 与「替代原生压缩」接管共用同一进度摘要内核（按 `compactKeepTokens` token 预算选切点、保留最近一轮真实用户输入、按完整轮次组分批增量合并、超长单轮前缀摘要接桥）；用户硬规则与 AGENTS.md 不由摘要模型改写——硬规则原话按 `compactRuleBudgetTokens` 从当前有效上下文原样重取并独立拼接，代码同时机械生成文件清单与未完成任务清单；新增自动压缩后台预写草稿（`precompactBackground` 默认开启，回退/删除/撤销后强制作废并进入冷静期直至下次现场压缩成功）。
- **上下文守护（Context Guard）**：收编 home / profile `cordis.patch.yml` 里的全局 MCP（`@deepseek-ai/dsh-mcp-client`），默认改为按对话真按需加载，解决全局 MCP 每次对话都挂载、占用工具上下文的问题。
  - **真不加载，非隐藏**：对按需模式的 server 完整捕获连接 `config` 存入 `<dataDir>/context-guard.json`，用 `yaml` `parseDocument` AST 从来源 patch（home 与当前 profile 均支持）撤下对应 insert 项（首次改写各自备份、注释与 `!!js` 标签原样保留），并通过 Loader Entry `update({ disabled: true })` 卸载运行中的全局实例；不在运行时调用 `restrict`。
  - **只挂进当前对话**：需要时通过 `agent.ctx.plugin(McpClientPlugin, config)`（从 Loader 已加载模块命名空间解析）只在该 agent scope 挂载，工具只进该对话的 ToolLayer（其它对话模型请求完全不含）；`handle.dispose()` 彻底断连注销，对话销毁由 cordis 级联清理。支持闲置自动卸载（`idleUnloadMinutes`，默认 30 分钟，0 为不自动卸载）。
  - **三条自动加载路径**：真实用户消息命中触发词（按词边界匹配，仅 `surfaceOp === 'append'` 且 `data.source.kind === 'user'`，忽略 `skill-catalog`/`runtime-context` 注入）、模型调用内置工具 `kt_load_mcp_tools({ server })`（await 挂载完成后返回）、手动「本次对话启用」。按 `(sessionId, serverName)` 做 in-flight Promise 并发去重。
  - **默认行为可配置**：设置页「默认行为」三态可选（`auto` 按需自动加载 / `keep` 每次全局加载 / `ask` 询问后再定），默认 `auto`，作用于未单独修改过的 server；单独点过模式按钮的 server 记录 `modeExplicit` 不受默认行为覆盖。支持 `setSettings { defaultMode }` 一键切换并批量应用；`ask` 模式对达到 `minTools` 门槛的 server 在界面弹非阻塞确认横幅，由用户选择按需加载或保持全局。
  - **Figma 授权与外部回写兼容**：Figma 收编后托管块保留 `figma-token-expires`、`figma-refresh-b64`、`# Authorization` 注释和 `- insert: []`，`dsh-figma-mcp` 官方 `readFigmaStatus()` 实测仍为 `connected: true`（设置卡片保持已连接）；目录 `fs.watch` 监听外部刷新写回自动重新提取新 token 并收编回托管形态。切回「全局每次加载」把 config 写回原 patch 恢复。
  - 设置 → 对话整理第 4 子页签「上下文守护」+ 输入框上方非阻塞确认横幅（已确认且未挂载的项不常驻提示；状态条提供「关闭」按钮，只隐藏状态条、不卸载已加载工具；所有状态的关闭记录按 `sessionId` 与 `${serverName}:${status}` 存 `localStorage` 的 `kt-rewind:cg-dismissed:<sessionId>`，状态变化自动清理，兼容迁移旧 `cg-connected` 键）。新增 `yaml` 依赖；沿用 `tidyCall` 扩展 `contextGuardGet`/`contextGuardAction`，不改 Remote 契约方法数。
- **工具输出按 token 保护窗清理（`lib/tool-prune.mjs`）**：由 `autoPruneToolResults` 独立控制（与 `compactReplaceNative` 解耦）；跳过最新 1 个真实用户轮，保护 `min(toolPruneKeepTokens, 模型窗口×10%)` token 的近期工具输出，超出部分攒够 `toolPruneMinPruneTokens` 才批量替换为带 `kt_recall` 提示的短占位符并保留工具参数；协作/派单与 `skill` 工具豁免且不占保护额度；不改原始日志与用户/助手消息。
- **回收站标题与删除确认**：`tidyGet` 只读标题缓存并返回 `titleRequests`，回收站标题走持久缓存（`trash-titles-cache.json`，按 mtime/size 校验）+ 独立 `titles` op 异步补全，不阻塞快照；删除确认文案按生效策略（工作区覆盖优先）生成，`autoDelete` 关闭时明确显示不会自动清理。

## 0.2.0 — 2026-12-23

- **设置页「对话整理」UI/UX 重做（Flexoki Ink & Copper 纸墨暖铜体系）**：
  - 配色取自 X 干货库 Flexoki 去 AI 味色表（暗色 Black `#100F0F` 主底 + 950 `#1C1B1A` 卡片 + 200 `#CECDC3` 正文 + Orange 400 `#DA702C` 暖铜主强调；亮色 Paper `#FFFCF0` + 50 `#F2F0E5` + Orange 600 `#BC5215`），跟随宿主 `body[data-ds-dark-theme]` 即时切换；同心圆角、tabular-nums 数字、显式 `:focus-visible` 焦点环与弹簧微交互，无紫蓝渐变与 emoji 图标。
  - 信息架构重组为三个滑动子页签：**智能压缩**（引擎双卡单选、阈值可视化滑块 + 快捷档位 chips + 精确输入自动保存与 `已生效` 状态、保留要求文档在线预览/编辑/模板一键插入/清空停用/复制路径、对话交接开关 `handoffEnabled`/`handoffAutoOpen`）；**会话整理**（待处理概览 Hero、三档一键预设 + 后果前置说明 + 实时联动对话生命周期流水线、自动归档/自动清理大开关、折叠精细参数步进器、固定高度保存栏支持放弃更改、工作区独立规则弹窗编辑与 diff 摘要）；**回收站**（回收站恢复与剩余可恢复天数、到期清理/清空危险确认弹窗、受保护白名单、中文动作审计时间线 + 自动巡检徽标）。
  - 丝滑与可逆：归档、移入回收站与策略预设执行后弹出带「撤销」的原生 Toast（`holdMs: 8000`），可整批取消归档或从回收站恢复；所有确认弹窗使用宿主 `Modal`（栈式 `useModalLayer`，Escape 只关顶层弹窗、焦点自动还原，破坏性操作默认聚焦「取消」）；表单校验失败就地报错并完整保留用户输入，不清空表单；滑块拖动 1:1 跟随、停顿后去抖保存。
  - 动效与流畅度（纯 CSS transitions + 原生 WAAPI，无第三方动画库，按用户要求不随系统「减弱动态效果 / prefers-reduced-motion」降级）：顶部分段指示器为暖铜渐变发光胶囊，使用 WAAPI 弹簧轨迹滑动（380ms，中途拉伸、过冲目标 9% 后回弹落定；实时读取屏幕当前 transform 以支持中途连点打断；依赖数组直接跟随 `tab`，ResizeObserver 只同步尺寸不取消进行中的动画），文字/图标颜色同节奏过渡；Tab 切换为 68px 方向性位移 + 缩放回弹交叉过渡（进 320ms / 出 200ms）配合容器高度平滑过渡，并按 tab key 复用面板 DOM，内层卡片每次切换叠加 20px 上浮错峰入场（间隔 35ms）；折叠面板 height+opacity 280ms 展开配合内容 12px 下滑，关闭时 `inert` 防 Tab 误入；弹窗为 360ms 弹簧浮起缩放（24px + scale 0.9→1）与 170ms 退场收回（无全屏 backdrop-filter 模糊）；开关滑块 300ms 弹簧过冲、按钮/页签按压回弹、选中引擎/预设卡暖铜外发光、流水线阈值胶囊/后果文案/页签数字变更微动效；`prefers-reduced-motion` 媒体查询与 matchMedia 门控已从本插件移除。
- **「交接为新对话」与右键「移入回收站」弹窗 UI 重构（同一套 Flexoki 纸墨暖铜体系）**：替换原生 `<select>` 与错位的复选框——Agent 预设与模型改为自定义 `combobox` 下拉（portal 浮层不被弹窗滚动区裁切、支持上下空间自动翻转、键盘 ↑/↓/Enter/Esc 导航、Escape 只关下拉不连带关弹窗、模型按 provider 分组并带「当前」标记）；推理等级改为一次性点击的胶囊档位组（`pickInitialEffort` 保证初始必有明确选中档位，切换模型自动适配该模型可用档位）；团队协作改为横向开关行（开启/关闭/不可用原因即时可读）；下一段重点支持一键建议短语 chips 与 `⌘/Ctrl + Enter` 快捷提交；选项标签不再重复拼接 id 或把「（当前）」写进名字；弹窗进出场带暖铜弹簧动效，主按钮统一为暖铜色（暗/亮主题均适配），全部前端实现、重开弹窗即生效。
- **宿主侧增强（不改变既有字段语义，纯增量）**：`tidyGet` 新增 `titles` 映射、`titleRequests` 与 `stats` 库存计数；候选/回收站条目标题只读标题缓存，未命中项由客户端通过独立 `titles` op 异步补全；`compactSettingsGet`/`compactSettingsSet` 返回完整载荷并支持 `handoffEnabled`、`handoffAutoOpen` 读写与 `preserveContent` 预览；`tidyCall` 新增 `preserveDocSet` 在线写入/清空 `compaction-preserve.md`。

- **交接待选项（预设/模型/推理等级/团队协作）+ 全仓评审补漏**：交接弹窗提供新对话 agent 预设、模型、effort、Agent Teams 开关，并按来源会话当前选择预填；新增 Remote `handoffOptions`/`handoffSessionWithOptions`（共 12 个方法）；新建会话按选择设置预设→模型/effort→团队开关→首次 prompt，显式不可用报错。其他修复：交接只读当前 surface 不复活已删内容、交接保留旧规则/用户点名项并拒绝失败/截断摘要；手动 compact 保留最近 2 轮供 undo；压缩保留附录去重归一化；不再机械搬运 system/developer 消息；引擎包装失败回滚 summarize/PATCH_MARK；tidy `autoDelete` 关闭时不再自动物理清回收站；`kt_recall` 支持 offset/maxChars 分页；手动压缩范围吸收回退标记。
- **旧工具输出清理（`lib/tool-prune.mjs`，按用户 Alma issue 思路）**：压缩成功（原生 `compactRegion`/`compactNow`、手动 compact）后与 `pre-step`（仅 `compactReplaceNative` 打开时）按轮次清理——旧 `tool/result` 走 `compaction/prune` 影子价格 + `tool/result` surface replace 替换为一行占位符（带原 seq，可 `kt_recall` 查原文）；保留非文本块，不动用户/助手消息与原始日志/工具配对。
- **底层引擎级保留（`lib/preservation.mjs`）**：采用「模型语义判断 + 显式标记确定性兜底」——压缩模型按指南语义判断用户想保留的内容并逐字写入 `User-Pinned Must-Keep Items (verbatim)`（标 `MUST KEEP — user-stated`）；引擎只对以 `必须保留：` / `MUST KEEP:` 等显式行首标记开头的真实用户消息做确定性兜底收集；从旧交接/旧摘要原样搬运 `Agent Preset & Working Rules` 与 `User-Pinned Must-Keep Items` 两节（宿主 system head 不复制）；送入压缩模型前把角色为 tool 的工具结果裁成开头 1200 + 结尾 400 字符（手动 transcript 的 tool/result 同样裁剪，附 `kt_recall` 原文提示），只影响压缩输入，不改会话与日志。
- **压缩指南改为英文，工程化优先：收窄人设保留 + 新增用户点名必须保留专区 + 工具过程压缩**：`docs/compaction-guide.md` 全文英文（摘要正文按对话主语言输出，verbatim 引文/规则/标识符保持原语言）；第一节改为 `Agent Preset & Working Rules (verbatim)`，只逐字保留影响干活的 agent 预设/system/developer/工具权限/项目规则/用户固定工作约束，明确省略性别、外观、身世、灵魂/角色扮演等非工程人设；新增第二节 `User-Pinned Must-Keep Items (verbatim)`，用户说“很重要/必须保留/千万别忘/关键约束”等时逐字记录并标 `MUST KEEP — user-stated`，跨压缩携带；新增 `User Messages & Feedback`、`Workspace & Runtime State`、`Task Checklist, Verification & Next Step`；`Tool Activity (compressed)` 只写工具→目的→关键结果；参考 Claude Code、Codex CLI、Gemini CLI、Cline、OpenCode 的公开做法（不照抄 star 驱动的 KV/无 LLM 压缩，不照抄 Alma >600 字符清空）。提示词/输出要求改回英文；用户保留要求文件仍可用中文。
- **设置开关替代原生压缩**：新增配置 `compactReplaceNative` 与设置页「对话整理 → 智能压缩」的 KT 交接压缩引擎卡（选回「原生摘要」即关闭接管）。打开后插件包装宿主 `dsh-compaction-basic` 的 `summarize()` 定制钩子（不替换引擎、不改宿主文件），摘要路由对齐宿主的 answered route + `modelPolicies` 覆盖；自动压缩/溢出恢复/`/compact` 的摘要改用压缩指南文档生成；关闭开关或禁用/卸载插件立即恢复原生摘要。默认关闭。
- **自定义触发压缩百分比**：设置项 `compactThresholdPercent`（设置页「智能压缩」触发时机滑块与精确输入框，留空/0 = 宿主原生；用户填 1–99，如 40/50/67/10）。填了即通过包装引擎 `config` 动态 getter 把 `thresholdRatio=p/100`、`headroomTokens=12288`（安全余量，防止摘要请求自己撑爆窗口）、`maxTokens=min(原值,8192)`、`retainRatio=min(原比例, p/200)`（modelPolicies 同步）应用于原生压力压缩；阈值 = `floor(min(W×p%, W−输出预留−12288))`，保留尾部低于阈值；独立于提示词接管开关，保存即生效。
- **用户保留要求文档**：`<dataDir>/compaction-preserve.md`（默认 `~/.dsh/kt-rewind/compaction-preserve.md`）内容每次压缩时追加到内置指南 `docs/compaction-guide.md` 之后，作为「用户自定义保留要求（必须逐条遵守）」；用户把想保留的东西/注意事项写进去即可，改完即用。
- **手动压缩交接文档**：`/kt-rewind compact [重点]` 保留 system 与最近 2 轮原文，压缩更早区间（含旧交接文档合并，不切开工具组），旧消息归档 `kind:'compact'`；客户端为压缩文档增加可见的可折叠卡片节点；`/kt-rewind undo` 撤销时重放归档原文并把当前交接文档替换为「已撤销压缩」标记；失败关闭（含 max-tokens/部分输出、生成期间新消息）。
- **证据按需取回（SCH 状态–证据分离）**：工具 `kt_recall`（`seq`/`query`/`limit`）与命令 `/kt-rewind recall <seq|关键词>` 检索本会话完整追加日志（含被隐藏消息/工具结果），自动脱敏并标注是否在当前上下文。
- 调研依据：ACON（arXiv:2510.00615，失败驱动的压缩指南文档）与 Semantic Context Handoff（arXiv:2611.24357，语义状态 + 证据归档 + 按需恢复）；DSH 原生 compaction-basic 固定交接提示词作为对照。
- 测试：单测 208 项、集成测试 6 项、客户端测试 23 项（`npm run verify`），oxlint 0 warnings。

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
