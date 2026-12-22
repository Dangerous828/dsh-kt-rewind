# Third-party notices

dsh-kt-rewind 基于 `dsh-checkpoint-rewind` 0.6.48（Apache-2.0，PerryLink/dsh-checkpoint-rewind）的会话插件骨架改编而来，保留其 Apache-2.0 许可与归属；已剥离工作区/git/config/fork 相关代码并新增回退/交接/整理能力。详见 `LICENSE`。

运行时依赖：Node.js 内置模块与 `zod`（MIT，https://github.com/colinhacks/zod）；`@deepseek-ai/*` 包由 DSH 宿主提供。
Go CLI（`../vacuum`）使用 `github.com/klauspost/compress`（BSD-3-Clause，zstd 实现）。

原始 `dsh-checkpoint-rewind` 的 README 与截图版权归原作者；本包中的说明文档为 KT Rewind 重新编写。
