# 0005 对话交接：新建普通会话 + 首条消息 + 自动打开

交接不是 fork：不复制原会话事件。新开一个普通会话（与来源同一 workspace、沿用 agentPreset、标题「交接 · 原标题」），把交接正文（按 `/handoff` 规范，16KB 上限、脱敏）与可选任务作为首条用户消息经 `sessionController.prompt` 自动发送。LLM 可通过 `kt_handoff` 工具自带交接正文直接发起；右键会话「交接…」或 `/kt-handoff` 由宿主用默认模型把来源会话压成交接摘要，失败时降级为最近对话节选并提示。

自动跳转用仅日志的插件记录 `plugin:kt-rewind/handoff`（`appendPluginRecord`，不进模型可见 surface）写回来源会话，再经 `kt-rewind` session projection 暴露给客户端；客户端 overlay 在记录新鲜且未处理时调用 `uiWorkspace.openSession(newSessionId)`。来源会话全程只读，运行中不停它；子代理/侧边会话不提供交接。
