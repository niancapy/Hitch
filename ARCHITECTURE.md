# Hitch v2 架构

Hitch 在每台设备运行一个 `hitchd`。Web 和桌面端通过 JSON-RPC 2.0 接入本机，控制消息与大文件分流。请求中的 `target_node_id` 指向实际执行设备，远程调用经对等连接直达或中继一跳。入口默认端口为 9400，支持 `hitch://pair?...` 配对和 SSH 自举。

## 协议与分层

`hitchd-protocol` 定义标识、设置、主机、线程、工作区、看板以及 RPC 封包。`RpcMethod`、带参的 `RpcCall`、TS 客户端使用的 `RpcContract` 来自同一份 [方法表](crates/hitchd-protocol/src/rpc.rs)。`@hitch/protocol` 导出生成类型与 `RpcClient` 接口。类型和 JSON 字段以 Rust 定义为准。

[子系统索引](docs/architecture/subsystems/README.md) 列出八个 crate 和五个包的职责。EXT01-T01 定义交互终端协议、存储与独立骨架。

- **设备设置**由目标节点执行版本校验、持久化和热重载。[配置示例](docs/examples/node.local.example.toml) 中每个引擎有独立开关。`Hitch Agent` 与 `Pi` 共用 RPC 传输，各自使用独立配置作用域。
- **执行与审阅**由 Rust 管理进程树、工作区独占租约、Turn 前 Git 树快照和门禁。线程内事件用 `seq` 排序，订阅从 `after_seq` 之后补发。审批在 Inbox 汇合，行批注以 `ReviewBatchSubmission` 送回原线程。
- **节点与个人数据**分别保存在设备运行目录和 `mind/`。跨机关联通过配对、公钥信任和授权路由完成。控制面同步工程、看板与 Bot 变更，单机密钥和路径留在所属设备。
- **编排**限制 Bot 的可见节点和子 Worker 能力，按 `WorkerProfile` 选择引擎和降级链。配额冷却、每日成本上限、验收失败计数由内核裁决。

- **Bot 群聊**由网关按 OpLog 同步群与成员，消息由来源节点扇出并补拉。侧栏按需加载消息，按消息 ID 合并历史、发送回执与实时事件。BotHome 的七个常驻工具通过 `msg_send` 共用脱敏、去重和逐目标回执，支持主人私聊、群聊和 Bot 私聊，外部渠道按适配器启用。

## M3 对等网络契约

- `hosts.list` 接收空对象，一次返回 `local_node_id`、`local_display_name`、`servers` 和 `ssh_targets`。SSH 自举通过 `event.ssh_bootstrap_progress` 推送阶段。服务启动前，自举回调用 `RemotePeer::trust` 向共享的 `PeerTrustStore` 登记密钥，遇到已有节点的公钥冲突即中止。
- [M3 网关](docs/architecture/subsystems/m3-mesh-ssh-remote.md) 按 `target_node_id` 路由设备设置、探针、Provider、PTY、Diff 和工作区同步。`mesh.sync_workspace` 和 Diff 省略目标时在本机执行，`pty.write_input` 从已挂载终端获取目标。取消与回滚仍限本机，远端目标返回 404。
- `mesh.push_artifact` 和 `mesh.list_artifacts` 共用 `RunArtifact`。元数据与 `run_artifacts` 的公开字段一致，包含 `sha256_hex`，不包含 `run_id` 和本地缓存路径。列表可指定目标节点，并按 `issue_id`、`thread_id` 取交集。文件内容单独传输，接收端核验长度和摘要后入库。

见 [架构不变量](docs/architecture/invariants.md)、[测试规范](docs/rules/test-standards.md) 与 [里程碑](ROADMAP.md)。
