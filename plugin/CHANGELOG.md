# Changelog

## 0.2.0 — 2026-12-23

- **设置页「对话整理」UI/UX 重做（Flexoki Ink & Copper 纸墨暖铜体系）**：
  - 配色取自 X 干货库 Flexoki 去 AI 味色表（暗色 Black `#100F0F` 主底 + 950 `#1C1B1A` 卡片 + 200 `#CECDC3` 正文 + Orange 400 `#DA702C` 暖铜主强调；亮色 Paper `#FFFCF0` + 50 `#F2F0E5` + Orange 600 `#BC5215`），跟随宿主 `body[data-ds-dark-theme]` 即时切换；同心圆角、tabular-nums 数字、显式 `:focus-visible` 焦点环与弹簧微交互，无紫蓝渐变与 emoji 图标。
  - 信息架构重组为三个滑动子页签：**智能压缩**（引擎双卡单选、阈值可视化滑块 + 快捷档位 chips + 精确输入自动保存与 `已生效` 状态、保留要求文档在线预览/编辑/模板一键插入/清空停用/复制路径、对话交接开关 `handoffEnabled`/`handoffAutoOpen`）；**会话整理**（待处理概览 Hero、三档一键预设 + 后果前置说明 + 实时联动对话生命周期流水线、自动归档/自动清理大开关、折叠精细参数步进器、固定高度保存栏支持放弃更改、工作区独立规则弹窗编辑与 diff 摘要）；**回收站**（回收站恢复与剩余可恢复天数、到期清理/清空危险确认弹窗、受保护白名单、中文动作审计时间线 + 自动巡检徽标）。
  - 丝滑与可逆：归档、移入回收站与策略预设执行后弹出带「撤销」的原生 Toast（`holdMs: 8000`），可整批取消归档或从回收站恢复；所有确认弹窗使用宿主 `Modal`（栈式 `useModalLayer`，Escape 只关顶层弹窗、焦点自动还原，破坏性操作默认聚焦「取消」）；表单校验失败就地报错并完整保留用户输入，不清空表单；滑块拖动 1:1 跟随、停顿后去抖保存。
  - 动效与流畅度（纯 CSS transitions + 原生 WAAPI，无第三方动画库，按用户要求不随系统「减弱动态效果 / prefers-reduced-motion」降级）：顶部分段指示器为暖铜渐变发光胶囊，使用 WAAPI 弹簧轨迹滑动（380ms，中途拉伸、过冲目标 9% 后回弹落定；实时读取屏幕当前 transform 以支持中途连点打断；依赖数组直接跟随 `tab`，ResizeObserver 只同步尺寸不取消进行中的动画），文字/图标颜色同节奏过渡；Tab 切换为 68px 方向性位移 + 缩放回弹交叉过渡（进 320ms / 出 200ms）配合容器高度平滑过渡，并按 tab key 复用面板 DOM，内层卡片每次切换叠加 20px 上浮错峰入场（间隔 35ms）；折叠面板 height+opacity 280ms 展开配合内容 12px 下滑，关闭时 `inert` 防 Tab 误入；弹窗为 360ms 弹簧浮起缩放（24px + scale 0.9→1）与 170ms 退场收回（无全屏 backdrop-filter 模糊）；开关滑块 300ms 弹簧过冲、按钮/页签按压回弹、选中引擎/预设卡暖铜外发光、流水线阈值胶囊/后果文案/页签数字变更微动效；`prefers-reduced-motion` 媒体查询与 matchMedia 门控已从本插件移除。
- **「交接为新对话」与右键「移入回收站」弹窗 UI 重构（同一套 Flexoki 纸墨暖铜体系）**：替换原生 `<select>` 与错位的复选框——Agent 预设与模型改为自定义 `combobox` 下拉（portal 浮层不被弹窗滚动区裁切、支持上下空间自动翻转、键盘 ↑/↓/Enter/Esc 导航、Escape 只关下拉不连带关弹窗、模型按 provider 分组并带「当前」标记）；推理等级改为一次性点击的胶囊档位组（`pickInitialEffort` 保证初始必有明确选中档位，切换模型自动适配该模型可用档位）；团队协作改为横向开关行（开启/关闭/不可用原因即时可读）；下一段重点支持一键建议短语 chips 与 `⌘/Ctrl + Enter` 快捷提交；选项标签不再重复拼接 id 或把「（当前）」写进名字；弹窗进出场带暖铜弹簧动效，主按钮统一为暖铜色（暗/亮主题均适配），全部前端实现、重开弹窗即生效。
- **宿主侧增强（不改变既有字段语义，纯增量）**：`tidyGet` 新增 `titles` 映射与 `stats` 库存计数，候选/回收站条目的 `title` 由 `sessionQuery.readTitle` 尽力补全；`compactSettingsGet`/`compactSettingsSet` 返回完整载荷并支持 `handoffEnabled`、`handoffAutoOpen` 读写与 `preserveContent` 预览；`tidyCall` 新增 `preserveDocSet` 在线写入/清空 `compaction-preserve.md`。

- **交接待选项（预设/模型/推理等级/团队协作）+ 全仓评审补漏**：交接弹窗提供新对话 agent 预设、模型、effort、Agent Teams 开关，并按来源会话当前选择预填；新增 Remote `handoffOptions`/`handoffSessionWithOptions`（共 12 个方法）；新建会话按选择设置预设→模型/effort→团队开关→首次 prompt，显式不可用报错。其他修复：交接只读当前 surface 不复活已删内容、交接保留旧规则/用户点名项并拒绝失败/截断摘要；工具老化去掉 600 字下限且仅接管开关打开时生效、手动 compact 保留最近 2 轮供 undo；压缩保留附录去重归一化；不再机械搬运 system/developer 消息；引擎包装失败回滚 summarize/PATCH_MARK；tidy autoDelete 全关时不再自动物理清回收站；`kt_recall` 支持 offset/maxChars 分页；手动压缩范围吸收回退标记。
- **旧工具输出老化（`lib/tool-prune.mjs`，按用户 Alma issue 思路）**：压缩成功（原生 `compactRegion`/`compactNow`、手动 compact）后强制清理，普通步骤前工具输出总字符 >300000 也清理；始终保留最新 20 条输出完整，更旧且 ≥600 字符的 `tool/result` 走 `compaction/prune` 影子价格 + `tool/result` surface replace 替换为一行占位符（带原 seq，可 `kt_recall` 查原文）；保留非文本块，不动用户/助手消息与原始日志/工具配对。
- **底层引擎级确定性保留（`lib/preservation.mjs`）**：不再只靠提示词——两条压缩路径机械提取用户点名必须保留的消息（中英文触发表达，逐字带来源/seq 追加到 `User-Pinned Must-Keep Items (verbatim)`，标 `MUST KEEP — user-stated`）；从旧交接/旧摘要原样搬运 `Agent Preset & Working Rules` 与 `User-Pinned Must-Keep Items` 两节（宿主 system head 不复制）；送入压缩模型前把角色为 tool 的工具结果裁成开头 1200 + 结尾 400 字符（手动 transcript 的 tool/result 同样裁剪，附 `kt_recall` 原文提示），只影响压缩输入，不改会话与日志。新增 `test/preservation.test.mjs` 及两条集成测试。
- **压缩指南改为英文，工程化优先：收窄人设保留 + 新增用户点名必须保留专区 + 工具过程压缩**：`docs/compaction-guide.md` 全文英文（摘要正文按对话主语言输出，verbatim 引文/规则/标识符保持原语言）；第一节改为 `Agent Preset & Working Rules (verbatim)`，只逐字保留影响干活的 agent 预设/system/developer/工具权限/项目规则/用户固定工作约束，明确省略性别、外观、身世、灵魂/角色扮演等非工程人设；新增第二节 `User-Pinned Must-Keep Items (verbatim)`，用户说“很重要/必须保留/千万别忘/关键约束”等时逐字记录并标 `MUST KEEP — user-stated`，跨压缩携带；新增 `User Messages & Feedback`、`Workspace & Runtime State`、`Task Checklist, Verification & Next Step`；`Tool Activity (compressed)` 只写工具→目的→关键结果；参考 Claude Code、Codex CLI、Gemini CLI、Cline、OpenCode 的公开做法（不照抄 star 驱动的 KV/无 LLM 压缩，不照抄 Alma >600 字符清空）。提示词/输出要求改回英文；用户保留要求文件仍可用中文。
- **设置开关替代原生压缩**：新增配置 `compactReplaceNative` 与设置页「对话整理 → 智能压缩」的 KT 交接压缩引擎卡（选回「原生摘要」即关闭接管）。打开后插件包装宿主 `dsh-compaction-basic` 的 `summarize()` 定制钩子（不替换引擎、不改宿主文件），摘要路由对齐宿主的 answered route + `modelPolicies` 覆盖；自动压缩/溢出恢复/`/compact` 的摘要改用压缩指南文档生成；关闭开关或禁用/卸载插件立即恢复原生摘要。默认关闭。
- **自定义触发压缩百分比**：设置项 `compactThresholdPercent`（设置页「智能压缩」触发时机滑块与精确输入框，留空/0 = 宿主原生；用户填 1–99，如 40/50/67/10）。填了即通过包装引擎 `config` 动态 getter 把 `thresholdRatio=p/100`、`headroomTokens=12288`（安全余量，防止摘要请求自己撑爆窗口）、`maxTokens=min(原值,8192)`、`retainRatio=min(原比例, p/200)`（modelPolicies 同步）应用于原生压力压缩；阈值 = `floor(min(W×p%, W−输出预留−12288))`，保留尾部低于阈值；独立于提示词接管开关，保存即生效。
- **用户保留要求文档**：`<dataDir>/compaction-preserve.md`（默认 `~/.dsh/kt-rewind/compaction-preserve.md`）内容每次压缩时追加到内置指南 `docs/compaction-guide.md` 之后，作为「用户自定义保留要求（必须逐条遵守）」；用户把想保留的东西/注意事项写进去即可，改完即用。
- **手动压缩交接文档**：`/kt-rewind compact [重点]` 保留 system 与最近 2 轮原文，压缩更早区间（含旧交接文档合并，不切开工具组），旧消息归档 `kind:'compact'`；客户端为压缩文档增加可见的可折叠卡片节点；`/kt-rewind undo` 撤销时重放归档原文并把当前交接文档替换为「已撤销压缩」标记；失败关闭（含 max-tokens/部分输出、超 60000 字符、生成期间新消息）。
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
