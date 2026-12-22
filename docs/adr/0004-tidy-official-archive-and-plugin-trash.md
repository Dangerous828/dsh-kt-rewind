# 0004 对话整理：官方归档 + 插件回收站 + Go 批处理

老对话整理不新造隐藏状态：归档直接调用 DSH 官方 `workspaceRegistry.archiveSession / unarchiveSession`（隐藏不删日志、可恢复、侧栏自带过滤）。DSH 没有删除会话 API，删除 = 插件把会话目录移进 `<dataDir>/trash/<id>/session/`，清单记录原路径与时间，默认保留 7 天可一键恢复，到期后物理清理；正在运行或打开的会话拒绝删除，置顶/保护/当前会话永不删除，每次执行写审计记录。

策略（全局 + 每工作区覆盖 + 单会话保护）存 `<dataDir>/tidy/state.json`，与存储域的检查点数据分开，不改 domain version。批量扫描、大小统计、回收站过期清理与物理删除优先走 Go CLI `kt-rewind-vacuum tidy-scan / tidy-purge-trash`（JS 等价实现兜底），在线命令、UI、策略与审计仍由 JS 负责。
