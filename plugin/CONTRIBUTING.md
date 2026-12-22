# Contributing

本项目是 DeepSeek Harness（DSH）的纯插件，源码在仓库 `plugin/`，Go 离线 CLI 在 `vacuum/`。

## 开发环境

- Node 24（`plugin/package.json` 的 `engines.node`）
- Go 1.25（仅 `vacuum/` 与 `scripts/build-vacuum.sh` 需要）
- 已验证宿主：DSH `0.3.0-rc.4`（见 `plugin/lib/compat.mjs`）

## 提交前检查

```sh
cd plugin
npm ci --no-audit --no-fund
npm run verify          # 单测 + 集成 + 客户端 + lint
cd ../vacuum && go test ./... && go vet ./...
```

- 改动行为先补测试（`plugin/test/`、`plugin/client/*.test.mjs`、`vacuum/*_test.go`）。
- Remote 契约：`plugin/lib/wire.mjs` 与 `plugin/client/index.js` 的 `REWIND_INVOCATIONS` 必须同步（由测试校验）。
- 宿主版本白名单只在验证通过后改 `plugin/lib/compat.mjs`、`package.json` 与 `docs/compatibility.md`（并同步 `docs/TEST-MATRIX.md`）。
- 说明文档改动请同步 `plugin/README.md`、`plugin/README-en.md` 与 `CHANGELOG.md`。
- 不要提交 `node_modules`、构建出的 `vacuum/bin/`、凭据、真实用户会话数据。
- CI 配置：仓库根 `.github/workflows/ci.yml`。

## 许可

贡献内容按本项目 `LICENSE`（Apache-2.0）授权；衍生自 `dsh-checkpoint-rewind` 的归属见 `THIRD_PARTY_NOTICES.md`。
