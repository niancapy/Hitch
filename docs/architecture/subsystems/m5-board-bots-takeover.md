---
title: M5 跨机多挂载点、看板门禁、常驻 Bot 与接管工作台
summary:  Fencing 锁、Board DAG 门禁与熔断、常驻 Bot L0/L1/L2、能力令牌双重围栏、换帅、`board-mcp` 与四大薄工作台。
applies_to:
  - "crates/hitchd-bin/src/gateway/bot_factory.rs"
  - "crates/hitchd-bin/src/gateway/m5.rs"
  - "crates/hitchd-bin/src/gateway/takeover_flow.rs"
  - "crates/hitchd-bin/tests/gateway/m5.rs"
  - "crates/hitchd-bin/tests/gateway/wave2_e2e.rs"
  - "crates/hitchd-mesh/src/bot_token.rs"
  - "crates/hitchd-mesh/src/oplog.rs"
  - "crates/hitchd-mesh/tests/bot_token.rs"
  - "crates/hitchd-mesh/tests/m5_oplog_fencing.rs"
  - "crates/hitchd-orchestrator/src/bo*.rs"
  - "crates/hitchd-orchestrator/src/takeover.rs"
  - "crates/hitchd-orchestrator/tests/bot_mind.rs"
  - "crates/hitchd-orchestrator/tests/bot_takeover.rs"
  - "crates/hitchd-protocol/src/bots.rs"
  - "crates/hitchd-protocol/src/projects.rs"
  - "crates/hitchd-protocol/tests/m5.rs"
  - "crates/hitchd-protocol/tests/wire.rs"
  - "crates/hitchd-storage/src/bots.rs"
  - "crates/hitchd-workspace/src/lease.rs"
  - "crates/hitchd-workspace/src/verify.rs"
  - "crates/hitchd-workspace/tests/verify_and_lease.rs"
  - "packages/protocol/src/client.ts"
  - "packages/protocol/tests/client.test.ts"
  - "packages/ui-core/src/Inbox.tsx"
  - "packages/ui-core/tests/m5.test.tsx"
  - "packages/web/src/App.tsx"
  - "packages/web/src/useGateway.ts"
  - "packages/web/tests/app.test.tsx"
---

# M5 跨机多挂载点、看板门禁、常驻 Bot 与接管工作台

## 跨机多挂载点与 Fencing 锁

[M5 网关接线](../../../crates/hitchd-bin/src/gateway/m5.rs) 通过 [MeshOplogStore](../../../crates/hitchd-mesh/src/oplog.rs) 为 `project`、`mount`、`issue`、`comment`、`bot`、`takeover` 与 `profile` 提供基于 HLC 逻辑时钟的 LWW 增量复制。一个逻辑工程（`Project`）可绑定多台设备的多个挂载点（`ProjectMount`），按 `MountRole`（`primary-dev`、`windows-debug`、`readonly-spec`）与 `WorkspaceStrategyKind`（`git_worktree`、`in_place_exclusive`、`read_only`）区分本地策略与专属 `verify_commands`。远端操作日志涉及本机拥有的挂载时保留本机目录投影，并使旧租约失效且递增世代。

[LeaseStore](../../../crates/hitchd-workspace/src/lease.rs) 在挂载所属节点的 SQLite 事务内管理 `mount_exclusive_leases`。`mount.lease_acquire`、`mount.lease_renew`、`mount.lease_release`、`mount.lease_verify` 支持按 `target_node_id` 或挂载归属透明路由到目标宿主节点，远端租约变更必须经过已认证来源且校验 `holder_node_id` 与来源节点一致：

- 每次新获取独占租约单调递增 `lease_epoch`，释放或过期保留墓碑行以在冷重启后守住高水位。
- 租约未过期前竞争请求返回 409 并携带当前持有人与世代；`read_only` 挂载拒绝获取写租约与远端同步写入（403）。
- `mesh.sync_workspace` 强制 `require_lease(true)`，并在 `spawn_blocking` 中通过 SQLite `TransactionBehavior::Immediate` 事务持锁复核挂载路径、目标文件清单与 Fencing 租约（持有人、`lease_epoch` 与有效期），消除校验与落盘间 TOCTOU；无租约或过期世代包零字节落盘即被拒绝（409）。

## 看板 DAG、确定性验证门禁与 3 次熔断

[BoardEngine](../../../crates/hitchd-orchestrator/src/board.rs) 管理六列状态机（`backlog`、`todo`、`in_progress`、`blocked`、`in_review`、`done`）、父子层级与 `blocked_by` 有向无环图（创建与更新时 DFS 拒绝自环及传递环）。前置依赖未全部 `done` 时禁止进入 `in_progress`；配置了 `verify_commands` 时禁止直接创建 `in_review` 或 `done` 卡片；变更 `target_mount_id` 立即清空旧 `verify_receipt`；非人工豁免转入 `done` 必须持有匹配当前挂载且 `commands_run` 一致的成功回执（`exit_code == 0`）。

进入 `in_review` 时（非人工显式豁免）强制触发独立于 LLM 进程的确定性门禁：

- 优先取目标挂载点的 `verify_commands`，留空则回退工程默认命令；远端挂载通过已认证 Mesh `board_verify` 帧路由至目标挂载节点执行。目标端 `receive_board_verify` 拒绝 `read_only` 挂载，仅从本机 SQLite 存储解析挂载/工程 `verify_commands` 并校验远端请求列表与本机配置一致，绝不执行远端帧私自携带的任意命令。
- 目标节点经 [run_verify_commands](../../../crates/hitchd-workspace/src/verify.rs) 以 `ManagedChild` 顺序执行命令，短超时与失败即短路，通过影子内存索引捕获当前真实 `git_tree_oid`（不修改 `HEAD` 与工作索引），并先全量脱敏再按 UTF-8 字符边界截断 `stderr_tail`（保留尾部窗口）。
- 门禁退出码为 0 时记录 `VerifyGateReceipt`、落入 `in_review` 并推送 `InboxItem::ReviewReady`；非零退出码递增 `auto_retry_count`、写入 `system` 失败评论并打回 `in_progress`。
- 当 `auto_retry_count >= max_auto_cycles`（默认 3）时触发 `LoopHalted` 熔断：卡片强制转入 `blocked`，推送 `InboxItem::LoopHalted`，拒绝所有非人工恢复请求，仅人类显式传入 `bypass_gate_by_human: true` 才可重置计数并恢复流转。
- 卡片标记 `done` 后自动检查下游 `blocked` 卡片，排除已熔断项，前置全部完成者自动解锁为 `todo` 并广播 `event.board_updated`。
- `is_steer: true` 的评论通过 `BoardSteerSink` 向绑定该 `issue_id` 的本机活跃线程注入纠偏指令并记录 `UserMessage` 事件；删除卡片同样广播带 `deleted: true` 的 `event.board_updated`。

## 主人创建、寻址与私聊

[主人 RPC](../../../crates/hitchd-bin/src/gateway/bot_owner.rs) 从本机控制面进入，跨机只允许经认证的配对节点直达宿主。接收方复核来源、目标与记录归属，不继续转发。关闭 `bots_enabled` 时返回 `-32004`。主人方法均不进入 `bot_dispatch`。

- `bot.create` 默认在本机执行，也可用 `target_node_id` 选定宿主。宿主选择显式指定或首个已启用引擎，校验配额、可见节点、挂载与初始心智。迁移 0016 保留旧 Bot 的空句柄，每台宿主的有效记录独占小写 slug，由字母或数字起始，允许数字、字母、短横线和下划线，最多 64 字节。自动派生时截断并去掉末尾短横线，显式超长输入仍拒绝。
- [创建事务](../../../crates/hitchd-bin/src/gateway/bot_factory.rs) 复用 Bot 工厂。缺省新建独立项目和主挂载，也可指定无在任 owner 的项目或宿主已有挂载。BotHome、主绑定、受监督的 owner 接管及 Mesh 操作共同提交，事务失败撤回新建心智。指定挂载在审批和提交时复核身份。删除先阻止新轮次、取消在途轮次并释放端点，再软删 Bot、停用接管并保留心智与历史。
- 宿主分别保存 `model` 与 `effort`，更改对新会话生效。`bot.update` 省略字段或传 `null` 保留原值，空串或纯空白清除覆盖并写入 SQL `NULL`，非空值去掉首尾空白。`bot.create` 同样清理这两个字段。私聊和只读咨询忽略历史空白值，不批量改写旧记录。私聊保留线程对同一引擎的显式模型设置。没有线程设置时沿用槽位配置，未配置时由引擎决定。
- `offer: true` 只在目标宿主写入待审批提案，主人在该宿主的收件箱批准后才创建。Bot 工具只可提案。主人直接发起的提案没有来源线程，重复决议复用原回执。
- `bot.list` 可限定节点，缺省汇总在线宿主，单台宿主拒绝访问不影响其余节点。解析时优先使用记录 ID，显式 `@slug` 按句柄查找。跨机同名返回 409 和候选 ID，已知宿主不可用时拒绝按句柄猜测目标。远端失败不在本机创建替代记录。
- `bot.send` 的 `send` 和 `ask` 共用持久化 BotHome。`request_id` 按来源节点和归一化的小写 UUID 去重，宿主只保存请求摘要与回执，冲突或未决时返回 409。控制端使用回执中的线程和轮次，通过 `thread.subscribe` 按序号回放并跟踪终态。跨机订阅仅限宿主确认绑定的 BotHome、该 Home 直接派生的 WorkerRun 或本请求端发起的咨询。宿主确认 Bot 已删除时，404 附带 `thread_missing`。控制端收到此标记、撤权 403 或咨询过期 404 后停止轮询并向等待方发送 `event.thread_deleted`。撤权仅终止订阅，普通离线 404 保留 BotHome 游标供重连。
- [只读咨询](../../../crates/hitchd-bin/src/gateway/consult.rs) 在临时目录启动独立 ACP 会话，仅注入冷启动上下文与只读约束，不连接 Bot 工具代理，权限申请统一返回 `reject_once`。咨询正文及事件不写入 BotHome，回复上限 1 MiB，运行上限 10 分钟，终态后保留 5 分钟内存回放。先给 ACP 端点最多 5 秒关闭，再释放临时目录。
- `msg_send` 在群聊与私聊间沿用同一 `delegation_chain`，网关逐跳追加发送者。两端复核长度等于深度、链尾等于认证发送者。私聊要求全链无重复且不含目标 Bot，累计最多三跳。群聊跳过已在链上的 Bot，深度 4 只投递、不唤醒。
- 群聊实时投递和断线同步共用 Mesh 内部消息，主人 RPC 和 UI 事件只返回原群消息。多跳路由随提及列表原子保存在 `mentions_json` 对象中，兼容读取旧数组。首跳可从认证发送者还原，更早版本缺少完整链的多跳历史只回放、不触发自动委派。

### 主人只读查询

[主人入口](../../../crates/hitchd-bin/src/gateway/bot_owner.rs) 按 Bot ID 解析未删除的权威宿主。接收端复验来源和当前配对，只查本机。禁用 Bot 时以下三种方法均返回 `-32004`。携带合法能力令牌的 `bot_dispatch` 也无权调用它们或两种工作区预览方法，统一返回 403。

- `bot.worker_runs_list` 按当前 Home 过滤直接派生的运行，无 Home 时返回空列表。默认 50 条，最多 200 条。按更新时间、创建时间降序排列，时间相同按运行 ID 排序。标题取子线程首条用户指令，脱敏后最多 160 个字符。完成时间取自报告，待答问题取自当前邮箱。
- 控制端用列表中的 `thread_id` 调用 `thread.subscribe`。网关在内存保留最近 4096 个子线程到宿主的映射，重启或淘汰后重新拉取列表即可恢复寻址。远端列表含空 ID、保留前缀或已归属其他配对宿主的 ID 时，整页返回 403 并保留原映射。原宿主解绑后可重新绑定。远端 Bot 和 Worker 订阅每 200 ms 轮询，控制端逐页复验配对。宿主逐页核对子线程类型、唯一父关系、子线程与 Home 的来源节点一致性和活动 Bot 绑定。对 WorkerRun 的外部提示、纠偏、切模、队列变更、交接、取消、批注、回滚及删除均被拒绝。订阅不会授予写权限。
- `bot.mind_list_files` 只列实际存在的 `SOUL.md`、`MEMORY.md`、`MISTAKES.md` 和 `memory/<topic>.md`。仅现有 `bot.mind_put` 可更新的前两项标记为可编辑。`bot.mind_topic_get` 复用同一白名单与安全主题名校验，拒绝子目录、穿越、链接、重解析点和二进制。UTF-8 正文脱敏后最多 128 KiB，超限标记 `truncated`。查询不创建目录或 Git 仓库。

## 跨设备 Room

- [群元数据](../../../crates/hitchd-bin/src/gateway/groups/metadata.rs) 沿用 `group.*`。迁移 0017 保留旧简介和墓碑。创建、更新、删除与增删成员、静音通过同一 SQLite 事务写入 HLC 日志和投影。按 ID 或句柄选择成员，群内保留绑定的宿主和句柄。重名时用候选 ID 消歧。成员墓碑先到时，普通更新和暂停会清除已失效的默认成员，将依赖它的 `default_bot` 降为 `mentions`。显式指定默认成员或选择 `default_bot` 仍须通过成员校验。`group.update/delete` 可带 `expected_last_hlc_key`，版本不符返回 409。删除保留历史并从列表移除，墓碑优先于离线改名。静音操作独立按入群版本排序，乱序重放不能恢复已移除成员，也不影响再次入群。旧 Bot 经宿主确认没有句柄时沿用符合句柄规范的名称。关停 Bot 时群 RPC 返回 -32004。
- 主人正文的 `@slug`、`@all`、`@everyone` 与显式提及合并，句柄和广播词忽略 ASCII 大小写。跳过围栏和行内代码，行首成对的三反引号后继续解析。旧客户端的裸 ID 仍可存档，只有活跃未静音成员才能被唤醒。无提及时 `all` 延续原有广播行为，`mentions` 静默，`default_bot` 仅触发指定成员。Bot 发言只看显式提及。`message_kind` 缺省 `message`，可选 `question`、`handoff`、`status`。状态只归档与广播。群工具仅对调用者当前所在群开放，历史最多 50 条。
- [投递与恢复](../../../crates/hitchd-bin/src/gateway/groups/history.rs) 按来源节点及群保存时间与消息 ID。实时消息不推进补拉游标。补拉新消息和游标同事务，单条拒收可越过，错源、错群、乱序和存储失败停页。发帖 `request_id` 与摘要随消息保存，重试复用原回执，异参返回 409。`seq` 按本机入库顺序递增，跨机按消息 ID 去重。
- [轮次控制](../../../crates/hitchd-bin/src/gateway/groups/control.rs) 沿用已认证 Mesh 内部请求，未获得根节点预留时禁止执行。每根默认 12 轮，按触发消息、宿主和 Bot 去重计数，熔断标记和一次性系统提示同事务落盘。跨群和私聊接力保留来源群、沿途群暂停批次及同一预算。暂停和删除按轮次 ID 取消，等待本机、成员宿主与根节点登记的在途宿主确认，失联时报错，已提交的暂停和墓碑保留。本机按当前批次持久化停止确认，恢复时补齐缺少的确认并切换批次。已确认或已切换批次释放残留预留，不返还轮次。暂停期间仍收发，旧批次补拉不触发新轮。
- 群轮次复用 BotHome 的宿主绑定与互斥锁，获得锁后先复核暂停批次再唤醒。每个 Bot 在每个群使用独立的[内部席位线程](../../../crates/hitchd-bin/src/gateway/events.rs)，携带群根的私聊另按来源群分隔。事件、检查点与重放归属席位，席位不进入 `thread.list`，用席位 ID 订阅、查询工作区差异或绑定 Home 均返回 404。群内提案仍用 Home 校验权限，服务端生成的提案 ID 保存席位归属，延迟审批回执也写回原席位。显式发送给主人的 `user_dm` 以独立消息写入 Home。ACP 端点和工具代理在群轮次边界退役，重启时中断的群轮次不走 Home 的自动续跑。
- [CLI](../../../crates/hitchd-bin/src/cli/rooms.rs) 的 `room` 和 `group` 共用命令目录，详见 `hitch skills get rooms`。例如 `hitch room post Team --kind status --file -` 和 `hitch group messages Team --watch --since 0 --timeout 30s`。监听按行输出 JSON，15 秒保活写 stderr，超时退出 124。收到 `event.group_resync` 或重连时从已输出序号补拉，断线退避重试并重新校验同一节点的运行信息。自动发现的连接在重启期间等待缺失的 `runtime.json`，不探测配置中的备用地址。旧 PID 与启动时间未变时，原端口返回 `WRONG_SERVICE` 也继续退避，受原超时限制。显式指定 `--listen` 或发现新实例时，`WRONG_SERVICE` 立即返回。TS 客户端通过 `onGroupResync` 通知调用者刷新列表和消息。

## 群目标与任务

[迁移 0018](../../../crates/hitchd-storage/migrations/0018_goals_and_routines.sql) 随存储升级事务提交。群创建节点独占目标和群内任务。网关从群创建操作的 actor 定位宿主，找不到创建记录时拒绝写入。已认证的配对主人可以经 Mesh 操作，接收节点重新核对来源、群墓碑与归属，拒绝再次转发。目标、任务和例程均不进入 Bot 能力白名单。关闭 Bot 后群与例程 RPC 返回 `-32004`，历史保留。[原生工单内核](m4-orchestrator.md#工单内核阶段-1)独立可用。

[迁移 0019](../../../crates/hitchd-storage/migrations/0019_tickets.sql) 在同一事务将 `room_goal_tasks` 吸收到 `tickets`，建立预算与创建事件后删除旧表。宿主按创建操作定位，缺少创建记录的历史行保留空宿主并禁止写入。缺少群实体时外键检查令升级整体回滚。守护进程和离线配对入口在迁移前登记节点与 Provider 密钥，查询和请求回放使用当前密钥重新脱敏。白板仍使用 `room_goals`。`group.task_*` 沿用原请求回执和控制权检查，写操作调用工单内核，只读投影回旧格式。

| 旧任务 | 工单 | 兼容投影 |
| --- | --- | --- |
| blocked | blocked(deps) | 非 failure 阻塞投影为 blocked |
| ready | open | ready |
| dispatched | in_progress | claimed、in_progress、in_review、rework 均投影为 dispatched |
| succeeded | done | succeeded |
| failed | blocked(failure) | failed |
| cancelled | cancelled | cancelled |

`ticket_orchestration_feedback` 跟随控制线程与编排任务的稳定绑定，`ticket_dep_unblock` 仅在未绑定 Run 且所有依赖完成时解除 `blocked(deps)`。两者与事件序号同事务提交。关联时向线程空闲的 `issue_id` 写入工单 ID，沿用 Trace 反查。共享父线程保留第一次关联。补丁交付需核对原始元数据，保留工作树期间延后写入产物的 `issue_id`，确认清理后只对已验证且来源、线程、文件名和类型均匹配该 Run 的补丁补写。

[原生工单](../../../crates/hitchd-bin/src/gateway/tickets.rs)仅在启用 Bot 时向 Room 写入系统 `status` 消息，覆盖创建、等待主人决策（`decision_gate` 或 `rework_exhausted`）、进入审阅、返工、完成和取消。卡片只展示短编号、阶段和脱敏标题，不传执行对话，不触发 Bot。重放原请求不重复投递。`bot_dispatch` 继续拒绝原始 `ticket.*` RPC，只有受控的 `collaboration` 动作可用。

`ticket.block` 默认手动阻塞。`hitch ticket block ID --decision-gate --expected-revision N --file -` 用 `decision_gate:` 原因前缀请求主人裁决。此时及第三次打回时，宿主同事务登记 `DecisionGate` 和 `active_proposal_id`。批准后清除认领、重新检查依赖，保留累计返工和跳数。拒绝则取消。直接取消使待决提案失效，提交后推送状态为 `expired` 的 `event.proposal_updated`。重复决议返回已缓存的回执。关闭 Bot 时，工单变更不写入或广播群消息，Inbox 仍能处理工单提案。`inbox.list_proposals` 只列出待决工单提案，无待决项时返回空数组。

- [目标](../../../crates/hitchd-bin/src/gateway/planning/goals.rs) 由 `group.goal_get/set/clear` 读写。初始版本为 0。清除保留空正文和递增版本。修改必须提交当前 `expected_revision`，冲突返回 409。用 `hitch room goal show Team` 读取，首次写入可用 `hitch group goal set Team --expected-revision 0 --file -`。
- `group.task_list/add/assign/update/cancel` 按群隔离。新增按版本 0 创建，后续版本按任务独立递增。分配时验证活跃成员、Bot 和宿主。已派发或成功的关联任务仍可更正标题、说明或指派，不改变执行状态。成员退出后拒绝沿用旧指派继续操作，主人仍可重新指派或取消未派发任务。依赖只接受同群现有任务，拒绝重复和环。前置全部成功才解除阻塞。用 `hitch room task add Team --title Test --deps ID` 新建，更新时用 `--deps -` 清空依赖。
- 执行仍走 [Direct 授权入口](m4-orchestrator.md)。创建或更新任务时用 `--linked-task-id` 或 `--linked-run-id` 关联群创建节点已有的调度任务。任务 ID 重名时提供 Run 消歧。远端须为原 Direct 控制者。父线程与任务 ID 唯一绑定，启动重试随原任务切换 Run。原请求重试按持久绑定复核控制者，返回首次回执。状态和 Run 都未变化时，重复反馈不推进版本。群内只展示状态、产物 ID 和有无待答门禁。已关联任务的取消须经原 Worker 入口，避免将取消意图误报成已停止。

## 工单席位与盲审

BotHome 仍有七个 Tier-0 工具。先 `capability_load("ticket")` 再通过 `hitch_action` 传入 pack、action 和 payload。普通只读轮次只允许 `ticket_list`、`ticket_get`。执行席位还能 `ticket_create` 子单、`ticket_claim`、`ticket_start`、`ticket_comment`、`ticket_block`、`ticket_submit_review`、`ticket_transfer`、`ticket_cancel`。Bot 只能取消自己执行且未关联 Run、未提审、没有待决提案的单。盲审席位只可读本单、评论和 `ticket_review`。两类席位均拒绝心智写入和其他能力包。工单根、深度和流转链取自宿主记录，模型补传身份或权限字段返回 403。工单列表先按席位、挂载和有效群成员过滤，再分页。已流转的席位仅可按原身份、请求 ID 与参数重取终结该席位的动作回执，盲审回执仍受投影限制。

Bot 创建工单时，每个依赖都必须属于权威宿主，挂载与群成员资格沿用读取权限。执行席位只能引用父单所在根单树的依赖。未知或越权依赖统一返回 403。跨机提审沿用工单验证窗口，为各条命令和两跳通信预留时间。镜像落后时通过受控的 `ticket_get` 确认命令数量。已流转席位的预读若被拒绝，原提审仍交权威宿主按身份和请求摘要核对，只能重取匹配的回执。

[存储连接](../../../crates/hitchd-storage/src/tickets.rs)在 v19 上安装临时触发器。宿主插入分配、转单、解锁、重新开放、返工或提审事件时，同事务向 `ticket_wakeups` 登记待唤醒的 Bot。已关联 Worker 的单和镜像不会入队。状态变化淘汰过时的待投项。根单 Hold、Room 暂停或急停批次变化、睡眠、删除、禁用 Bot 均禁止派发。

[派发器](../../../crates/hitchd-bin/src/gateway/tickets/wakeups.rs)在启动、提交和重连时扫描，先淘汰状态不符、已删除或关联 Run 的待投项，过滤离线节点后每批至多派发 32 条。重试按工单、事件序号和目标 Bot 分开计时，从 1 秒起逐次翻倍，最长 60 秒。权限拒绝或引擎不支持受控工具时直接等待 60 秒。下次重试时间落盘，宿主重启时重新扫描。工单变更、根单 Hold 变更、Bot 更新或 Mesh 重连会重置相关等待。

跨机通过认证 Mesh 通知 Bot 宿主，目标反查权威节点并在 ACP 启动后再次验权。本机派发在记录开始的写事务内复核当前版本、指派、根单和 Room 的 Hold 以及 Bot 状态。跨机派发以权威节点最后一次上下文授权为准，目标写入时再检查本机 Bot 存活和清醒状态。使用独立临时工作目录和隐藏线程，不注入 Home、Room 或旧轮次历史。按工单 ID、事件序号和 Bot ID 生成稳定轮次 ID。写入席位开始事件即视为已接收，重复投递只补确认。接收后异常中断的轮次不自动重做，防止重复执行。只记录席位开始和终态，普通历史、订阅和 Mesh 线程列表不提供席位。ACP 拉起后若未获准开始或确认是重复投递，先撤掉工具代理，再等待端点关闭（上限 5 秒），最后清理临时目录。

[上下文防火墙](../../../crates/hitchd-orchestrator/src/context_firewall.rs)只投影脱敏契约、验收条件、产物与工作树引用、验证回执和必要的操作字段。去掉命令输出和旧轮次意见，整段输入至多 8 KiB。盲审席位的查询和写入回执也复用该投影。用 `hitch skills get tickets` 查看操作纪律。

## 主人例程

`hitch bot routine` 与 `hitch bot routines` 共用 `list/show/create/update/pause/resume/run/delete`，对应 `bot.routine_*`，其中 show 调用 get。由 Bot 宿主保存计划，修改时可用 `--expected-revision` 检查配置版本。CLI 更新必须提供至少一个配置字段或提示正文。删除为软删除。暂停阻止手动和自动启动，恢复按当前时间重算。

- [时刻计算](../../../crates/hitchd-bin/src/gateway/planning/schedule.rs) 接受未来 UTC 毫秒时间戳 `at`、正整数秒 `every` 和五字段 `cron`。省略时区使用 UTC，也接受 Z 和 ±HH:MM 固定偏移，最大 ±14:00。其他名称或非法偏移返回 `-32602`。例如 `hitch bot routine create @scout --name Check --kind cron --expr '0 9 * * MON-FRI' --timezone +08:00 --file -`。
- [调度循环](../../../crates/hitchd-bin/src/gateway/planning/routines.rs) 只在启用时启动。每半秒最多处理 32 项，取得写锁后计算延迟。同一时隙内，`at` 和 `cron` 允许延迟不足 60 秒，`every` 允许延迟不足一个周期且小于 60 秒。1 秒周期仍须在 1 秒内认领。重启前的时隙、跨槽或超出宽限时，默认 `skip` 直接前移，`coalesce_latest` 至多认领最近一次。下一时刻与唯一时隙认领同事务落盘。一次性任务到期后下一时刻为空。
- 例程的暂停由 `bot.routine_pause` 控制，`bot.sleep` 阻止该 Bot 的全部例程。Direct Hold 属于父线程，Room Hold 属于群席位，两者均不跨作用域暂停 BotHome。触发前复核控制者配对、BotHome、睡眠、暂停、引擎、配额和节点日预算。派发前预留轮次 ID，复用主人发送和 ACP。回执表示接受，终态以持久化轮次事件为准。重启时中断的例程只记失败，结果不明的认领保留 unknown，不通过 Home 续跑。
- 已保存的例程文案如命中新登记的密钥，禁止运行，允许暂停、停用和删除。读取及重放回执按当前密钥脱敏。
- [请求去重](../../../crates/hitchd-bin/src/gateway/planning.rs) 复用宿主 `bot_send_requests`，写方法在 params 内携带 UUID `request_id`。按来源节点和 ID 查重，摘要绑定方法与规范参数。相同请求复用已提交结果，异参或结果未定返回 409。手动运行独立于定时时隙，先提交执行意图再派发。客户端收到 `event.group_goal_updated` 或 `event.bot_routine_updated` 后按标识重读，断线或 `event.group_resync` 后刷新快照。通知不携带正文和 prompt。

## 常驻 Bot、L0/L1/L2 与 SHA-256 防重注入

[BotHostManager](../../../crates/hitchd-orchestrator/src/bot_host.rs) 与 [BotMindStore](../../../crates/hitchd-orchestrator/src/bot_mind.rs) 管理跨会话常驻智能体：

- 人格与记忆文件固定落在 `HITCH_HOME/mind/bots/<bot_id>/` 下的 `SOUL.md`、`MEMORY.md` 与 `memory/<topic>.md`。路径段严格限制为安全字符并拒绝 OS 保留名、符号链接及 Windows 重解析点，写入前全量脱敏并经同目录临时文件 `sync_all + rename` 原子替换。
- 渐进式上下文分三层严格限幅：L0 仅在唤醒时按 `SOUL.md` / `MEMORY.md` 的 SHA-256 指纹变化按需注入（未变更时零重复注入，并只附带主题文件名索引）；L1 仅投影 `visible_nodes` 范围内的活跃挂载矩阵；L2 按需加载指定 `memory/<topic>.md` 与局部 Diff 摘录。
- 休眠心智基线持久化：Bot 处于 `sleeping` 期间修改 `SOUL.md` / `MEMORY.md` 仅原子落盘文档，保留 SQLite 中上次注入的 `soul_sha256` / `memory_sha256` 基线不变，确保进程重启后 `wake_bot` 仍能准确检测变更并重注入。
- 网关后台定时任务与 `sweep_idle_bots` 自动将连续 30 分钟无活动的 `awake` Bot 转为 `sleeping`，同时通过 `GatewayBotLifecycle::on_sleep` 释放其 `home_thread_id` 的空闲 ACP 端点。

## BotCapabilityToken 双重围栏与 ProjectTakeover 换帅

跨节点 Bot 调度实行宿主与目标双端硬隔离：

- **第一道围栏（宿主侧）**：调度及 `GatewayWorker` 跨机执行前由 `assert_node_visible` 与 `ProjectTakeoverManager::assert_bot_can_dispatch` 联合校验目标节点在 `visible_nodes` 内、Bot 持有该工程有效接管且请求工种满足 `allowed_profiles` 白名单，并签发/透传 `BotCapabilityToken`、`bot_id` 与 `requested_profile`（覆盖 `dispatch_bot_remote_request`、`board_verify` 与 `remote_turn`）。
- **第二道围栏（目标侧）**：宿主经 [bot_token](../../../crates/hitchd-mesh/src/bot_token.rs) 使用本机 Ed25519 私钥签发带 `hitch-bot-cap-v1\0` 域分离前缀的 `BotCapabilityToken`。目标节点在 `receive_bot_dispatch`、`receive_board_verify` 与 `receive_worker` 中统一经 `verify_incoming_bot_token_from` 校验全字段：签发者 `issuer_node_id` 与认证来源一致、`bot_id` 匹配、互信公钥与 Ed25519 签名、有效期与时钟漂移、本机位于 `visible_nodes`，且当 `allowed_profiles` 非空时必须显式提供并命中 `requested_profile`；伪造、篡改、缺失工种、过期或越权请求均硬拒绝（403）。
- 验签后的 `bot_dispatch` 每帧只允许一种载荷。可用 `bot_dm`、专用 `collaboration`，或仅含可见 BotHome 的 `thread.prompt` 和 `node.agents_probe` 之一的 `call`。混用载荷或调用主人方法（包括节点技能管理）均拒绝，禁止进入通用 Mesh 分发。见[有效签名的越权回归](../../../crates/hitchd-bin/tests/gateway/m5.rs)。
- BotHome 保留七个 Tier-0 工具。先用 `capability_load` 加载 `skills`、`room_goal`、`ticket` 或 `bot_consult`，再用 `hitch_action` 调用包内动作。`skill_read` 只读本地内置资源。共享目标的 `goal_get/set/clear` 要求群成员资格，写操作要求可写上下文、请求 UUID 和当前版本。`bot_consult` 校验双方可见性并拒绝自询和链路回环，咨询会话没有 Broker。跨机动作只走 [collaboration](../../../crates/hitchd-bin/src/gateway/collaboration.rs)，接收方复核来源、可见性、成员及本机归属，不转发。
- **规范 HLC 键与原子换帅**：[ProjectTakeoverManager](../../../crates/hitchd-orchestrator/src/takeover.rs) 与 [Storage](../../../crates/hitchd-storage/src/bots.rs) 通过 `bind_takeover_atomic` 与 `delete_bot_and_deactivate_takeovers` 在单条 SQLite `TransactionBehavior::Immediate` 事务内原子校验工程/Bot 存活、按 `(project_id, role)` 失活原活跃接管并写入新状态；编排层不再写入非规范伪 HLC 键，统一由网关 `record_and_broadcast_op` 赋予规范 HLC 键并广播 `event.takeover_updated` 与 oplog。

## board-mcp 与四大薄工作台不变量

- `hitchd board-mcp [--depth <u8>] [--bot-id <id>] [--visible-nodes <id1,id2>] [--home <dir>]` 经 [board_mcp](../../../crates/hitchd-orchestrator/src/board_mcp.rs) 在 stdio 暴露 8 个工具（`board_project_list`、`board_issue_list`、`board_issue_get`、`board_issue_create`、`board_issue_update`、`board_issue_move`、`board_comment_add`、`board_verify_run`）。当 `depth >= 1` 时一律返回 `MaxDepthExceeded`；全部读写按调用方与 Bot 的 `visible_nodes` 交集过滤。
- **LLM 零绕过门禁**：`board_issue_create` 禁止直接创建 `in_review` / `done` 卡片；`board_issue_update` 禁止清空已配验证命令卡片的 `target_mount_id` 或切换至无验证命令的挂载；`board_issue_move` 强制剥离 `bypass_gate_by_human`，且仅允许已处于 `in_review` 并持有 `exit_code == 0` 回执的卡片转入 `done`。
- 控制与自治面（`hitchd-acp`、`hitchd-orchestrator`）继续保持零 `hitchd-pty` 依赖；前端 [App](../../../packages/web/src/App.tsx) 保持 `TerminalSession` 独立 `React.lazy` 懒加载 chunk。
- 四大薄工作台仅负责状态投影与交互采集：[BoardWorkbench](../../../packages/ui-core/src/components/BoardWorkbench.tsx)（工程与多挂载点矩阵、六列看板、门禁回执、Steer 评论与产物；本地移动反馈与门禁回执按卡片 `(column_state, last_hlc_key)` 邮戳及基线回执引用追踪，服务端状态推进后自动失效以防陈旧展示）、[BotStudioPanel](../../../packages/ui-core/src/components/BotStudioPanel.tsx)（Bot 舰队、可见设备围栏、Wake/Sleep、SOUL/MEMORY 编辑与接管换帅）、[Inbox](../../../packages/ui-core/src/Inbox.tsx)（统一聚合 `permission`、`loop_halted`、`review_ready` 并支持一键深链跳转）。[useGateway](../../../packages/web/src/useGateway.ts) 消费 `event.board_updated`、`event.bot_updated`、`event.takeover_updated`、`event.inbox_item`，断线重连拉取快照期间维护在途墓碑覆盖表（`deleted` 墓碑、`deletedProjects` 与回执覆盖）与告警核对，防并发快照复活已删实体或覆写更新 HLC 状态，且绝不覆写活跃聊天线程事件账本；[HitchRpcClient](../../../packages/protocol/src/client.ts) 为 `board.verify_run` 与 `board.issue_move` 匹配 330 秒长超时以容纳真实构建测试门禁。

## 多设备接管与人工审批

- Tier-0 只暴露七个工具。Bot 先调用 `capability_load("takeover")`，再通过 `hitch_action` 调用 `inspect_candidate` 或 `propose_takeover`。本地客户端用 `workspace.inspect_candidate` 提交 `path` 和可选的 `target_node_id`。网关通过已认证的 Mesh 读取有界、脱敏的摘要。扫描同时过滤原名和链接落点的 `.env*`、私钥与密钥库文件，并检查 `.git` 的真实路径，涵盖 NTFS 目录联接。
- 提案的 `mounts` 只指定 `node_id` 与 `local_path`。宿主核对当前 Bot 身份和可见节点，逐一扫描，同一提案中的多个目录须有相同的规范化 Git 来源。宿主计算工程、策略和验证命令，将预览以 `takeover_confirm` 写入待审批队列。在当前会话或 Inbox 内确认时重新扫描并比对预览，Mesh 入站的提案查询和审批均返回 403。
- 宿主将接管草案快照保留在本机提案 JSON 内。审批先持写锁核对 Bot、计划和心智输入，检查遗忘墓碑与凭据后释放锁，再向对端复查。旧跨机提案缺少快照时返回 409，需重新发起。最终写入仍在锁内复核，两个心智文档一并提交，事务失败时恢复原内容。
- 目标机按本机节点和真实目录匹配有效挂载。命中时只返回 `existing_mount` 与挂载、工程 ID。未命中时只读扫描并在目标机 Inbox 创建 `mount:` 前缀的 `takeover_confirm`，以来源节点标识请求方。策略和验证命令取自本地扫描。重复请求复用同一待审批项。发起端收到 `pending_remote_approval` 与目标提案 ID，保留原提案，待对端确认同步后重试。
- 目标机批准时复查目录并原子提交本机挂载、必要的工程、OpLog 和审批结果。跨机接管按挂载保存门禁，禁止将各机命令合并为可继承的工程默认值。宿主通过已同步的挂载绑定设备，在同一 SQLite 事务内提交接管投影、OpLog、提案 CAS、结果缓存与会话回执，提交后广播。
- 已处理提案重放缓存，过期且无缓存时返回 409 `proposal_expired`。Bot 工厂在提案和审批时检查活跃 owner，另有事务内校验。卡片缺失核心字段时禁用确认。批准后刷新会话、工程、挂载与 Bot 快照，按 Bot ID 刷新当前绑定并隔离移除操作。
- [跨节点集成测试](../../../crates/hitchd-bin/tests/gateway/wave2_e2e.rs) 从 Bot 工具代理到人工批准验证双机接管、重复确认与 Bot 工厂审批边界。

## 验证入口

- 协议与客户端：[M5 协议契约](../../../crates/hitchd-protocol/tests/m5.rs)、[Wire 回归](../../../crates/hitchd-protocol/tests/wire.rs)、[TS 客户端测试](../../../packages/protocol/tests/client.test.ts)
- 内核与安全：[Fencing 租约与验证门禁](../../../crates/hitchd-workspace/tests/verify_and_lease.rs)、[看板与 MCP](../../../crates/hitchd-orchestrator/tests/board_engine.rs)、[Bot 记忆](../../../crates/hitchd-orchestrator/tests/bot_mind.rs)、[Bot 接管](../../../crates/hitchd-orchestrator/tests/bot_takeover.rs)、[能力令牌](../../../crates/hitchd-mesh/tests/bot_token.rs)、[Oplog 复制与防覆写](../../../crates/hitchd-mesh/tests/m5_oplog_fencing.rs)
- 端到端与前端：[M5 网关 E2E](../../../crates/hitchd-bin/tests/gateway/m5.rs)、[M5 工作台组件测试](../../../packages/ui-core/tests/m5.test.tsx)、[Web 集成测试](../../../packages/web/tests/app.test.tsx)
