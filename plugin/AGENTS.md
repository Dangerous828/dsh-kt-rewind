# AGENTS.md · dsh-kt-rewind

开发上下文与约定（项目总览见仓库根 `../HANDOFF.md`、`../docs/SPEC.md`）。

- 语言：代码/标识符/命令用英文，文档与界面文案用简体中文；压缩指南 `docs/compaction-guide.md`、压缩输出要求与模型上下文中的 `COMPACT_PREAMBLE` 为英文提示词资产（例外）。
- 本插件只针对对话消息与插件自有数据目录；不改工作区文件/git/config，不做 fork；不改 DSH app.asar。
- 日志只追加：回退/删除/撤回通过 `session.append('user/message', …, {surfaceOp:{op:'replace',startSeq,endSeq}, sourceEventSeqs})` 遮蔽，永不覆盖 surface 节点 0；撤销用 `lib/replay.mjs` 在新 turn 内结构化重放归档事件。
- Remote 契约：`lib/wire.mjs` 与 `client/index.js` 的 `REWIND_INVOCATIONS` 必须逐项一致（测试 `test/remote.test.mjs` 校验）。
- 可选服务（storageDomain/sessionProjections/tools/sessionController/workspaceRegistry/sessionPersistence/sessionQuery/agentDefaultModel/llm）通过 `ctx.get(...)` 或 `ctx.inject` 使用，缺失要优雅降级或返回结构化错误。
- 已验证宿主版本只写在 `lib/compat.mjs`（当前 `0.3.0-rc.4`）；升级并验证后再加。
- 测试：`npm test`、`npm run test:integration`、`node --test client/*.test.mjs`；Go：`cd ../vacuum && go test ./...`。新增行为先加测试。
- 不自动 commit。提交前缀 `feat:` / `fix:` / `refactor:` / `ui:` / `config:`。
