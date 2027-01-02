---
title: M3 对等网络、SSH 与远程终端
summary: 身份互信、一跳中继、SSH 自举、增量同步与跨设备设置。
applies_to:
  - "crates/hitchd-bin/src/gateway/mesh.rs"
  - "crates/hitchd-bin/src/gateway/mesh/**"
  - "crates/hitchd-bin/tests/gateway/mesh.rs"
  - "crates/hitchd-bin/tests/gateway/relay_gateway.rs"
  - "crates/hitchd-mesh/**"
  - "crates/hitchd-protocol/src/node.rs"
  - "crates/hitchd-relay/**"
  - "packages/ui-core/src/RemoteHosts.tsx"
  - "packages/web/src/useGateway.ts"
  - "packages/web/tests/app.test.tsx"
---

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

## 传输策略与独立回环隧道

本机调用 `hosts.ssh_transport_set(target_id, mode, expected_revision)` 写入 `mesh_transport`。首次版本为 0，成功递增，冲突返回 409。`auto` 沿用原先的启动顺序，显式模式为 `ssh_stdio`、`ssh_forward` 和 `blind_relay`。目标指纹覆盖用户名、主机、端口、跳板、身份文件及来源。目标改址、删除、移除互信时由 SQLite 触发器在同一事务清理关联策略和绑定。附表沿用原数据库版本。`hosts.list` 在 SSH 目标上投影 `transport_mode`、`transport_revision`，在服务器上投影实时 `active_path`，另有本机 `relay_status`。

`ssh_forward` 每次重拨都调用 `service ensure-running --print-mesh-port`。CLI 核验健康状态后凭一次性文件票据向本机申请端口，输出 `{"v":1,"node_id":"…","mesh_port":12345}`。守护进程复用独立的 IPv4 回环 Mesh 监听，或按需创建单例 `127.0.0.1:0`，唯一路由为 `/mesh`。主监听和广告地址独立。扫描目标重新核对 `ssh -G` 及身份文件，依赖 ProxyCommand 的目标须选择 stdio。独立受管的 `ssh -F none -N -T -L` 使用严格主机密钥检查，绑定冲突最多尝试三个临时端口。发布连接前核验 SSH 存活、Noise 和已绑定的 Ed25519 身份。

[连接调度](../../../crates/hitchd-bin/src/gateway/mesh/links.rs) 按节点串行切换，先停旧代 Mesh 会话再回收进程树。已保存的策略和信任在拨号失败时保留。暂时不可达从 250 毫秒开始带抖动指数退避，最长 30 秒。身份拒绝时终止重试。手动拨号的断线恢复限本次运行，启动时另查自动重连开关。

## 出站盲中继

四个中继 RPC 和传输设置限本机。`hosts.relay_configure` 接收 `enabled`、`origin`、`credential` 及可选 `routing_token`。共享键模式可自动生成路由值，签名 Token 模式须提供与签发时 th 匹配的路由值。使用 WSS 和 `hitch-relay.v1`，测试可使用字面回环地址的 WS。注册、邀请、配对密钥只驻留会话，返回 `session_only: true`。SQLite 的 `mesh_blind_profile` 和 `mesh_blind_bindings` 只保存 origin、角色、公开 kid、节点公钥及信任来源。重启后桌面显示 `credentials_required`，需要重新配置并签发新邀请。

`hosts.relay_invite({})` 返回 `invitation`，经可信带外渠道交给对端 `hosts.relay_pair({ invitation })`。Ed25519 签名覆盖版本、mesh 用途、origin、独立路由值、kid、32 字节 PSK、身份、公钥、nonce 和五分钟有效期。接收端允许签发端时钟快 60 秒，签发端仍按五分钟校验首配。双方将 PSK、nonce 和路由值注册到脱敏器。客户端访问 `/c/<token>/session?kid=…`，中继向 `/agent?th=…` 发送 Open。Opened 后执行 [Noise_NNpsk0 握手](../../../crates/hitchd-mesh/src/transport/blind.rs)。prologue 绑定版本、mesh、th、kid、流 ID。加密签名证明绑定双方各自角色、身份和握手摘要。首配还需一次性 nonce，成功绑定后才发送 ready。后续重拨须持原 PSK 并通过已钉扎身份的新握手，旧邀请重放失败。认证通过且授权有效时，新会话替换同节点的旧直连或盲中继会话。

[连接器](../../../crates/hitchd-bin/src/gateway/mesh/blind.rs) 按每流接收窗口的字节数限制密文队列，Mesh 取走完整记录后才累计确认。慢流独立等待读取，发送窗口耗尽时仍检查本地关闭。桌面短断最多保留 30 秒的原会话和偏移。v1 要求发往客户端的尾偏移与中继一致，中继保留未确认数据。恢复时按桌面已消费偏移补发，已交给读取通道的首条记录核对一致后只消费一次。偏移缺口、认证或密文错误关闭相应流，业务写入和终端输入由上层决定是否重试。认证后路径为 `via=None`，RPC、PTY、oplog 和产物共用已有 Mesh 会话。有盲中继绑定或策略的节点间禁止退回可信第三节点一跳路由。

`hosts.relay_revoke({ node_id })` 逐节点清除绑定并断开。`hosts.relay_revoke({})` 作废本机出站注册及其邀请并轮换路由，签名 Token 若绑定旧 th，需为新路由重新签发注册凭据。`hosts.relay_configure({ enabled: false })` 停用本机出站注册。回归见[真实网关与 SSH 替身](../../../crates/hitchd-bin/tests/gateway/relay_gateway.rs)。

## 操作日志、工作区与产物

`HlcClock` 恢复持久化时钟并限制远端时间漂移。`MeshOplogStore` 在写入前脱敏，按 `op_id` 去重，在事务内更新投影。启动时按配置重连 WebSocket 对端。没有 WebSocket 端点时，按节点 ID 查找允许自动重连的已绑定 SSH 目标，经受管的 `ssh … hitchd-stable mesh stdio-bridge` 恢复认证直连。失败按 250 毫秒至 30 秒退避。直连建立时及每 15 秒按版本向量同步，每页最多 64 条。每条操作携带同一来源的前序 HLC，仅连续历史推进向量，缺页可在重启后补取。远端操作涉及原属或拟属本机的挂载时保留本机投影，并使已有租约失效、递增世代。

`mesh.sync_workspace` 的 `source_mount_id` 指向本机源目录，`target_node_id` 省略时目标也在本机。目标节点按 `target_mount_id` 核对租约持有人、`lease_epoch` 和有效期，落盘前复核租约与目标清单。两端按 SHA-256 计算差异并遵守忽略规则，保护 `.git`、`target`、`node_modules` 等目录。只替换变更文件，保留相同文件的 mtime 和编译缓存。

在大小写不敏感的文件系统上，目标端从本地清单按原路径扣除待删文件，再与本次写入路径取并集，得到同步后留存的全部文件。对每个文件的完整路径和每级祖先目录按 Unicode 先转小写再转大写，同键拼写或类型不同则在任何磁盘变更前返回 `CaseConflict`。稀疏补丁省略的未变文件参与校验，空目录不参与。目标端用折叠键筛选改名候选，再按目标卷上的规范路径确认同一文件或目录。目录改名时仅清理同键、未受保护且未被忽略的空兄弟目录。先核对实际磁盘拼写，再从父目录到子目录、最后到文件，经同父目录临时名两步改名。`ArtifactStore` 分开传输 `RunArtifact` 元数据与内容，接收时核验长度和摘要，单件上限 50 MiB。列表按工程事项和线程取交集，本机缓存路径只留在所属节点。

[跨机产物](../../../crates/hitchd-bin/src/gateway/mesh/transfer.rs) 要求直连或已验证的中继来源，接收时复查配对。远端列表必须指定由调用节点控制的父线程，禁止无线程枚举。本机列表仍允许按事项或无条件查询。推送前后核对元数据来源与认证节点。带线程的推送只允许有写权的控制者，或该父线程尚在派发中的补丁执行节点。后者还须匹配 Run 文件名、交付模式及有效挂载授权。无线程产物仍可在已配对节点间传输。

## 工单宿主与只读镜像

[工单路由](../../../crates/hitchd-bin/src/gateway/tickets.rs)优先从 Room 的初始创建操作解析宿主。未指定 Room 时采用显式宿主。未指定宿主的子单按本机保存的父单或镜像定位父单宿主，独立根单默认由本机承载。后续写入从已有记录定位宿主，路由提示冲突返回 409。接收节点重新检查配对、直连或一跳签名及本机归属，禁止代转。网关以认证来源节点 ID 作为 Human 身份。只有本机主人可处理本机 Inbox。

[同步](../../../crates/hitchd-bin/src/gateway/tickets/sync.rs)按宿主分流。提交后以 `ticket_changed` 扇出事件和快照，转发端只存镜像。冷启建链、重连、配对及 Mesh 帧溢出时交换 `ticket_head`，定时重发水位以发现最后一帧丢失。对端水位领先或实时出现缺口即用 `ticket.sync_since` 从本机已提交的 `last_host_seq` 分页补拉。没有工单能力的旧节点无需处理新 RPC。每页只提供本机自产事件，最多 32 条，列表、历史和同步按 2 MiB 控制分页，非首条超出预算时留到下一页。写入时脱敏快照与事件载荷合计超出 2 MiB 则回滚，防止单条消息阻塞后续同步。

[镜像事务](../../../crates/hitchd-storage/src/tickets/sync.rs)核对来源、工单归属、前态、单内序号、版本和宿主连续序号。重复帧不产生新通知，缺口和无效帧不推进游标。快照、事件、预算、审阅和游标在重新脱敏后一起提交。远端依赖、群及 Run 关联在事件里保留，查询时投影，避免激活本机 v19 的解锁、反馈和事项触发器。在线按宿主查详情，宿主返回的业务错误原样传递。离线可从本机列表、详情和事件历史读取缓存，写入失败时不排队。WS 和公开补拉结果剥离 `_receipt`、`_budget`、`_review`、`_mirror` 四个内部字段。WS 发送 `event.ticket_updated`，慢订阅溢出时发送 `event.ticket_resync`，客户端按游标重新读取历史。

## 网关与客户端

[hitchd-bin](../../../crates/hitchd-bin/src/gateway/mesh.rs) 将 `/ws`、健康检查和本地管理限制在回环监听器。回环也提供 `/mesh` 供 SSH 桥接，可选的 `--mesh-listen` 只开放同一认证入口。远端 RPC 按方法白名单和目标节点校验，主机管理仅经本机 `/ws`。

- [Remote Hosts](../../../packages/ui-core/src/RemoteHosts.tsx) 调用 `hosts.list` 展示本机、服务器及 SSH 目标。`bound_node_id` 表示已绑定，网关仅在本次探测成功后返回 `connected` 和版本。并发自举按 `target_id` 独立记录进度和错误，仅处理进行中目标的事件，成功后刷新列表。
- 设置顶栏按 `target_node_id` 切换设备。设置与 Hitch Agent Provider 各使用自己的 `config_revision` 作为 `expected_revision`，冲突返回 409。读取 Provider 仅返回 `has_api_key` 表示密钥状态。修改已有密钥的 `base_url`（含克隆）须换新密钥或显式传空串清除，遗漏或复用旧密钥返回 `-32602`。仅无查询和片段的地址忽略尾斜杠。探针在目标机执行。
- 一键远程终端从 `pty.spawn` 取得所属节点与会话 ID。`pty.attach` 按 `last_byte_offset` 续传。浏览器输入帧为 `0x01 | u16 大端 ID 字节数 | UTF-8 ID | 输入`，输出在 ID 后增加 u64 大端结束偏移。Mesh 以视图标识隔离挂载，目标节点的内存环形缓冲区负责回放，原始字节禁止进入事件库。批注经 `pty.write_input` 确认写入字节数，退出按 `event.pty_exited` 的 `origin_node_id` 和 `pty_id` 匹配。
- `event.pty_exited` 缺省 `reason` 或值为 `exited` 表示进程退出。`disconnected` 仅表示远端视图失联。协议客户端停止发送按键，保留字节游标，重新挂载时探测状态，不触发退出回调。控制端仍可显式发起 kill 或 remove。远端 `pty.remove` 须由目标节点确认，离线、视图节点不符或响应 ID 不符均报错。已连接的配对设备按来源节点和终端 ID 接收清除通知。请求端从 RPC 回包发布通知，其他在线设备通过 Mesh 确认收件。宿主未收到确认时按 15 秒同步周期最多重发四次，断链后停止。挂载已退出的 PTY 时，宿主在尾部回放获得确认后即释放视图名额。
- 每个对端最多 128 个终端视图，逐视图确认输出偏移并重发未确认块。仅接受当前中继发来的 `PtyRouteFailed`，按目标节点、`pty_id`、`view_id` 和方向匹配。输入失败回报客户端，输出拥塞限时重试，离线释放对应视图。通用 `RouteFailed` 只处理 RPC。链路或中继断开时两端清理旧挂载，重连后重新挂载。
- 每次直连建立或断开都推进路由器代次。邻居表携带每条直连的代次，两端通过 watch 核对第一跳和中继第二跳的代次，即使断开和重连合并为一次通知也清理旧挂载。
- WS 发起远端 spawn 或 attach 前按视图 UUID 登记待确认请求。关闭连接时撤销登记，迟到的成功响应触发对应 detach。目标收到退出通知后等待输出流结束并逐块收到确认。源网关在 WS 写入完成后才确认字节偏移，保证尾部输出先于退出事件送达。

验收见 [中继](../../../crates/hitchd-mesh/tests/mesh_relay.rs)、[SSH 替身](../../../crates/hitchd-mesh/tests/ssh_bootstrap.rs)、[同步与产物](../../../crates/hitchd-mesh/tests/sync_artifacts.rs)、[网关联调](../../../crates/hitchd-bin/tests/gateway/mesh.rs) 和 [Web 交互](../../../packages/web/tests/app.test.tsx)。
