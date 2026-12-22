# 兼容性

## 声明

| 项 | 值 |
|---|---|
| 已验证 DSH 宿主 | `0.3.0-rc.4`（`@deepseek-ai/dsh-session` 版本口径） |
| Node | 24（开发机 24.11.1；`engines.node` 要求 >=24.9 <25） |
| Go（仅 `vacuum/` CLI） | 1.25（`go.mod` 为准） |
| 平台 | macOS 先验收；JS 侧代码不写死平台，Go 侧含 unix/other 锁实现 |

## 运行时行为

- 插件加载时读取 `@deepseek-ai/dsh-session/package.json`：版本可读且不在 `lib/compat.mjs` 的 `SUPPORTED_DSH_VERSIONS`（当前仅 `0.3.0-rc.4`）时记录警告并**停用**（不注册命令/工具/Remote，不改任何会话）。
- 版本读不到时按能力探测继续：必需服务 `sessions`、`commands` 缺失则加载失败；可选服务缺失时相关能力明确报错或降级（storageDomain 缺失 → 命令返回结构化错误；sessionProjections 缺失 → 无 projection 推送）。
- `/kt-rewind selfcheck` 检查：DSH 包存在、宿主版本、session API、storageDomain、sessionProjections、命令注册、Remote 服务、归档目录可写。

## DSH 升级后怎么验

见仓库根 `docs/TEST-MATRIX.md`。简要：更新 `lib/compat.mjs` 白名单与 manifest → 跑全部自动化测试 → 在隔离测试 profile 跑 `docs/TEST-PROFILE.md` 的验收清单 → 用 `/kt-rewind selfcheck` 确认。
