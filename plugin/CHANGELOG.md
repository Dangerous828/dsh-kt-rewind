# Changelog

## 0.2.0 — 2026-12-22

- 新增「上下文压缩交接文档」：`/kt-rewind compact [重点]` 按专门指南文档（`docs/compaction-guide.md`，可被 `<dataDir>/compaction-guide.md` 覆盖）让模型生成结构化语义状态文档，官方 surface replace 替换较早历史（保留 system 与最近 2 轮原文）；旧消息先归档，可用 `/kt-rewind undo` 撤销。
- 新增证据按需取回（SCH 状态-证据分离）：模型工具 `kt_recall` 与命令 `/kt-rewind recall <seq|关键词>` 可按 seq 或关键词检索本会话完整日志（含被压缩/回退隐藏的消息与工具结果，自动脱敏），文档里用 `〔seq:N〕` 引用证据。
- 调研依据：ACON（arXiv:2510.00615，失败驱动的压缩指南文档）与 Semantic Context Handoff（arXiv:2611.24357，语义状态 + 证据归档 + 按需恢复）；另参考 DSH 原生 compaction-basic 的固定交接摘要提示词（本功能是插件自己的可定制替代，不替换原生 `/compact`）。
- 测试：新增 `test/compaction.test.mjs`（9 项纯函数）、`test/compaction-host.test.mjs`（4 项命令/模型/归档/工具）；单测共 169 项。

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
