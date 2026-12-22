# Security notes

- 只通过 DSH 公开服务操作：`session.append`（surface replace）、`workspaceRegistry`（官方归档/取消归档）、`sessionController`（新建交接会话）、`sessionQuery`/`sessionPersistence`（只读）、`tools`（注册 `kt_handoff`）、`llm` + `agentDefaultModel`（交接摘要）。
- 文件写入限定在插件 `<dataDir>`；回收站移动/恢复前校验路径位于会话根内、拒绝符号链接、修复冲突；归档 id/路径净化防穿越。
- 回退/删除/撤回只在会话空闲时执行；删除/整理展示影响数量与字节并走确认；受保护/置顶/使用中的会话不删除。
- 交接正文做常见密钥/口令脱敏与 16KB 字节截断；来源会话只读；子代理/侧边会话不提供交接。
- 发现问题请私下告知维护者，并在报告前移除令牌、密钥与真实对话内容。
