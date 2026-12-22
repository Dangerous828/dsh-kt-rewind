# 0002 回退 = surface replace + 归档撤销

DSH 会话日志严格只追加，官方 compaction 也用追加 `user/message` + positional `replace` surface op 的方式移除模型可见节点。决定沿用同一原语做原地回退：被回退消息从 `deriveMessages()` 中真正消失，事件日志只增不减，永远不遮 surface 节点 0。由于 replace 后无法用官方 API 反遮蔽，回退前把将被遮蔽的事件归档为压缩 blob 存入插件存储，`/kt-rewind undo` 通过重新追加归档事件恢复可见性；撤销是重新加回而非抹掉回退痕迹。归档受条数/体积上限约束并可手动清空。
