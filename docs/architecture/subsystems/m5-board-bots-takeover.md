# M5 跨机多挂载点、看板门禁、常驻 Bot 与接管工作台

## 跨机多挂载点与 Fencing 锁

[M5 网关接线](../../../crates/hitchd-bin/src/gateway/m5.rs) 通过 [MeshOplogStore](../../../crates/hitchd-mesh/src/oplog.rs) 为 `project`、`mount`、`issue`、`comment`、`bot`、`takeover` 与 `profile` 提供基于 HLC 逻辑时钟的 LWW 增量复制。一个逻辑工程（`Project`）可绑定多台设备的多个挂载点（`ProjectMount`），按 `MountRole`（`primary-dev`、`windows-debug`、`readonly-spec`）与 `WorkspaceStrategyKind`（`git_worktree`、`in_place_exclusive`、`read_only`）区分本地策略与专属 `verify_commands`。远端操作日志涉及本机拥有的挂载时保留本机目录投影，并使旧租约失效且递增世代。

[LeaseStore](../../../crates/hitchd-workspace/src/lease.rs) 在挂载所属节点的 SQLite 事务内管理 `mount_exclusive_leases`。`mount.lease_acquire`、`mount.lease_renew`、`mount.lease_release`、`mount.lease_verify` 支持按 `target_node_id` 或挂载归属透明路由到目标宿主节点：

- 每次新获取独占租约单调递增 `lease_epoch`，释放或过期保留墓碑行以在冷重启后守住高水位。
- 租约未过期前竞争请求返回 409 并携带当前持有人与世代；`read_only` 挂载拒绝获取写租约与远端同步写入（403）。
- `mesh.sync_workspace` 在目标端落盘前核验持有人、`lease_epoch` 与有效期，过期世代包零字节落盘即被拒绝（409）。

## 看板 DAG、确定性验证门禁与 3 次熔断

[BoardEngine](../../../crates/hitchd-orchestrator/src/board.rs) 管理六列状态机（`backlog`、`todo`、`in_progress`、`blocked`、`in_review`、`done`）、父子层级与 `blocked_by` 有向无环图（创建与更新时 DFS 拒绝自环及传递环）。前置依赖未全部 `done` 时禁止进入 `in_progress`。

进入 `in_review` 时（非人工显式豁免）强制触发独立于 LLM 进程的确定性门禁：

- 优先取目标挂载点的 `verify_commands`，留空则回退工程默认命令；远端挂载通过已认证 Mesh `board_verify` 帧路由至目标挂载节点执行。
- 目标节点经 [run_verify_commands](../../../crates/hitchd-workspace/src/verify.rs) 以 `ManagedChild` 顺序执行命令，短超时与失败即短路，通过影子内存索引捕获当前真实 `git_tree_oid`（不修改 `HEAD` 与工作索引），并先全量脱敏再按 UTF-8 字符边界截断 `stderr_tail`。
- 门禁退出码为 0 时记录 `VerifyGateReceipt`、落入 `in_review` 并推送 `InboxItem::ReviewReady`；非零退出码递增 `auto_retry_count`、写入 `system` 失败评论并打回 `in_progress`。
- 当 `auto_retry_count >= max_auto_cycles`（默认 3）时触发 `LoopHalted` 熔断：卡片强制转入 `blocked`，推送 `InboxItem::LoopHalted`，拒绝所有非人工恢复请求，仅人类显式传入 `bypass_gate_by_human: true` 才可重置计数并恢复流转。
- 卡片标记 `done` 后自动检查下游 `blocked` 卡片，排除已熔断项，前置全部完成者自动解锁为 `todo` 并广播 `event.board_updated`。
- `is_steer: true` 的评论通过 `BoardSteerSink` 向绑定该 `issue_id` 的本机活跃线程注入纠偏指令并记录 `UserMessage` 事件；删除卡片同样广播带 `deleted: true` 的 `event.board_updated`。

## 常驻 Bot、L0/L1/L2 与 SHA-256 防重注入

[BotHostManager](../../../crates/hitchd-orchestrator/src/bot_host.rs) 与 [BotMindStore](../../../crates/hitchd-orchestrator/src/bot_mind.rs) 管理跨会话常驻智能体：

- 人格与记忆文件固定落在 `HITCH_HOME/mind/bots/<bot_id>/` 下的 `SOUL.md`、`MEMORY.md` 与 `memory/<topic>.md`。路径段严格限制为安全字符并拒绝 OS 保留名、符号链接及 Windows 重解析点，写入前全量脱敏并经同目录临时文件 `sync_all + rename` 原子替换。
- 渐进式上下文分三层严格限幅：L0 仅在唤醒时按 `SOUL.md` / `MEMORY.md` 的 SHA-256 指纹变化按需注入（未变更时零重复注入，并只附带主题文件名索引）；L1 仅投影 `visible_nodes` 范围内的活跃挂载矩阵；L2 按需加载指定 `memory/<topic>.md` 与局部 Diff 摘录。
- 网关后台定时任务与 `sweep_idle_bots` 自动将连续 30 分钟无活动的 `awake` Bot 转为 `sleeping`，保留休眠前摘要基线供下次唤醒比对。

## BotCapabilityToken 双重围栏与 ProjectTakeover 换帅

跨节点 Bot 调度实行宿主与目标双端硬隔离：

- **第一道围栏（宿主侧）**：调度前由 `assert_node_visible` 与 `ProjectTakeoverManager::assert_bot_can_dispatch` 联合校验目标节点在 `visible_nodes` 内、Bot 持有该工程有效接管且请求工种满足 `allowed_profiles` 白名单。
- **第二道围栏（目标侧）**：宿主经 [bot_token](../../../crates/hitchd-mesh/src/bot_token.rs) 使用本机 Ed25519 私钥签发带 `hitch-bot-cap-v1\0` 域分离前缀的 `BotCapabilityToken`。目标节点在 `receive_bot_dispatch` 与 `receive_board_verify` 中独立校验签发者互信公钥、Ed25519 签名、有效期与时钟漂移、本机位于 `visible_nodes` 且 `requested_profile` 在白名单内；伪造、篡改、过期或越权请求均硬拒绝（403）。
- [ProjectTakeoverManager](../../../crates/hitchd-orchestrator/src/takeover.rs) 按 `(project_id, role)` 原子换帅：新绑定同一角色的接管自动将原活跃接管置为 `active = false`，广播 `event.takeover_updated` 并写入 oplog 失活记录；删除 Bot 时联动失活其全部活跃接管。

## board-mcp 与四大薄工作台不变量

- `hitchd board-mcp [--depth <u8>] [--bot-id <id>] [--visible-nodes <id1,id2>] [--home <dir>]` 经 [board_mcp](../../../crates/hitchd-orchestrator/src/board_mcp.rs) 在 stdio 暴露 8 个工具（`board_project_list`、`board_issue_list`、`board_issue_get`、`board_issue_create`、`board_issue_update`、`board_issue_move`、`board_comment_add`、`board_verify_run`）。当 `depth >= 1` 时一律返回 `MaxDepthExceeded`；`board_issue_move` 强制剥离 `bypass_gate_by_human` 防止模型绕过 Rust 门禁或解除熔断；全部读写按调用方与 Bot 的 `visible_nodes` 交集过滤。
- 控制与自治面（`hitchd-acp`、`hitchd-orchestrator`）继续保持零 `hitchd-pty` 依赖；前端 [App](../../../packages/web/src/App.tsx) 保持 `TerminalSession` 独立 `React.lazy` 懒加载 chunk。
- 四大薄工作台仅负责状态投影与交互采集：[BoardWorkbench](../../../packages/ui-core/src/components/BoardWorkbench.tsx)（工程与多挂载点矩阵、六列看板、门禁回执、Steer 评论与产物）、[BotStudioPanel](../../../packages/ui-core/src/components/BotStudioPanel.tsx)（Bot 舰队、可见设备围栏、Wake/Sleep、SOUL/MEMORY 编辑与接管换帅）、[Inbox](../../../packages/ui-core/src/Inbox.tsx)（统一聚合 `permission`、`loop_halted`、`review_ready` 并支持一键深链跳转）。[useGateway](../../../packages/web/src/useGateway.ts) 消费 `event.board_updated`、`event.bot_updated`、`event.takeover_updated`、`event.inbox_item`，断线重连增量刷新 M5 快照且绝不覆写活跃聊天线程事件账本；[HitchRpcClient](../../../packages/protocol/src/client.ts) 为 `board.verify_run` 与 `board.issue_move` 匹配 330 秒长超时以容纳真实构建测试门禁。

## 验证入口

- 协议与客户端：[M5 协议契约](../../../crates/hitchd-protocol/tests/m5.rs)、[Wire 回归](../../../crates/hitchd-protocol/tests/wire.rs)、[TS 客户端测试](../../../packages/protocol/tests/client.test.ts)
- 内核与安全：[Fencing 租约与验证门禁](../../../crates/hitchd-workspace/tests/verify_and_lease.rs)、[看板与 MCP](../../../crates/hitchd-orchestrator/tests/board_engine.rs)、[Bot 记忆](../../../crates/hitchd-orchestrator/tests/bot_mind.rs)、[Bot 接管](../../../crates/hitchd-orchestrator/tests/bot_takeover.rs)、[能力令牌](../../../crates/hitchd-mesh/tests/bot_token.rs)、[Oplog 复制与防覆写](../../../crates/hitchd-mesh/tests/m5_oplog_fencing.rs)
- 端到端与前端：[M5 网关 E2E](../../../crates/hitchd-bin/tests/gateway/m5.rs)、[M5 工作台组件测试](../../../packages/ui-core/tests/m5.test.tsx)、[Web 集成测试](../../../packages/web/tests/app.test.tsx)
