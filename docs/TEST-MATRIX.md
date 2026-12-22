# 测试矩阵与升级检查清单

## 已验证环境

| 项 | 值 |
|---|---|
| DSH | `0.3.0-rc.4`（`@deepseek-ai/dsh-session` 版本口径，运行时白名单见 `plugin/lib/compat.mjs`） |
| Node | 24.11.1（`engines.node`: >=24.9 <25） |
| Go | 1.25.3（仅 `vacuum/` CLI） |
| 平台 | macOS（arm64）实机；JS 侧不写死平台 |

## 自动化

| 套件 | 命令 | 覆盖 |
|---|---|---|
| 插件单测 | `cd plugin && npm test` | 检查点/截断规划（回退、删除单条、删除整轮、撤回）、归档与撤销重放、确认门/空闲检查、Remote 10 方法契约、handoff 纯函数与宿主流程（真实 Cordis + SessionStore + fake LLM）、tidy 策略/存储/回收站/审计/命令/自动检查、Go CLI 调用与 JS 兜底、兼容判定、selfcheck |
| 集成 | `cd plugin && npm run test:integration` | 真实 Cordis + SessionStore + JSONL zstd 持久化（回退/撤销重载）、真实 ToolsService 注册 `kt_handoff` |
| 客户端 | `cd plugin && node --test client/*.test.mjs` | 纯函数、描述符清单、槽位/菜单/设置页注册 |
| Go | `cd vacuum && go test ./...` | zstd 多帧日志读取/截断/备份/锁、`tidy-scan`、`tidy-purge-trash`、CLI |
| 静态 | `cd plugin && npm run lint`（0 errors）；`bash -n scripts/*.sh`；`go vet ./...` | — |

## 真实界面验收（`docs/TEST-PROFILE.md`）

- M1：回退、模型上下文清空、界面隐藏 + 分隔线、刷新/重启仍生效、undo、生成中拒绝、selfcheck。
- 消息级：删除整轮（保留后轮）、撤回重发（仅最后一条用户消息、原文回填不自动发送）。
- 交接：右键弹框（摘要成功 + 降级）、LLM 工具 `kt_handoff`（自动打开新会话）、`/kt-rewind handoff` 子命令。
- 整理：设置页策略保存、预览刷新、批量归档、批量移入回收站、恢复、右键保护/取消保护、右键移入回收站确认框、使用中会话禁止归档/删除。

## 仅自动化覆盖 / 待补真机点验

- 「删除单条」消息行按钮的真机点击（其余三个按钮与图标 tooltip 已真机验证：删除整轮、撤回重发、回退到此）。
- 自动检查定时器实际触发动作、自动删除开启后的自动行为。
- 设置页工作区覆盖编辑、清空回收站/清理到期/永久删除按钮。
- `handoffEnabled=false` / `handoffAutoOpen=false` 的界面行为。
- Go 加速路径在真实实例中的调用（`scripts/build-vacuum.sh --install` 安装后生效；单测与 CLI 实测已过）。

## DSH 升级后检查清单

1. 读新版本变更/API 差异，在隔离测试 profile 试装，不直接装进真实 profile。
2. 若 API 有变：改代码并补测试；确认无误后把新版本号加入 `plugin/lib/compat.mjs` 的 `SUPPORTED_DSH_VERSIONS`，同步 `plugin/package.json` 的 `engines.dsh` 与 `dshWorkshop.compatibility.dshVersions`、`plugin/docs/compatibility.md` 与本文件。
3. 更新 devDependencies 到新版本并 `npm install`，跑全部自动化（上表）。
4. `scripts/create-test-profile.sh --apply`、`scripts/install-plugin.sh --apply`、`scripts/build-vacuum.sh --install --data-dir ~/.dsh-kt-test/kt-rewind`、`scripts/launch-test-profile.sh --apply`。
5. 在测试实例执行 `/kt-rewind selfcheck`，期望全部 `[ok]`（含 `host version`）。
6. 按 `docs/TEST-PROFILE.md` 过一遍真实界面验收清单。
7. 若版本不在白名单：插件会记录警告并停用（不注册命令/工具/Remote、不改会话）；验证通过前保持停用。
