# M3 对等网络、SSH 与远程终端

## 身份、配对与路由

[hitchd-mesh](../../../crates/hitchd-mesh/src/lib.rs) 从本机配置取得节点 ID，独立保存 Ed25519 私钥 `identity.key`。`PeerTrustStore` 以 SQLite 为准，启动时重建 `peers.toml` 镜像。SSH 和链接配对共用公钥绑定，同一节点换钥时拒绝覆盖。

`hitch://pair` 签名覆盖节点、显示名、端点、公钥、随机数和到期时间。链接有效期五分钟，服务端只接受一次随机数。WebSocket 和 `stdio-bridge` 共用 [Noise 传输](../../../crates/hitchd-mesh/src/transport.rs)，双方用 Ed25519 签名核验握手摘要。路由优先直连，允许 `A ↔ B ↔ C` 经 B 中继一次。加密逐跳生效，B 属于信任边界。每跳核对相邻节点、来源、目的和跳数，响应沿原路返回。

## SSH 发现与自举

`SshConfigScanner` 递归展开 `Include`，过滤通配符和已忽略别名，通过 `ManagedChild` 静默并发执行 `ssh -G`，按用户名、主机、端口和 ProxyJump 去重。`dismissed_ssh_aliases` 持久化忽略项，恢复按 `ssh_alias` 操作。手动目标按 `target_id` 更新。

[SshBootstrapper](../../../crates/hitchd-mesh/src/ssh_bootstrap.rs) 依次核验 SSH 主机密钥、探测平台和版本、部署二进制、自检切槽、交换 Mesh 公钥、启动服务并由网关探测引擎。SSH 使用 `BatchMode=yes` 和 `StrictHostKeyChecking=accept-new`，首次接受新主机，密钥变更即失败。互信沿 SSH 建立，免输配对码。

目标支持 Linux 和 macOS 的 x86_64、arm64。需要升级时，网关从 `HITCH_HOME/cache/bins/hitchd-<triple>` 读取文件，经 SSH stdin 流式传输，缺少缓存返回 404。远端核对 SHA-256 后才安装到 next 槽，`promote --self-test` 成功后切换。随后调用 `peer trust-upsert --print-self` 和 `service ensure-running`，需要时启动 `stdio-bridge`。绑定前复查目标与忽略状态。

## 操作日志、工作区与产物

`HlcClock` 恢复持久化时钟并限制远端时间漂移。`MeshOplogStore` 在写入前脱敏，按 `op_id` 去重，在事务内更新投影。`VersionVector` 保存各来源的物理时间和逻辑计数，调用方通过 `export_ops_since` 分批取回缺失操作并以 `apply_remote_ops` 追平。

`mesh.sync_workspace` 的 `source_mount_id` 指向本机源目录，`target_node_id` 省略时目标也在本机。目标节点按 `target_mount_id` 核对租约持有人、`lease_epoch` 和有效期，落盘前复核租约与目标清单。两端按 SHA-256 计算差异并遵守忽略规则，保护 `.git`、`target`、`node_modules` 等目录。只替换变更文件，保留相同文件的 mtime 和编译缓存。

`ArtifactStore` 分开传输 `RunArtifact` 元数据与内容，接收时核验长度和摘要，单件上限 50 MiB。列表按工程事项和线程取交集，本机缓存路径只留在所属节点。

## 网关与客户端

[hitchd-bin](../../../crates/hitchd-bin/src/gateway/mesh.rs) 将 `/ws`、健康检查和本地管理限制在回环监听器。回环也提供 `/mesh` 供 SSH 桥接，可选的 `--mesh-listen` 只开放同一认证入口。远端 RPC 按方法白名单和目标节点校验，主机管理仅经本机 `/ws`。

- [Remote Hosts](../../../packages/ui-core/src/RemoteHosts.tsx) 调用 `hosts.list` 展示本机、服务器及 SSH 目标。`bound_node_id` 表示已绑定，网关仅在本次探测成功后返回 `connected` 和版本。`event.ssh_bootstrap_progress` 按当前 `target_id` 展示阶段和详情，自举完成后重新读取列表。
- 设置顶栏按 `target_node_id` 切换设备。设置与 BuiltinPi Provider 各使用自己的 `config_revision` 作为 `expected_revision`，冲突返回 409。读取 Provider 仅返回 `has_api_key` 表示密钥状态。探针在目标机执行。
- 一键远程终端从 `pty.spawn` 取得所属节点与会话 ID。`pty.attach` 按 `last_byte_offset` 续传。浏览器输入帧为 `0x01 | u16 大端 ID 字节数 | UTF-8 ID | 输入`，输出在 ID 后增加 u64 大端结束偏移。Mesh 以视图标识隔离挂载，目标节点的内存环形缓冲区负责回放，原始字节禁止进入事件库。批注经 `pty.write_input` 确认写入字节数，退出按 `event.pty_exited` 的 `origin_node_id` 和 `pty_id` 匹配。

验收见 [中继](../../../crates/hitchd-mesh/tests/mesh_relay.rs)、[SSH 替身](../../../crates/hitchd-mesh/tests/ssh_bootstrap.rs)、[同步与产物](../../../crates/hitchd-mesh/tests/sync_artifacts.rs)、[网关联调](../../../crates/hitchd-bin/tests/gateway/mesh.rs) 和 [Web 交互](../../../packages/web/tests/app.test.tsx)。
