# 0003 Go 只做离线日志引擎

在线路径（记录游标、算边界、追加 replace 事件、时间线、消息级操作）处理的是宿主内存里的事件数组，实测 9300 事件的会话扫描是毫秒级，保持 JS。真正需要原生性能与格式能力的是离线 vacuum：DSH 会话日志是多帧 zstd 的 JSONL（实测 20MB 压缩 / 56MB 文本），Node 内置 zstd 读不了多帧，Go 的流式 zstd + JSONL 解析 + 原子重写更合适。因此 Go 只作为独立 CLI 实现 `vacuum <session-id>`，不进入插件运行时；Node 保持轻量调度。
