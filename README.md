# KT Rewind · 对话上下文回退与整理

GitHub：[Dangerous828/dsh-kt-rewind](https://github.com/Dangerous828/dsh-kt-rewind) · npm：`dsh-kt-rewind@0.4.0`

生产安装：`dsh plugin --profile desktop add dsh-kt-rewind@0.4.0`（装完重启 DSH 桌面端）；或见 [`plugin/README.md`](plugin/README.md#安装生产)。

DeepSeek Harness（DSH）纯插件：在同一个会话里原地回退、删除、撤回重发；用设置开关接管原生压缩、自定义触发百分比（如 40/50/67/10，用户自填）、按指南文档与自定义保留要求生成压缩交接文档并按需取回原始证据；把对话交接为新会话；整理老对话。只针对对话消息，不改工作区文件、git、宿主代码/配置，不做 fork（本插件自身开关经 DSH Settings 保存）。

- 插件源码与使用说明：[`plugin/README.md`](plugin/README.md)
- 规格与已定决策（Q1–Q52）：[`docs/SPEC.md`](docs/SPEC.md)
- 宿主/客户端契约：[`docs/CONTRACT-host-client.md`](docs/CONTRACT-host-client.md)
- 测试环境与真实验收记录：[`docs/TEST-PROFILE.md`](docs/TEST-PROFILE.md)
- 测试矩阵与 DSH 升级检查清单：[`docs/TEST-MATRIX.md`](docs/TEST-MATRIX.md)
- 架构决策：[`docs/adr/`](docs/adr/)，术语：[`GLOSSARY.md`](GLOSSARY.md)，接手说明：[`HANDOFF.md`](HANDOFF.md)
- Go 离线日志/整理批处理 CLI：[`vacuum/README.md`](vacuum/README.md)

## 长上下文基准测试

![长上下文主动压缩基准测试](plugin/assets/compaction-benchmark-subq.png)

基于 SubQ Savant 1.4 Free（4M 上下文窗口）的多工具项目负载测试：在 142M–184M 累计处理 token 与多轮主动交接压缩下，单请求上下文峰值保持在 38 万 token 以内，初始系统提示词与核心工作规则完整保留（详见 [`plugin/README.md`](plugin/README.md#基准测试长上下文主动压缩)）。

## 目录

| 路径 | 内容 |
|---|---|
| `plugin/` | 插件本体（宿主 `index.mjs` + `lib/`，客户端 `client/index.js`，测试 `test/`、`client/*.test.mjs`） |
| `vacuum/` | Go CLI `kt-rewind-vacuum`（`inspect` / `vacuum` / `tidy-scan` / `tidy-purge-trash`） |
| `scripts/` | 隔离测试 profile（`create-test-profile.sh` / `install-plugin.sh` / `launch-test-profile.sh`）与 Go 构建安装（`build-vacuum.sh`） |
| `docs/` | 规格、契约、ADR、测试记录/矩阵 |

## 快速开始（隔离测试 profile，不碰桌面 profile）

```sh
scripts/create-test-profile.sh --apply
scripts/install-plugin.sh --apply
scripts/build-vacuum.sh --install --data-dir ~/.dsh-kt-test/kt-rewind   # 可选：启用 Go 加速
scripts/launch-test-profile.sh --apply                                   # 前台运行，打印带 token 的 URL
```

真实 profile 安装与配置见 [`plugin/README.md`](plugin/README.md)。

## 测试

```sh
cd plugin && npm test && npm run test:integration && node --test client/*.test.mjs
cd ../vacuum && go test ./...
```

已验证宿主：DSH `0.3.0-rc.4`（Node 24，macOS；Go 1.25）。许可证 Apache-2.0，保留底座归属（见 `plugin/LICENSE`、`plugin/THIRD_PARTY_NOTICES.md`）。
