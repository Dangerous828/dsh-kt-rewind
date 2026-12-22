# HANDOFF · dsh-context-rewind

日期：2026-12-21 · 状态：评估完成，尚未开始写代码

## 目标

做一个统一的 DSH 上下文回退插件，把现在散落在多个社区插件里的能力收进一个：

- 对话回滚 / 撤回 / 删除（上下文层面）
- 工作区文件同步恢复
- 消息级操作（删除单条、撤回后重发）
- 可选的检查点时间线与 diff 预览

## 决策

| 角色 | 仓库 | 版本 / 许可 |
|---|---|---|
| 底座 | `ref/dsh-checkpoint-rewind` | 0.6.48 / Apache-2.0 |
| 参考实现（原地截断） | `ref/dsh-rollback` | 0.5.3 / MIT |

选底座的理由：

1. **架构是接缝式的**：provider registry（git / copy 两种快照）、`storageDomain` 持久化、session projection、settings schema、guard checkpoint 都是独立模块，加能力不用拆大文件。
2. **测试最硬**：本机实测 311 个测试全绿，语句覆盖率 95.4%、分支 83.5%，含真实 Cordis + SessionStore 的组装测试和真实 git 往返。
3. **与当前 DSH 对齐**：仓库在 2026-12-21 刚为 DSH 0.3.0-rc.4 提交，正是本机运行版本。
4. **安全边界清楚**：git 只用无副作用原语并做运行时白名单，恢复走显式路径，不 `reset --hard` / `clean`，存储记录有路径穿越与 symlink 防护。

`dsh-rollback` 只作参考：它的 `src/core/truncation-plan.ts` 是「同一会话内原地截断上下文」的最佳范本，底座本身是 fork 子会话，不原地截断。

## 环境事实

- DSH：`0.3.0-rc.4`，desktop profile
- 安装目录：`/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh`
- profile 目录：`/Users/cpuser/.dsh/profiles/desktop`
- Web GUI：`http://127.0.0.1:65412`
- 本机：macOS，Node `24.11.1`，pnpm `11.24.0`
- 已装插件 `@dongasai/dsh-editor`（右侧栏文件编辑器）与本项目无关，不要动它

## 目录

```
/Users/cpuser/Code/dsh-context-rewind/
├── HANDOFF.md
└── ref/
    ├── dsh-checkpoint-rewind/   # 底座，Apache-2.0
    └── dsh-rollback/            # 原地截断参考，MIT
```

两个参考仓都已装好依赖，可以直接跑测试。

## 已验证的质量数据（macOS，Node 24.11.1）

| 项目 | 底座 `dsh-checkpoint-rewind` | 参考 `dsh-rollback` |
|---|---|---|
| 测试 | 311 通过 / 0 失败 | 735 通过 / 2 失败 |
| 失败原因 | — | 均为 macOS `/private/var` 与 `/var` 路径规范化差异 |
| 覆盖率 | 语句 95.4% / 分支 83.5% | 未提供 |
| 构建 | 纯 ESM，无构建步骤 | `pnpm build` 通过 |
| 类型检查 | 无 TS | `pnpm typecheck` 通过 |

## 技术路线

1. **Fork 底座**：把 `ref/dsh-checkpoint-rewind` 复制成项目自己的插件包（`plugin/` 或仓库根），改 `package.json` 的 name / meta / icon，保留 Apache-2.0 许可证与 NOTICE 义务。
2. **加原地截断模式**：移植 `dsh-rollback` 的 `truncation-plan.ts` 思路：
   - 用 `user/message` 携带 positional `replace` surface op 遮蔽目标区间（与官方 compaction 同一原语）
   - 永远不遮 surface node 0（system prompt）
   - 日志只追加，不删事件
   - 与现有的 fork 模式并存：`/rewind --in-place` vs 默认 fork
3. **加消息级删除**：在对话行上提供删除/撤回入口，删除 = surface 遮蔽 + 可选文件恢复，永远不物理删日志。
4. **UI**：底座的设置页时间线与 diff 预览保留；原地截断需要自己的确认弹窗与受影响文件预览。
5. **不变量**（写代码时守住）：
   - 恢复文件前必须确认
   - 只覆盖检查点捕获过的文件，检查点之后新建的文件只报告不删除
   - git 动词白名单，绝不 `reset --hard` / `clean` / 改写 index
   - 所有路径 realpath 规范化后再比较
   - 同一 profile 不要同时装多个回退插件

## 第一个里程碑

最小 PoC：在同一会话里执行一次 `--in-place` 回退，对话被截断、文件被恢复、日志完整可重载。

建议步骤：

```bash
cd /Users/cpuser/Code/dsh-context-rewind
cp -R ref/dsh-checkpoint-rewind plugin
cd plugin
rm -rf node_modules
npm install
npm test                      # 先确认底座在本机全绿
# 然后：
# 1) 读 index.mjs、lib/checkpoints.mjs、lib/providers/
# 2) 读 ref/dsh-rollback/src/core/truncation-plan.ts 与 tests/truncation-plan.test.ts
# 3) 设计 in-place 模式的入口与记录字段
# 4) 先写失败测试，再实现
```

## 坑

- **macOS 路径规范化**：`/var` 实际是 `/private/var` 的符号链接。参考仓的两个失败测试就是没统一 realpath；新代码一律先 `realpath` 再比较。
- **DSH 0.3.0 是破坏性大版本**：Cordis 4.2、工具派发改由根部注册表、会话对象由 `dsh-session-store` 构造。底座已适配 rc.4，参考仓只适配到 rc.1，移植时按底座的 API 写。
- **不要同时安装多个回退插件**：它们都改 surface / 检查点，互相遮蔽会丢上下文。
- **不自动 commit**：除非明确要求。提交信息前缀 `feat:` / `fix:` / `refactor:` / `ui:` / `config:`。
- **不动 profile**：除非要用真实 GUI 验证安装，且先说明。

## 新对话开场白

> 读 `/Users/cpuser/Code/dsh-context-rewind/HANDOFF.md`，从「第一个里程碑」开始。先跑底座测试确认环境，再按「技术路线」做原地截断的最小 PoC。


## 当前状态（2026-12-22 更新）

- M1–M3（原地回退 / 消息级入口 / 离线 vacuum）已在独立测试 profile 验收。
- M5 对话交接、M6 老对话整理已实现并落盘规格：见 `docs/SPEC.md`（「老对话整理」「对话交接」两节）与 ADR 0004/0005、`docs/CONTRACT-host-client.md`。
- 入口：`/kt-rewind handoff [下一段重点]`（别名 `/kt-handoff`）、LLM 工具 `kt_handoff`、侧栏会话右键「交接…/保护对话/立即归档/移入回收站」、设置页「对话整理」标签页、`/kt-rewind tidy …`。
- Go CLI 新增 `tidy-scan` 与 `tidy-purge-trash`；JS 侧有等价兜底。
- 测试：插件单测 + 客户端 + Go 测试全绿；独立测试实例 `~/.dsh-kt-test`（`127.0.0.1:3987`）已真实验收右键交接（摘要成功与降级）、设置页策略保存、批量归档/移入回收站/恢复、右键保护与移入回收站确认弹框。
- 消息级动作补全（Q2 的 A+C）：新增「删除整轮」（用户消息 + 本轮助手/工具结果，后续轮保留）；「撤回重发」仅最后一条用户消息可用（host 亦拒绝非最后一条并提示用删除整轮）。Remote 新增 `deleteTurn(sessionId, seq)`。


## 收尾状态（2026-12-22 上午）

- 插件文档/元数据已换成现行内容：`plugin/README.md`、`README-en.md`、`ARCHITECTURE.md`、`AGENTS.md`、`CHANGELOG.md`、`PRIVACY.md`、`SECURITY.md`、`THIRD_PARTY_NOTICES.md`、`docs/compatibility.md`、`locale/*.json`；删除旧的底座翻译 README/截图/脚本；根目录新增 `README.md`。
- Go CLI 构建/安装：`scripts/build-vacuum.sh [--install] [--data-dir DIR]`；测试 profile 安装到 `~/.dsh-kt-test/kt-rewind/bin/kt-rewind-vacuum`。
- 兼容：`plugin/lib/compat.mjs` 白名单仅 `0.3.0-rc.4`，apply 期版本不匹配则 warn 并停用；selfcheck 增 `host version` 项；`dshWorkshop.compatibility.dshVersions` 收窄为 `["0.3.0-rc.4"]`；新增 `docs/TEST-MATRIX.md`。
- 消息级：新增「删除整轮」`planDeleteTurn` + Remote `deleteTurn`；「撤回重发」仅最后一条真实用户消息可用。
- 未做：检查点时间线/diff 面板（原底座剥离时删除，未补）；侧栏「展开其余」旁整理入口（Q43 C 按推荐未做）。未提交 git。

## 发布与安装状态（2026-12-22）

- 公开仓库：https://github.com/Dangerous828/dsh-kt-rewind （`main`，插件在 `plugin/` 子目录；topics: dsh-plugin / deepseek-harness / dsh）。
- npm：`dsh-kt-rewind@0.1.1` 已于 2026-12-22 发布（最新；账号 johnsonnie；发布通过 npm 11.21 的通行密钥验证 + OTP 完成；0.1.0 为初始发布）。
- 桌面端已安装：`~/.dsh/profiles/desktop` 的依赖为 `dsh-kt-rewind: 0.1.1`（npm 源），bundles 已含 `dsh-kt-rewind`；Go CLI 已装到 `~/.dsh/kt-rewind/bin/kt-rewind-vacuum`；重启桌面 App 后生效。
- 市场：`market/data/plugins/Dangerous828__dsh-kt-rewind--plugin.yml` 已备好；仓库创建于 2026-12-22 03:41 UTC，`awesome-dsh-plugin` 要求满 1 天，最早 2026-12-23 03:41 UTC 后提 PR（合并后 Discover 索引收录）。
- 隔离测试 profile `~/.dsh-kt-test` 已关闭。
