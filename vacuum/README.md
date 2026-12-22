# kt-rewind-vacuum

离线 vacuum CLI（M3）：在会话关闭 / DSH 退出后，物理截掉 DSH v4 会话日志的尾部事件，保留 header 与连续前缀。

## 构建与测试

```sh
cd vacuum
go build -o kt-rewind-vacuum ./cmd/kt-rewind-vacuum
go test ./...
go vet ./...
```

依赖：`github.com/klauspost/compress v1.21.0`（纯 Go zstd，经 `proxy.golang.org` 拉取并缓存于 Go module cache）。

## 用法

```sh
kt-rewind-vacuum inspect <session-dir-or-logfile> [--json]
kt-rewind-vacuum vacuum  <session-dir-or-logfile> --keep-through-seq N \
    [--dry-run] [--no-backup] [--backup-dir DIR] [--yes|-y] [--json]
kt-rewind-vacuum version | help
```

- `<target>`：会话目录（含 `session.v4.jsonl.zstd`）或该文件本身。仅接受当前 v4、zstd 压缩代。
- `--keep-through-seq N`：
  - `N >= 1`：保留 header 与所有 `seq <= N` 的事件（`seq 0..N`）。
  - `N == 0`：只保留 header（丢弃全部事件）。
  - `N > maxSeq`：拒绝（seq 越界）；`N == maxSeq`：无事可做，no-op 成功，不写文件、不建备份。
- `--dry-run`：完整读取、校验、加锁检查并在内存里生成输出以报告计划字节数/帧数，但不写任何文件（不建锁文件、不建备份、不弹确认）。
- 默认写前在同目录创建备份 `session.v4.jsonl.zstd.bak-<YYYYMMDD-HHMMSS>`（冲突时加 `-1`、`-2`…）；`--backup-dir DIR` 改到指定目录（自动创建）；`--no-backup` 跳过备份（校验失败仍会从内存回滚原字节）。
- 写操作默认交互确认（stdin 输入 `y`/`yes`）；非交互场景传 `--yes`，否则拒绝且不写。
- 退出码：`0` 成功（含 dry-run / no-op）；`1` 拒绝或运行失败（锁占用、越界、损坏、确认失败等）；`2` 用法错误。
- `--json` 输出结构化摘要（snake_case 字段）。

## DSH 会话日志格式结论（DSH 0.3.0-rc.4，app.asar 内源码 + 真实样本核对）

- 路径：`<root>/<projectKey(cwd)>/<encodeSegment(id)>/session.v4.jsonl.zstd`；同目录 `session.lock`。
  - `encodeSegment`：UTF-16 码元中非 `[A-Za-z0-9._-]` 一律 `~XXXX`；`.`/`..` 特判。
  - `projectKey`：`/`、`\`、`:` 连续段折叠为 `-`，去前导 `-`，截断 251 字符，包成 `--<slug>--`；无 cwd 用 `_no-cwd`。
- 物理布局：多个独立 Zstandard 帧直接拼接，**无长度前缀、无外层校验和**；每帧自带 zstd content checksum（`ZSTD_c_checksumFlag=1`，xxhash64 低 32 位），压缩级别默认（Node 内置 zstd 默认）。
  - 帧 0：恰好一条 header 记录：`JSON.stringify(header) + "\n"`，必须单行且以 `\n` 结尾。
  - 帧 1..：每次持久 append 批次一帧，plaintext 为该批事件行 `eventLines(events) + "\n"`，每行一个紧凑 JSON 对象、以 `\n` 结尾；完整帧必须以记录边界结束（跨帧半行 = 损坏）。
  - 损坏分类：完整帧魔数/保留位/保留块类型/解压/校验和失败 → 拒绝；文件末尾不完整帧是 torn tail，DSH 读路径会恢复其中完整行并在下次写入时截断重写。
- header（`type:"session"`）：必填 `type, version(4), id, createdAt, isSeeded, delegationDepth`；可选 `cwd(绝对路径), parentSession, origin(subagent|side|rewind), agentPreset`；未知字段与已退役的 `sandboxMode/approvalPolicy` 拒绝。header 的 `version` 必须与文件名代数一致（v4）。
- 事件行：`type`（非空字符串）、`seq`（非负安全整数）、`time`（安全整数）、`data` 必填；`ignorable` 若存在只能为 `true`。**seq 从 0 起、逐行严格 +1 连续**（真实样本 261 事件 = seq 0..260，262 行）。
- 读取方约束：`assertStoredIdentity` 要求 header 的 `id`/`cwd` 推出的路径与日志实际路径一致；`verifyCurrentGeneration` 要求无 torn tail、逐行严格可解析、事件数与 seq 连续；`assertIndependentHeaderFrame` 要求首帧只含 header 一行。
- 锁语义：POSIX 用 `flock(fd, LOCK_EX|LOCK_NB)` 锁 `session.lock`（DSH 以 `open(path,'w')` 打开，不删除锁文件；持锁后校验 inode 未被替换）；写句柄整个生命周期持锁，进程死亡由内核释放。Windows DSH 用按路径派生的命名内核信号量（无锁文件），Go 侧在非 POSIX 平台 fail-closed 拒绝 vacuum。

## 实现要点

- 读取：`os.ReadFile` → 结构化扫描帧（移植 DSH `scanZstdFrames`）→ 逐帧 `DecodeAll`（校验 checksum）→ 严格校验 header/事件行/seq 连续 → 记录 torn tail。
- 规划：拒绝 torn tail、路径身份不匹配、越界 seq、非法 header/行。
- 占用检查：对 `session.lock` 非阻塞独占 `flock`（不截断；不存在时真实运行以 0600 创建，dry-run 不创建），持锁直到写完校验完成；被占用返回 `ErrLocked`。
- 重写：保留原始 header 行与保留事件的原始行字节（不重新序列化 JSON）；输出 = 1 个 header 帧 + 每个 ≤1 MiB 明文的分块事件帧（单行超限独占一帧），每帧 CRC 校验。
- 原子发布：同目录 `.session.vacuum-*.tmp`（0600）→ 写入 → `fsync` → 校验暂存文件（header 字节、事件数、seq、逐行字节、帧数、每帧 checksum 标志、逐帧解码）→ `rename` → 目录 `fsync` → 重读最终文件完整校验；失败则用内存中的原始字节原子写回并校验。备份/临时文件名不匹配 DSH 的 `session(.vN)?.jsonl.zstd` 规范，不会被读取方误选。

## 测试与真实样本验证

- `go test ./...`：68 项通过（含 `-race`）；覆盖正常截断、`N=0` 只留 header、`N=1` 语义、`N=maxSeq` no-op、`N>maxSeq` 拒绝、dry-run 不写、默认/指定目录/禁用备份、确认提示、锁占用拒绝与释放后成功、缺失锁创建与释放、25 类损坏输入拒绝、torn tail 报告、多批次帧、大行分帧、写后校验失败回滚、目标解析与路径身份、CLI 退出码与 JSON 输出。
- 真实样本（只读 inspect；vacuum 均在 `/tmp` 副本上进行，原文件 sha256 前后一致）：
  - 593,836 B / 117 帧 / 261 事件（seq 0..260）样本：`--keep-through-seq 100` → 101 事件、2 帧、150,573 B，备份 593,836 B；独立 Node 读取器（DSH `scanZstdFrames` + `zlib.zstdDecompressSync` 逐帧）验证通过，全部帧带 checksum，保留行与备份逐字节一致。
  - 20,152,304 B / 4,791 帧 / 9,299 事件样本：inspect 约 1.2s；vacuum `--keep-through-seq 5000` 约 2.1s → 5,001 事件、29 帧、8,466,345 B，Node 读取器验证通过。
  - 外部进程持有 `flock` 时 CLI 退出码 1 并输出 `session is in use`；`--keep-through-seq 0` 输出单帧 190 B（仅 header 行）。

## 风险与限制

- 不处理 `session-index.sqlite`、会话搜索索引、项目/子 agent catalog 等其他产物；vacuum 后索引可能仍保留被丢弃事件的摘要/引用，需另行重建或清理。
- 仅支持当前 v4、zstd 压缩代（`session.v4.jsonl.zstd`）；历史代（`session.v3.jsonl.zstd` 等）与 `compression:'none'` 的明文 `session.v4.jsonl` 拒绝，需先用 DSH 打开迁移。
- 不处理 torn tail（拒绝并提示先用 DSH 打开一次让其修复）；不校验事件 `data` 的业务 schema（保留行原样输出，不重新编码，避免改变语义）；未知事件类型按原样保留。
- 非 POSIX（Windows 等）平台无法做 flock 占用检查，vacuum fail-closed；inspect 仍可用。
- 文件整体读入内存（20 MB 压缩样本峰值 RSS 约 240 MB）；超大日志（数百 MB 压缩）需相应内存。
- `session.lock` 是 advisory lock：若第三方手动删除正在使用中的锁文件，占用检测会失效（DSH 自身同样如此）。
- 写后校验/回滚在同一进程内完成；若进程在 rename 后、校验前被强杀，备份仍可用于人工恢复（默认备份开启时）。

## 整理批处理子命令（插件可选加速）

```sh
kt-rewind-vacuum tidy-scan <sessions-root> [--json]
kt-rewind-vacuum tidy-purge-trash --trash-dir DIR \
    (--older-than-days N | --trash-id ID [--trash-id ID ...]) \
    [--dry-run] [--json]
```

- `tidy-scan`：只扫 `<root>/<project>/<session>`（跳过符号链接），返回 `{root,count,totalBytes,sessions:[{dir,bytes,fileCount,lastActivityMs}]}`。
- `tidy-purge-trash`：按保留天数或指定回收站 id 清理；校验 `manifest.json`，符号链接/坏 manifest 跳过；非 `--dry-run` 才 `os.RemoveAll`，返回 `{purged,kept,bytesFreed,…}`。`--older-than-days` 与 `--trash-id` 互斥。
- 插件在 `goCliPath` > `KT_REWIND_VACUUM_BIN` > `<dataDir>/bin/kt-rewind-vacuum` 找到二进制时优先调用这两个子命令，否则回退 JS 等价实现。
- 构建与安装：仓库根 `scripts/build-vacuum.sh --install --data-dir ~/.dsh/kt-rewind`。
