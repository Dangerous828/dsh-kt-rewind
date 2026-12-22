# 独立测试 Profile Runbook（KT Rewind PoC 验收）

> 日期：2026-12-21 · 适用：DSH `0.3.0-rc.4`（macOS）· 脚本：`scripts/create-test-profile.sh`、`scripts/install-plugin.sh`、`scripts/launch-test-profile.sh`
>
> 边界：**只读**桌面 profile 的 provider 配置来源；**不写** `~/.dsh`、`~/.dsh/profiles/desktop`、现有 sessions、`app.asar`；测试实例的数据全部落在独立 `KT_TEST_HOME`（默认 `~/.dsh-kt-test`）。

## 1. 结论速览

| 问题 | 结论 |
|---|---|
| profile 怎么选 | CLI：`dsh --profile <name>`（或 `dsh <name>` 简写），目录 `$DSH_HOME/profiles/<name>`；没有 `DSH_PROFILE` 环境变量。桌面 App 固定启动 `$DSH_HOME/profiles/desktop`，只能用 `DSH_HOME` 改根目录，不能用 CLI 参数换 profile。 |
| 能否并行开桌面实例 | 桌面 App 启动最早阶段调用 `app.requestSingleInstanceLock()`，第二次启动会退出并把焦点交给已有窗口。单实例锁按 Electron `userData` 区分（默认 `~/Library/Application Support/DeepSeek Harness`）；`--user-data-dir` 可改但**未实测**。 |
| 推荐测试实例 | **用同一套自带 CLI 启动独立 `dsh web` 进程**：`DSH_HOME=<测试home> dsh --profile kt-rewind-test --no-open --port 3987`。它是纯 CLI 进程，不碰 Electron 单实例锁，可与正在运行的桌面 App 并行；提供同一套 Web GUI、命令、插件客户端。已在 `/tmp` 实测启动并返回页面（HTTP 200）。 |
| 测试 profile 从哪来 | 用 `--from-default-profile web --dump-config` 初始化自定义 profile（bundles = `@deepseek-ai/dsh-base` + `@deepseek-ai/dsh-web-app`）。注意：直接 `dsh plugin --profile <自定义名> add ...` 初始化只会给 `['@deepseek-ai/dsh-base']`，**没有 Web GUI**。 |
| 本地插件怎么装 | `dsh plugin --profile kt-rewind-test add link:<repo>/plugin`。pnpm 在 profile 目录安装软链，DSH 自动把声明了 `dsh.bundle.patch` 的新依赖追加进 `dsh.profile.bundles` 并校验 patch。脚本从 `plugin/package.json` 动态读取包名（当前 `dsh-kt-rewind@0.1.0`），并清理改名前的旧依赖。 |
| 模型配置来源 | 现行真源是 **`$DSH_HOME/profiles/<profile>/cordis.patch.yml`** 里的 `llm-pi-ai`（providers、`apiKeyEnv`、`baseURL`、models）与 `agent-default-model` 两行；密钥不在 patch 里，按 `apiKeyEnv` 名字经凭据 seam 从 `$DSH_HOME/.credentials.yaml` 的 `refs` 解析。`~/.dsh/settings.yaml` 是旧版一次性导入文件，不是现行真源。 |
| 测试 profile 的 provider 方案 | 脚本只读提取桌面 profile 里 `llm-pi-ai` 与 `agent-default-model` 两段**非密钥** YAML（含密钥字面量则拒绝复制），写入测试 profile 的 `cordis.patch.yml`；测试 home 的 `.credentials.yaml` 是指向 `~/.dsh/.credentials.yaml` 的**软链**（不复制、不打印明文）。Magpie 网关 `127.0.0.1:3425` 已在监听。 |
| mock/echo provider | 自带包里**没有** mock/echo LLM provider（只有 `dsh-llm-pi-ai`、`dsh-llm-deepseek*`、`dsh-llm-retry`）。真实会话验收需真实 provider（Magpie 网关）或用户自配的 OpenAI 兼容端点。 |

## 2. Profile 选择机制（静态证据）

源码来自 `/Applications/DeepSeek Harness.app/Contents/Resources/app.asar`（只读解析 asar header 提取到 `/tmp/dsh-env-probe` 查看，未改 App）：

- **CLI 入口**：`Contents/Resources/runtime/cli/bin/dsh` 设 `ELECTRON_RUN_AS_NODE=1` 后运行 `dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js`，再转 `dsh/lib/bin-*.js`。
  - 参数：`--profile <name>`、`--from-default-profile <name>`、`--patch <path>`（可重复）、`--dump-config`、`--dump-default-config`、`--dump-config-schema`；`plugin` 子命令转发 pnpm：`dsh plugin --profile <name> <pnpm args...>`。
  - `desktop` 是保留名：启动路径一律拒绝（`profile "desktop" is managed exclusively by the Electron application`）；只有桌面自带 CLI 的 `plugin` 子命令带 `manageDesktopProfile: true` 才能管理它。
- **$DSH_HOME**：`dsh-home-paths` 的 `resolveDshHome` 优先级为显式配置 > `$DSH_HOME`（空/纯空白视为未设置）> `~/.dsh`。未发现 `DSH_PROFILE` 或类似环境变量。
- **桌面 Electron Main**（asar 内 `lib/main.js`）：
  - `resolveDesktopPaths(dshHome = resolveDshHome())` 返回 `profile = join(dshHome, "profiles", "desktop")`、`lock = join(profile, "lock")`。`DSH_DESKTOP_DSH_DIR` 只在开发模式（未打包）生效。
  - 启动 Host 子进程时环境为 `{ ...hostEnvironment, DSH_CLIENT_VERSION }`；`hostEnvironment` 来自登录 shell 探测的合并结果，但 `mergeLoginShellEnvironment` 明确跳过登录 shell 里的 `DSH_*` / `ELECTRON_*`，**继承的 `DSH_HOME` 保留并传给 Host**。
  - Host 入口（`dsh-desktop-host/lib/index.js`）写死 `profile: "desktop"`，`projectDir` 由 Electron argv 传入，即上面的 `$DSH_HOME/profiles/desktop`。
- **单实例**：`lib/main.js` 顶层 `claimDesktopSingleInstance(app, ...)` → `application.requestSingleInstanceLock()`；拿不到锁就 `app.quit()`，已有实例收到 `second-instance` 后聚焦主窗口。锁跟随 Electron `userData`（本机存在 `~/Library/Application Support/DeepSeek Harness`）。Electron Framework 二进制含 `user-data-dir` 字符串，且 `main.js` 未调用 `app.setPath`，因此 `--user-data-dir=<dir>` 理论上可隔离锁与设置；**本次未真实启动 GUI 验证**，只作为备选（见 §7）。
- **CLI 表层**：官方模板 `web = [@deepseek-ai/dsh-base, @deepseek-ai/dsh-web-app]`，`headless = [@deepseek-ai/dsh-base, @deepseek-ai/dsh-headless]`。`dsh web` 就是 `dsh --profile web`，打印 `dsh web: http://127.0.0.1:<port>/?token=<进程token>`，默认会开浏览器，`--no-open` 关闭。

## 3. Profile 结构（`~/.dsh/profiles/desktop` 只读对照）

| 文件/目录 | 作用 |
|---|---|
| `package.json` | `private: true`；`dependencies` 是已装包（含 `link:`/`file:` 本地包）；`dsh.profile.bundles` 是有序 bundle 层列表（桌面 profile 有 base、web-app、desktop-host、各社区插件等）。 |
| `cordis.yml` | 空根 `[]`；每次启动由 launcher 重写为空，仅作 Loader 根锚点。 |
| `cordis.patch.yml` | profile 自己的用户层：按 id 覆盖配置、disabled、insert 行等；`!!js` 表达式可用。 |
| `pnpm-workspace.yaml` | pnpm 设置（`packages: [.]`、`nodeLinker: hoisted`、`autoInstallPeers: false`、构建白名单等）。 |
| `node_modules/`、`pnpm-lock.yaml` | pnpm 安装产物；`link:` 包是软链（改插件源码后重启进程即生效）。 |
| `$DSH_HOME/cordis.patch.yml` | home 级用户层，套在该 home 下**每个** profile 之上；隔离 `DSH_HOME` 不会加载它。 |
| `$DSH_HOME/.credentials.yaml` | 凭据引用存储（`refs`/`records`）；按 `DSH_HOME` 共享。 |
| `$DSH_HOME/sessions/` | 会话日志根（`dsh-base` 的 `session-persistence-jsonl.root = dshHomePath('sessions')`），按 `DSH_HOME` 共享。 |

**组合顺序**：`dsh.profile.bundles` 中每个 bundle 的 patch 层（按列表顺序）→ profile 的 `cordis.patch.yml` → `--patch` 覆盖层。`--dump-config` 打印合成结果。

**本地插件装配**：`plugin/package.json` 的 `dsh.bundle.patch: "./cordis.patch.yml"` 指向的 patch 当前为：

```yaml
- insert:
    - id: kt-rewind
      name: dsh-kt-rewind
      config: { enabled: true, confirmVia: auto }
```

`dsh plugin --profile kt-rewind-test add link:<plugin>` 之后（实测）：

- `package.json`：`dependencies["dsh-kt-rewind"] = "link:/Users/cpuser/Code/dsh-context-rewind/plugin"`，`dsh.profile.bundles` 追加 `dsh-kt-rewind`；
- `node_modules/dsh-kt-rewind` → 插件目录软链；
- `--dump-config` 输出含 `# == dsh-kt-rewind` 与 `- id: kt-rewind / name: dsh-kt-rewind`；
- pnpm 会打印一条 peerDependencies 警告（`link:` 不从目标 node_modules 解析 peer）——属预期：DSH 的 profile-resolution 会把 `@deepseek-ai/*` 解析回安装运行时，插件自身 `node_modules` 也在。

## 4. 测试 profile 的模型 / provider 配置

**来源（只读了解，不含任何密钥值）**

- `~/.dsh/profiles/desktop/cordis.patch.yml` 中：
  - `- id: llm-pi-ai`（`@deepseek-ai/dsh-llm-pi-ai`）：`providers` 下若干路由（如 `magpie`、`magpie-responses`、`magpie-anthropic`），字段为 `apiKeyEnv: MAGPIE_GATEWAY_KEY`、`api: openai-completions|openai-responses|anthropic-messages`、`baseURL: http://127.0.0.1:3425/v1`（Anthropic 协议为 `http://127.0.0.1:3425`）、`models` 列表、`streamIdleTimeoutMs`、`defaultMaxTokens`。**没有字面密钥**。
  - `- id: agent-default-model`：`provider: magpie` + 某个默认 `model`（提取时以桌面 profile 当前值为准）。
- 密钥：`$DSH_HOME/.credentials.yaml` 的 `refs` 中有 `MAGPIE_GATEWAY_KEY`（另有 `~/.dsh/.env` 同名环境回退）。`apiKeyEnv` 是凭据引用名，按请求经 credentials seam 解析；`dsh-llm-pi-ai` 文档明确配置里不放密钥。
- `~/.dsh/settings.yaml`：`dsh-settings` 启动时会把旧版 `settings.yaml` 导入一次并改名为 `settings.yaml.imported`；现行读写都在 profile 的 `cordis.patch.yml`。
- 自带包无 mock/echo provider；Magpie 网关（`127.0.0.1:3425`）本次探测在监听且 `/v1/models` 返回 200。

**测试 profile 做法（脚本自动完成）**

1. `scripts/create-test-profile.sh --apply` 只读扫描桌面 `cordis.patch.yml`，按顶层 `- id:` 边界截出 `llm-pi-ai` 与 `agent-default-model` 两段（拒绝任何 `sk-…` / `Bearer …` / 字面 `apiKey:` 内容，不打印值），写入 `$KT_TEST_HOME/profiles/kt-rewind-test/cordis.patch.yml` 的受管块（带 `# >>> kt-rewind-test provider config >>>` 标记）。
2. `$KT_TEST_HOME/.credentials.yaml` 创建为 `~/.dsh/.credentials.yaml` 的软链：复用已保存的 `MAGPIE_GATEWAY_KEY` 引用，不复制文件、不落明文到脚本/文档。凭据文件仍只有一份，测试实例以只读方式解析。
3. 因为 `DSH_HOME` 指向独立目录：会话写入 `$KT_TEST_HOME/sessions`、存储域写入 `$KT_TEST_HOME/storages`、插件归档默认写入 `$KT_TEST_HOME/kt-rewind`（`resolveDataDir` 优先级：`config.dataDir` > `KT_REWIND_HOME` > `$DSH_HOME/kt-rewind` > `~/.dsh/kt-rewind`），home 级 patch 不加载，desktop profile 与现有 sessions 均不被读写。
4. 若桌面 provider 配置变了：`scripts/create-test-profile.sh --apply --refresh-provider` 重生成受管块；或在测试实例的「设置 → 模型」里改（注意：改密钥会通过软链写到共享凭据文件，验收时不要改密钥）。

## 5. 脚本用法（默认 dry-run，`--apply` 才写/启动）

```bash
cd /Users/cpuser/Code/dsh-context-rewind

# 1) 只读预演（不创建任何目录/文件）
scripts/create-test-profile.sh
scripts/install-plugin.sh
scripts/launch-test-profile.sh

# 2) 实际创建隔离 home + profile（默认 ~/.dsh-kt-test）
scripts/create-test-profile.sh --apply
# 想用完即删：KT_TEST_HOME=/tmp/kt-rewind-test scripts/create-test-profile.sh --apply

# 3) 安装本地插件（幂等；读 plugin/package.json 当前包名）
scripts/install-plugin.sh --apply

# 4) 前台启动隔离测试实例（Ctrl-C 停止）
scripts/launch-test-profile.sh --apply            # 默认 127.0.0.1:3987
# 换端口：scripts/launch-test-profile.sh --apply --port 3988
```

- 环境变量：`KT_TEST_HOME`（默认 `~/.dsh-kt-test`）、`KT_TEST_PORT`（默认 `3987`）、`DSH_APP` / `DSH_BIN`、`KT_PLUGIN_DIR`（默认 `<repo>/plugin`）、`KT_DESKTOP_PATCH`。
- 安全守卫（`scripts/lib/common.sh`）：`KT_TEST_HOME` 解析后若等于/位于 `~/.dsh`、`~/.dsh/profiles/desktop`、`$HOME`、`/`，或包含 `~/.dsh`，直接拒绝；profile 名固定 `kt-rewind-test`，拒绝 `desktop`。
- `install-plugin.sh --apply` 幂等：已是最新时 pnpm 输出 `Already up to date`；会移除指向同一插件目录但包名已变的旧依赖（防止两个回退插件同时挂载）；装完校验 `package.json` 依赖/bundles 与 `--dump-config`。
- `install-plugin.sh --apply --remove` 从测试 profile 卸载插件。
- 卸载/清理：先 Ctrl-C 停测试实例，再 `rm -rf "${KT_TEST_HOME:-$HOME/.dsh-kt-test}"`（仅删除隔离 home；脚本不会自动删）。

## 6. 真实 GUI 验收步骤（M1 PoC，对应 SPEC 测试决策）

前置：桌面 App 可继续运行；测试实例是独立 `dsh web` 进程。在 GUI 新建会话时把工作区选为一个空临时目录（如 `/tmp/kt-rewind-ws`），不要选真实仓库。若 bash 工具触发审批，在 GUI 点允许。

1. **启动**：`scripts/launch-test-profile.sh --apply`，终端打印 `dsh web: http://127.0.0.1:3987/?token=…`；把整条 URL 粘到浏览器（token 是进程级凭据，不要外传）。页面加载出 DeepSeek Harness 即成功。确认模型选择器/默认模型为 `magpie`（来自 `agent-default-model`）。
2. **第 1 轮（保留暗号）**：发送 `请记住暗号 KT-ALPHA-4102，只回复“收到”。` 等回复完成。
3. **第 2 轮（将被回退：含暗号 + 工具调用）**：发送 `请记住暗号 KT-BRAVO-9377。然后用 bash 工具执行 echo KT-TOOL-OK 并把输出告诉我。` 等助手回复与工具调用/结果完成，确认结果含 `KT-TOOL-OK`。
4. **第 3 轮（回退后仍保留）**：发送 `请记住暗号 KT-CHARLIE-5580，只回复“收到”。` 等回复完成。
5. **列检查点**：输入 `/kt-rewind`（或 `/kt-rewind list`）。期望列出本会话检查点：短号 `#1/#2/#3`、时间、各条用户消息摘要；确认 `#2` 对应第 2 条消息。
6. **回退到第 2 条消息前**：输入 `/kt-rewind 2`。期望先出现确认信息（将影响多少条消息、seq 区间、会先归档并可用 `/kt-rewind undo` 撤销）；先取消一次确认无副作用，再次执行并确认。期望成功反馈类似「已回退到检查点 #2 之前：影响 N 条消息（区间 seq a..b，marker seq m）…」。
7. **验证模型上下文（暗号测试）**：新发一轮 `不要使用任何工具，只根据当前对话上下文回答：三个暗号分别是什么？不确定的就说不知道。` 期望模型只说出 `KT-ALPHA-4102` 与 `KT-CHARLIE-5580`，**不出现 `KT-BRAVO-9377`**；若说出 BRAVO 即失败（上下文未真正移除）。可选：在测试实例终端日志/调试器或 headless 集成测试里检查 `deriveMessages()` 不再含第 2 轮节点、surface 含 replace 标记事件。
8. **界面检查（M2 客户端项）**：期望第 2 轮用户消息、助手回复、工具调用与结果行被隐藏，原位置显示「已回退到此处」分隔线。若当前构建尚未包含客户端隐藏/分隔线（M1 只做宿主链路），记录为「M2 待验收」，不阻断宿主上下文项。
9. **刷新**：浏览器刷新页面（F5）→ 回退仍生效（旧消息仍隐藏、模型仍不知 BRAVO）。
10. **重启**：Ctrl-C 停测试实例 → 再 `scripts/launch-test-profile.sh --apply`（token 会变，用新打印 URL）→ 打开同一会话 → 回退仍生效。
11. **只追加验证**：回退前后 `ls -la "$KT_TEST_HOME/sessions"` 对应会话文件只增不减；`/kt-rewind archive list` 能看到归档条目，归档落在 `$KT_TEST_HOME/kt-rewind`；旧事件仍在磁盘日志（不要手工编辑日志）。
12. **撤销**：输入 `/kt-rewind undo`。期望归档事件被重新追加回会话，界面在回退标记之后重新显示被回退消息；再问 `刚才被回退那轮让你记住的暗号是什么？` → 模型应能说出 `KT-BRAVO-9377`。再次 `/kt-rewind undo`（无可撤销归档）应明确提示不可用。
13. **生成中拒绝**：发一个耗时轮次（例如让助手用 bash 执行 `sleep 20`，或写长文），趁生成/工具执行中立即发送 `/kt-rewind 1`；期望被拒绝并提示会话正忙，且不追加回退事件、不改上下文（M2 消息行按钮此时应禁用）。空闲后同一命令可正常执行。
14. **兼容自检**：输入 `/kt-rewind selfcheck`，期望通过并报告 DSH 版本/核心 API 能力探测结果。失败时保存完整输出，不要继续在该会话上做写操作。
15. **结束**：Ctrl-C 停测试实例；需要时 `rm -rf "$KT_TEST_HOME"`。桌面 App 与 desktop profile 全程未被脚本改动。

## 7. 替代验证路径（明确标注）

- **首选已覆盖**：上面的 `dsh web` 隔离实例本身就是真实 GUI（浏览器界面 + 真实 provider + 插件客户端），不需要 Electron 并行实例。已在 `/tmp` 实测：启动 4 秒内打印 URL，`curl -L -c cookies` 最终 HTTP 200、`<title>DeepSeek Harness</title>`（51,832 字节页面）。
- **Electron 隔离实例（未实测，仅静态推断，不推荐作为主路径）**：Electron Main 固定 boot `$DSH_HOME/profiles/desktop`，所以要在隔离 home 里准备 `profiles/desktop`（bundles 需含 `@deepseek-ai/dsh-base`、`@deepseek-ai/dsh-web-app`、`@deepseek-ai/dsh-desktop-host`，再装插件），再以 `DSH_HOME="$KT_TEST_HOME" "/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness" --user-data-dir="$KT_TEST_HOME/electron-userdata"` 启动。单实例锁按 userData 区分，`--user-data-dir` 在 Electron Framework 中存在字符串但本次未启动 GUI 验证；若仍聚焦到现有桌面窗口就放弃此路径。**不要**用 `dsh --profile desktop`（被拒绝）。
- **headless CLI**：`dsh --profile headless "<task>"` 是一次性任务，无交互式后续、无 GUI，且随附 headless profile 禁用托管凭据存储（保存的密钥不生效，只用环境/`.env`）；不能替代 `/kt-rewind` 交互与界面验收。可作为脚本化冒烟，但需另建 headless 自定义 profile 并配 provider。
- **集成测试**：`cd plugin && npm test`（`node --test "test/**/*.test.mjs"`）；`npm run test:integration` 指向 `test/integration/kt-rewind-headless.test.mjs`（本次查看时该文件尚未落地，由插件开发补齐后可用）。

## 8. 本次实测记录（全部在 `/tmp`，未写真实 `~/.dsh`）

- `dsh --version` → `0.3.0-rc.4`；`--help` 列出 `--profile`、`--from-default-profile`、`--patch`、`--dump-config`、`plugin --profile`。
- `/tmp/kt-probe-home`：`dsh --profile kt-rewind-test --from-default-profile web --dump-config` 生成 `package.json`（bundles base+web-app）、`cordis.yml`、`cordis.patch.yml`、`pnpm-workspace.yaml`，dump 1429 行。
- 同 home `dsh plugin --profile kt-rewind-test add link:…/plugin` 退出 0：依赖入 `package.json`、`dsh-kt-rewind` 入 bundles、`node_modules` 出现软链；`--dump-config` 出现 `# == dsh-kt-rewind` 行。
- `/tmp/kt-script-test`（脚本全流程）：`create-test-profile.sh --apply` 生成 120 行非密钥 provider 块；凭据软链创建；`install-plugin.sh --apply` 校验通过；重跑均幂等；`--remove` 后依赖清空、bundles 恢复两项，再 add 成功；`--refresh-provider` 成功；守卫拒绝 `KT_TEST_HOME=~/.dsh` 与 `$HOME`。
- `launch-test-profile.sh --apply --port 3989` 启动后：`curl -L` 跟随 token 登录得到 HTTP 200、`<title>DeepSeek Harness</title>`；进程已清理，无残留监听。
- 真实 `~/.dsh/profiles` 未出现 `kt-rewind-test`，`~/.dsh-kt-test` 不存在；桌面 App 进程仍在运行。期间观察到 `~/.dsh/profiles/desktop/cordis.patch.yml` 的 mtime 在 18:45:10 变化（运行中的桌面 App/用户设置写入所致），本任务所有命令仅只读该文件，未向其写入。

## 9. 未确认 / 风险

- Electron `--user-data-dir` 并行实例未做真实 GUI 启动验证（静态证据：Electron Framework 含 `user-data-dir`，`main.js` 未 `setPath`）；主路径用独立 `dsh web` 进程绕开该问题。
- 测试实例依赖本机 Magpie 网关（`127.0.0.1:3425`）与 `~/.dsh/.credentials.yaml` 中 `MAGPIE_GATEWAY_KEY`；网关未启动或凭据被清除时模型请求会失败（`MISSING_CREDENTIAL` 等），与插件无关。
- 凭据文件是软链共享：在测试 GUI 的模型设置里修改/清除密钥会作用到真实 `~/.dsh/.credentials.yaml`。验收期间只读使用，不改密钥；若需完全隔离，可另建测试 home 自己的 `.credentials.yaml`（不要从脚本/文档复制明文）。
- 插件仍由开发同事并行改动（当前 `dsh-kt-rewind@0.1.0`，`test/integration/kt-rewind-headless.test.mjs` 尚未出现）；脚本按 `plugin/package.json` 动态取包名与 patch 路径，改名无需改脚本。

## 10. M1 PoC 实测验收记录（2026-12-21，独立测试实例 127.0.0.1:3987）

测试 home：`~/.dsh-kt-test`（desktop profile 与真实 sessions 未动）。会话 `session-e6bc0469-9f56-413f-87dc-d513bd02b3b6`：
3 轮消息（第 1 轮含 1 次真实工具调用 `echo KT-TOOL-1`，暗号 KT-ALPHA-4102 / KT-BRAVO-9377 / KT-CHARLIE-5580）。

| 验收项 | 结果 | 证据 |
|---|---|---|
| 自动检查点只记真实用户消息 | 通过 | 修复 source.kind 过滤后，新会话 3 条检查点对应 3 条真实用户消息（seq 8/31/39），宿主注入的 runtime-context/skill-catalog/time-context 不再计入 |
| `/kt-rewind 2` 原地回退 + 确认门 | 通过 | 弹出确认卡片（Rewind/Cancel），确认后返回「已回退到检查点 #2 之前：影响 4 条消息（区间 seq 31..40，marker seq 46）」 |
| 模型上下文真清掉被回退消息 | 通过 | 回退后新发提问「你之前收到过哪些 KT- 确认码」，模型只回复「不知道」（被回退的 BRAVO/CHARLIE 不再可见，ALPHA 为回退点之前消息未泄露） |
| 界面隐藏旧行 + 分隔线 | 通过 | `[data-chat-node-key]` 中 seq 31..40 的节点 `display:none`；`16:kt-rewind-markerkt-rewind:46` 渲染「已回退到此处」 |
| 日志只追加 + 投影 | 通过 | 事件数 47 未减，旧事件仍在；projection `kt-rewind` = `{version:1,hidden:[{startSeq:31,endSeq:40,markerSeq:46}]}`；归档 index 记录区间与 marker |
| undo | 通过 | 归档重放进新 turn：4 条归档消息（user/assistant ×2）重新可见，界面恢复显示 BRAVO/CHARLIE 两条回复，归档标记 undone |
| 重开/刷新仍生效 | 通过（自动化） | 真实 JSONL zstd 持久化后端重载回归 `test/integration/kt-rewind-reload.test.mjs`：回退后关闭上下文、全新上下文重开同一会话，日志通过完整校验，回退仍生效、可继续对话；undo 重放同样可重开 |
| 生成中拒绝 | 通过（自动化） | 单测 + 集成测试：开放 turn/step 时命令与 Remote 均拒绝，不询问确认、不追加事件 |
| 兼容自检 | 通过 | `/kt-rewind selfcheck`：DSH packages、session API、storageDomain、sessionProjections、command、remote service、archive dir 逐项 ok |

过程中发现并修复的问题：
1. 自动检查点把宿主注入的 `user/message`（runtime-context/skill-catalog/time-context）当成用户消息记录 → 只记录 `source.kind === 'user'`；注入消息也不能作为回退/删除/撤回目标。
2. 真实会话里 undo 原样重放归档事件导致重载时持久化校验失败（assistant/message 不在打开的 turn/step 内）→ 改为结构化重放 `lib/replay.mjs`：在新 turn 内重放归档消息（user → assistant + tool/call + tool/result，工具调用不完整的助手消息降级为文本），并新增真实 JSONL 持久化重载回归测试。
3. 测试 harness 的 `runTurn` 工具结果原本没有对应的 tool-call 声明，与真实会话不符 → 补齐 assistant 的 tool-call 块 + tool/call 事件。
4. 修复前产生的会话 `session-e6bc0469…` 因旧版 undo 重放已损坏，属于修复前测试产物，已从隔离测试 home 删除；新会话 `session-2081bf22…` 回退 + undo 后重启测试实例，GUI 正常加载（无「历史加载失败」），回退标记与重放消息都在。

已知限制（如实记录）：
- 界面隐藏依赖 DOM 属性 `data-chat-node-key`，DSH 改结构时会自动降级为灰显徽标（客户端自检 700ms）。
- 撤销后归档消息显示在「已回退到此处」标记之后（回退痕迹保留），且重放的用户消息以 source.kind='user' 重新出现；undo 不产生新检查点。
- 会话仍处于打开状态时重开验证通过；测试实例重启后浏览器需重新走 token 登录（测试实例的 token 每次启动不同）。


## M5/M6 真实验收记录（2026-12-22，独立测试实例 ~/.dsh-kt-test :3987）

1. 侧栏会话右键菜单出现「交接… / 保护对话 / 立即归档 / 移入回收站」（`sidebar.workspaces.session.menu.item`）。
2. 「交接…」弹框可填「下一段重点」；冷会话（KT-ALPHA）交接成功：新会话「交接 · 仅回复确认码 KT-ALPHA-4102」自动创建、首条消息含交接正文 + 下一步任务、界面自动跳转；当时默认模型（Trae CN）限流，走降级节选并提示「自动摘要失败，已降级为最近对话节选（模型返回空摘要）」。
3. 切换测试 profile 默认模型到 `magpie / opencode-go/deepseek-v4.1-flash` 后再次右键「执行命令并回复确认」→「交接…（验证模型摘要成功路径）」：新会话「交接 · 执行命令并回复确认」首条消息为按 `/handoff` 规范生成的结构化摘要（目标 / 当前状态 / 已决事项 / 关键文件与资料 / 下一步…），自动跳转成功。
4. 设置页出现「对话整理」标签：全局策略可编辑保存（state.json + audit 记录 policy），待处理预览随刷新/阈值更新；待归档 1 个 → 归档… → 确认归档 → 侧栏隐藏（官方归档）；待删除显示已归档候选 → 移入回收站… → 确认 → 会话目录整目录移入 `kt-rewind/trash/<id>/session`（manifest 完整）；「恢复」把目录移回原路径。
5. 右键「保护对话/取消保护」动态切换并写入 state.json；对受保护/使用中的会话，右键归档/移入回收站禁用并给出原因；归档会话右键「移入回收站」弹确认框（显示数量与约 45.6 KB）并成功软删。
6. 自动检查 timer（5 秒后一次 + 间隔）正常运行，不阻塞进程退出。

环境备注：测试 profile 的 `agent-default-model` 在验收时临时改为 `opencode-go/deepseek-v4.1-flash`（Trae CN 429 限流）；原配置备份在 `/tmp/kt-test-cordis.bak.yml`。

7. 放开浏览器控制后补测（2026-12-22 01:05）：在「交接 · 执行命令并回复确认」里让模型调用 `kt_handoff`（handoff=「## 目标\n验证 LLM 主动发起交接工具」、task=新对话只回复 `KT-HANDOFF-TOOL-OK 已收到。`、title=「工具交接测试」）→ 新会话「工具交接测试」自动创建、首条消息为交接正文 + 下一步任务、界面自动跳转；新会话自动跑完并回复 `KT-HANDOFF-TOOL-OK 已收到。`；来源会话日志确认写入 `plugin:kt-rewind/handoff`（ignorable，`open:true`，`to` 指向新 session）。
8. 补测 `/kt-rewind handoff 子命令真实测试`：在当前会话执行该子命令 → 新会话「交接 · 工具交接测试」生成结构化摘要、下一步任务为「子命令真实测试」并自动跳转（`/kt-handoff` 为同一处理器别名；`/kt-rewind tidy` 保持不变）。

9. 消息级动作真机点击（2026-12-22 01:20–01:22，新会话「仅回复确认，勿调用工具」两轮 TURN-ONE/TURN-TWO）：
   - 第 1 轮用户行动作组只显示「删除整轮 / 删除单条 / 回退到此」，不再出现「撤回重发」；第 2 轮（最后一条）用户行动作组显示「撤回重发 / 删除整轮 / 删除单条 / 回退到此」。
   - 点第 1 轮「删除整轮」→ 确认框（说明 + 原文预览 + 消息序号 + 只影响上下文/日志只追加）→「确认删除整轮」→ toast「已删除整轮（影响 5 条）」；界面只剩第 2 轮消息与「已回退到此处」分隔线，未归因后续轮次保留；动作组刷新后仍正常。
   - 点第 2 轮「撤回重发」→「确认撤回」→ toast「已撤回，原文已回填到输入框（未发送）」，输入框内容为原消息「只回复：TURN-TWO-OK 已收到。不要调用任何工具。」且未自动发送。
   - 测试用例补 `planDeleteTurn` / `isLastRealUserMessage` 纯函数、Remote `deleteTurn`（影响 3 条保留后轮）与「非最后一条用户消息撤回被拒」。

10. 收尾更新后重启（2026-12-22 10:28）：测试实例已加载最新构建，`/kt-rewind selfcheck` 输出 PASS，含新增项 `[ok] host version: dsh-session@0.3.0-rc.4` 与 `[ok] remote service: ktRewind (10 methods: …deleteTurn…)`；设置页「对话整理」恢复默认 30/30/7、自动归档开、自动删除关；Go CLI 已由 `scripts/build-vacuum.sh --install --data-dir ~/.dsh-kt-test/kt-rewind` 安装到 `kt-rewind/bin/kt-rewind-vacuum`，`resolveGoCliPath` 解析到该路径（source=dataDir），实测 `tidy-scan ~/.dsh-kt-test/sessions` 返回 6 个会话。

11. 消息按钮图标化与「回退到此」语义（2026-12-22 10:50–10:52，测试 profile 默认模型 `magpie-responses / opencode-go/subq-savant-1.4-free`，界面显示「SubQ Savant 1.4 Free · OpenCode Go」）：
   - 消息行动作全部为图标按钮（无可见文字），`aria-label` 与 `data-tip` 为中文；悬停/聚焦时显示中文 tooltip（实测悬停「回退到此」显示 `回退到此`，`::after` content/opacity=1）。尺寸/间距对齐原生动作按钮：按钮 28×28、padding 6px、圆角 8px、SVG 渲染 15×15、按钮间距 8px、与原生 copy 按钮的容器间距 8px（computed 与 getBoundingClientRect 实测一致）。
   - 「回退到此」改为保留选中消息：新会话「REWIND-KEEP-TEST 回退保留测试」1 轮问答后，点用户消息的「回退到此」→ 确认框（保留这条…只移除它之后的对话）→ toast「已回退到此消息（移除其后 5 条）」；界面仍显示该用户消息，助手回复被隐藏并出现「已回退到此处」分隔线。命令 `/kt-rewind <短号>` 仍是回退到检查点之前。
   - 磁盘核对：用户测试会话 `session-3e5fd5c4-cbfb-4b46-813e-1de963ba8f43` 文件 219,781 字节 / 92 条事件，被隐藏的原事件（#9/#15/#36/#43/#51/#54/#62/#65/#73/#77）仍在磁盘，标记 #46/#57/#68/#80 为 replace；新测试会话 `session-be9e4795-…` 47,395 字节，`replace #22: 10..18`，被删的注入上下文与助手回复 #18 仍在日志里。活跃会话的隐藏事件目前不自动物理清理；整会话进回收站后按保留期到期清理（现有回收站条目 9269b7f4… 到期 2026-12-29 00:55:12，之后首次自动检查物理删除）。
