# M3 对等网络、SSH 与远程终端

## 身份、配对与路由

[hitchd-mesh](../../../crates/hitchd-mesh/src/lib.rs) 从本机配置取得节点 ID，独立保存 Ed25519 私钥 `identity.key`。`PeerTrustStore` 以 SQLite 为准，启动时重建 `peers.toml` 镜像。SSH 和链接配对共用公钥绑定，同一节点换钥时拒绝覆盖。

`hitch://pair` 签名覆盖节点、显示名、端点、公钥、随机数和到期时间。链接有效期五分钟，服务端只接受一次随机数。WebSocket 和 `stdio-bridge` 共用 [Noise 传输](../../../crates/hitchd-mesh/src/transport.rs)，双方用 Ed25519 签名核验握手摘要。路由优先直连，允许 `A ↔ B ↔ C` 经 B 中继一次。加密逐跳生效，B 属于信任边界。每跳核对相邻节点、来源、目的和跳数，响应沿原路返回。

中继两端须预先互信公钥，可以没有直连端点。来源节点逐帧用 Ed25519 签署路由、内容、时间戳和随机数，目标节点核验签名、60 秒时间窗和重放记录后才分发。验签状态仅由接收端设置。工作区和制品传输在处理 RPC 和每次取块前都要求直连或来源已验签，外发中继也须已有目标公钥。

验签后，目标在同一 SQLite 写事务中清理过期项，按来源节点和随机数唯一登记到 `mesh_relay_seen`，提交成功才分发。到期时间取签发时间加 60 秒，窗口端点仍拒绝重放。重启和共享库实例沿用记录，达到 131072 条时拒绝新包。

## SSH 发现与自举

`SshConfigScanner` 递归展开 `Include`，过滤通配符和已忽略别名，通过 `ManagedChild` 静默并发执行 `ssh -G`，按用户名、主机、端口和 ProxyJump 去重。`dismissed_ssh_aliases` 持久化忽略项，恢复按 `ssh_alias` 操作。手动目标按 `target_id` 更新。

[SshBootstrapper](../../../crates/hitchd-mesh/src/ssh_bootstrap.rs) 依次核验 SSH 主机密钥、探测平台和版本、部署二进制、自检切槽、交换 Mesh 公钥、启动服务并由网关探测引擎。SSH 使用 `BatchMode=yes` 和 `StrictHostKeyChecking=accept-new`，首次接受新主机，密钥变更即失败。互信沿 SSH 建立，免输配对码。

目标支持 Linux 和 macOS 的 x86_64、arm64。需要升级时，网关从 `HITCH_HOME/cache/bins/hitchd-<triple>` 读取文件，经 SSH stdin 流式传输，缺少缓存返回 404。远端以原子建目录取得 `~/.hitch/bin/.hitchd-deploy-lock`，持锁完成上传、SHA-256 核验、安装 next 和 `promote --self-test --expected-version <ver>`。上传脚本和切槽命令都运行候选程序的 `--version`，与本次部署目标严格比对。子进程删除锁内的一次性 UUID 票据取得切槽权，独立运行时自行获取同一目录锁。自检成功才原子替换 stable。

`peer identity` 返回远端身份。先核对目标绑定、忽略状态和公钥，再用 `peer trust-upsert` 核验预期远端公钥并登记本次尝试的 UUID。`service ensure-running --expected-version <ver>` 和绑定记录共用同一版本。安装或升级取切槽校验通过的目标版本，保留同版或较新 stable 时取探测到的完整版本。启动时再核对运行节点和守护进程版本。

远端按节点和 UUID 在 `mesh_ssh_tickets` 中逐票暂存新信任，打开时迁入旧表的单张票据。预存的已确认信任保留原端点和属性。本地在同一 SQLite 事务内复查并绑定目标、提交信任和端点。绑定前失败时，`--rollback` 仅撤回本次票据，最后一票撤回时删除暂存节点。绑定提交后用原票据执行 `--confirm`，确认或独立配对均使该节点的所有撤回票据失效。撤回或确认失败显式报错。

## 操作日志、工作区与产物

`HlcClock` 恢复持久化时钟并限制远端时间漂移。`MeshOplogStore` 在写入前脱敏，按 `op_id` 去重，在事务内更新投影。启动时按配置重连 WebSocket 对端。没有 WebSocket 端点时，按节点 ID 查找允许自动重连的已绑定 SSH 目标，经受管的 `ssh … hitchd-stable mesh stdio-bridge` 恢复认证直连。失败按 250 毫秒至 30 秒退避。直连建立时及每 15 秒按版本向量同步，每页最多 64 条。每条操作携带同一来源的前序 HLC，仅连续历史推进向量，缺页可在重启后补取。远端操作涉及原属或拟属本机的挂载时保留本机投影，并使已有租约失效、递增世代。

`mesh.sync_workspace` 的 `source_mount_id` 指向本机源目录，`target_node_id` 省略时目标也在本机。目标节点按 `target_mount_id` 核对租约持有人、`lease_epoch` 和有效期，落盘前复核租约与目标清单。两端按 SHA-256 计算差异并遵守忽略规则，保护 `.git`、`target`、`node_modules` 等目录。只替换变更文件，保留相同文件的 mtime 和编译缓存。

在大小写不敏感的文件系统上，目标端从本地清单按原路径扣除待删文件，再与本次写入路径取并集，得到同步后留存的全部文件。对每个文件的完整路径和每级祖先目录按 Unicode 先转小写再转大写，同键拼写或类型不同则在任何磁盘变更前返回 `CaseConflict`。稀疏补丁省略的未变文件参与校验，空目录不参与。目标端用折叠键筛选改名候选，再按目标卷上的规范路径确认同一文件或目录。目录改名时仅清理同键、未受保护且未被忽略的空兄弟目录。先核对实际磁盘拼写，再从父目录到子目录、最后到文件，经同父目录临时名两步改名。`ArtifactStore` 分开传输 `RunArtifact` 元数据与内容，接收时核验长度和摘要，单件上限 50 MiB。列表按工程事项和线程取交集，本机缓存路径只留在所属节点。

## 网关与客户端

[hitchd-bin](../../../crates/hitchd-bin/src/gateway/mesh.rs) 将 `/ws`、健康检查和本地管理限制在回环监听器。回环也提供 `/mesh` 供 SSH 桥接，可选的 `--mesh-listen` 只开放同一认证入口。远端 RPC 按方法白名单和目标节点校验，主机管理仅经本机 `/ws`。

- [Remote Hosts](../../../packages/ui-core/src/RemoteHosts.tsx) 调用 `hosts.list` 展示本机、服务器及 SSH 目标。`bound_node_id` 表示已绑定，网关仅在本次探测成功后返回 `connected` 和版本。并发自举按 `target_id` 独立记录进度和错误，仅处理进行中目标的事件，成功后刷新列表。
- 设置顶栏按 `target_node_id` 切换设备。设置与 BuiltinPi Provider 各使用自己的 `config_revision` 作为 `expected_revision`，冲突返回 409。读取 Provider 仅返回 `has_api_key` 表示密钥状态。修改已有密钥的 `base_url`（含克隆）须换新密钥或显式传空串清除，遗漏或复用旧密钥返回 `-32602`。仅无查询和片段的地址忽略尾斜杠。探针在目标机执行。
- 一键远程终端从 `pty.spawn` 取得所属节点与会话 ID。`pty.attach` 按 `last_byte_offset` 续传。浏览器输入帧为 `0x01 | u16 大端 ID 字节数 | UTF-8 ID | 输入`，输出在 ID 后增加 u64 大端结束偏移。Mesh 以视图标识隔离挂载，目标节点的内存环形缓冲区负责回放，原始字节禁止进入事件库。批注经 `pty.write_input` 确认写入字节数，退出按 `event.pty_exited` 的 `origin_node_id` 和 `pty_id` 匹配。
- 每个对端最多 128 个终端视图，逐视图确认输出偏移并重发未确认块。仅接受当前中继发来的 `PtyRouteFailed`，按目标节点、`pty_id`、`view_id` 和方向匹配。输入失败回报客户端，输出拥塞限时重试，离线释放对应视图。通用 `RouteFailed` 只处理 RPC。链路或中继断开时两端清理旧挂载，重连后重新挂载。
- 每次直连建立或断开都推进路由器代次。邻居表携带每条直连的代次，两端通过 watch 核对第一跳和中继第二跳的代次，即使断开和重连合并为一次通知也清理旧挂载。
- WS 发起远端 spawn 或 attach 前按视图 UUID 登记待确认请求。关闭连接时撤销登记，迟到的成功响应触发对应 detach。目标收到退出通知后等待输出流结束并逐块收到确认。源网关在 WS 写入完成后才确认字节偏移，保证尾部输出先于退出事件送达。

验收见 [中继](../../../crates/hitchd-mesh/tests/mesh_relay.rs)、[SSH 替身](../../../crates/hitchd-mesh/tests/ssh_bootstrap.rs)、[同步与产物](../../../crates/hitchd-mesh/tests/sync_artifacts.rs)、[网关联调](../../../crates/hitchd-bin/tests/gateway/mesh.rs) 和 [Web 交互](../../../packages/web/tests/app.test.tsx)。
