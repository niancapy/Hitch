# Hitch 原生 Agent 工单（Ticket）协作系统（2027-01-02）

> 基线 `main @ 8b95330`（`2.0.0-alpha.4`）。本稿仅冻结方案、边界、契约与四阶段验收标准，供负责人确认后分阶段施工；本次不修改任何业务代码、不提交、不推送。

## 前置实证与裁决（复杂需求、新依赖或大重构必填）

- **实证核对**　以下均基于 `main @ 8b95330` 静态源码与调用方核对，未执行运行时压测。
- **目标与护栏**　将工单（Ticket）做成 Hitch 的一等公民协作底座，打通 Human、Direct 根线程、Bot、Room 与跨设备 Worker 的结构化下单、认领、执行、阻塞审批、异构盲审、打回返工、转单与关闭闭环。单张工单由权威宿主（`host_node_id`）持锁裁决写入与流转，跨机经有序游标增量同步，断线重试不重复建单或双抢单，严格拦截套娃刷单与死循环。
- **四选一裁决**　`Adapt`（调整后采用）。保留 `room_goals` 作为群级 Markdown 目标白板，保留 `orchestration_tasks` / `worker_dispatches` 作为底层执行引擎，将 `room_goal_tasks` 无损升格并吸收进统一的一等公民 `tickets` 表与状态机，原 `group.task_*` 退化为薄兼容代理，杜绝并行维护两套重叠任务系统。

| 基线源码实证 | 现状与缺口 | 整合裁决 |
| --- | --- | --- |
| [migrations/mod.rs](../../crates/hitchd-storage/migrations/mod.rs#L1-L20) · [0012](../../crates/hitchd-storage/migrations/0012_item81_drop_board_and_permission_modes.sql#L1-L2) · [lib.rs](../../crates/hitchd-protocol/src/lib.rs#L49-L68) | 当前库版本 v18。历史 `board_issues` / `board_comments` 已在 v12 物理删除，但 `IssueId` 仍留在 `ThreadSummary`、`RunArtifact`、`TraceWaterfall` 与 `InboxItem::{LoopHalted, ReviewReady}`（[bots.rs](../../crates/hitchd-protocol/src/bots.rs#L223-L243)），处于“有槽位无实体”状态。 | 新增独立强类型 `TicketId`（UUIDv7）；保留 `IssueId` 向后兼容，避免破坏既有 Trace/Artifact 检索与历史数据。 |
| [0018](../../crates/hitchd-storage/migrations/0018_goals_and_routines.sql#L1-L44) · [planning.rs](../../crates/hitchd-protocol/src/planning.rs#L20-L120) · [goals.rs](../../crates/hitchd-bin/src/gateway/planning/goals.rs#L17-L396) | `room_goals` 为群共享目标白板。`room_goal_tasks` 仅是挂在 `group_id` 下的 6 态薄任务表，只存 Room 创建者单机，无跨机镜像与游标同步；仅支持 8 个 `group.goal_*`/`group.task_*` RPC，缺认领、验收、盲审、返工、转单、事件审计与独立脱群工单。 | **保留 `room_goals`**；**v19 将 `room_goal_tasks` 无损迁入 `tickets`**，原 `group.task_*` RPC 与 `hitch room task *` CLI 改为投影/代理层。 |
| [0014](../../crates/hitchd-storage/migrations/0014_orchestration.sql#L10-L100) · [0015](../../crates/hitchd-storage/migrations/0015_worker_gates_delivery.sql#L1-L25) · [scheduler.rs](../../crates/hitchd-bin/src/gateway/orchestration/direct/scheduler.rs#L5-L185) · [gates.rs](../../crates/hitchd-bin/src/gateway/orchestration/direct/gates.rs#L8-L215) | Direct 编排已具备完整 DAG、`dispatch_id` 幂等、有界队列（32）、`worker_feedback_outbox/inbox` 持久化 `owed`、`WorkerGate`（`content_id` 防错答）和 `WorkerDelivery` 脏树保护。 | **原样复用为执行层**。工单通过 `linked_parent_thread_id / linked_orch_task_id / linked_run_id` 绑定执行轨迹，不另建执行队列。 |
| [tool_router.rs](../../crates/hitchd-bin/src/gateway/tool_router.rs#L35-L78) · [collaboration.rs](../../crates/hitchd-bin/src/gateway/collaboration.rs#L118-L244) · [bot_mind.rs](../../crates/hitchd-orchestrator/src/bot_mind.rs#L32) | BotHome 冷启 L0 默认 8,600 B（L0+L1 ≤ 10,200 B），Tier-0 固定 7 工具，扩展走 `capability_load` + `hitch_action`。当前 `room_goal` 包与 Direct 工具面均未暴露 `room_task_*`。 | **守住 Tier-0 7 工具不变**。BotHome 新增按需能力包 `capability_load("ticket")`；Direct 在 `collaboration.rs` 新增精简 `ticket_*` 工具；子 Worker 物理剥夺。 |
| [m5.rs](../../crates/hitchd-bin/src/gateway/m5.rs#L383-L469) · [groups.rs](../../crates/hitchd-bin/src/gateway/groups.rs#L81-L102) · [control.rs](../../crates/hitchd-bin/src/gateway/groups/control.rs#L8-L41) · [outbound.rs](../../crates/hitchd-bin/src/gateway/outbound.rs#L32-L47) | `receive_bot_dispatch` 已有正向白名单；`group_chat` 与 `BotDm` 已有 `chain_depth <= 4`、`delegation_chain` 防环与 `bot_group_root_turns` 跨机根轮次预留；[verify.rs](../../crates/hitchd-workspace/src/verify.rs#L129) 已有确定性 `run_verify_commands` 门禁但未接任务流转。 | 复用 `bot_dispatch` 白名单扩展 `ticket` 受控帧；将 `run_verify_commands` 接入提审门禁；以 `ticket_root_budgets` 联动 `root_id` / `hold_id` 与防环链。 |
| [rpc.rs](../../crates/hitchd-protocol/src/rpc.rs#L131-L275) · [skills.rs](../../crates/hitchd-acp/src/skills.rs#L22-L42) · [runtime.rs](../../crates/hitchd-bin/src/gateway/runtime.rs#L638-L664) | 协议共 139 个 RPC 方法；内置 4 份编译技能（`hitch-orchestration/bots/rooms/cli`）经 `<hitch_skills>` 提示注入会话。 | 增量追加 `ticket.*` RPC（保留原 139 个方法）；新增第 5 份内置技能 `hitch-tickets/SKILL.md` 并同步更新 `hitch-rooms` / `hitch-cli`。 |
| [App.tsx](../../packages/web/src/App.tsx#L232-L260) · [RoomGoals.tsx](../../packages/web/src/RoomGoals.tsx#L13-L148) · [SubtaskPanel.tsx](../../packages/web/src/SubtaskPanel.tsx#L21-L258) · [Inbox.tsx](../../packages/ui-core/src/Inbox.tsx#L12-L115) | 顶层导航 4 项（工作区/审批/网格主机/设备设置），Room 右侧 `ContextInspector` 挂载 `RoomGoals`，Direct 线程挂 `SubtaskPanel`，审批汇入 `Inbox`。 | 顶层新增轻量「工单」视图与统一右侧「工单详情抽屉」；`RoomGoals` 任务区切到统一工单投影；工单门禁与待验收汇入 `Inbox`，全列表守 PM-708。 |

### [六条架构不变量](../architecture/invariants.md)核对

1. **Rust/TS 边界与推理出口**：状态机、CAS、配额、防套娃、跨机路由、门禁与脱敏全部归 Rust；TS 仅做投影、筛选与交互。所有 Agent 推理继续只经 `hitchd-acp::AcpEndpoint`，禁止 Rust 直连 LLM HTTP。
2. **控制与自治面零 PTY**：工单派单、认领、执行唤醒、提审、盲审与进度同步全部走 JSON-RPC 2.0 / JSONL 与 `AcpEndpoint`，`hitchd-orchestrator` 与工单模块严禁依赖 `hitchd-pty` 或抓屏推断状态。
3. **引擎准入与 Pi 隔离**：工单触发的 Bot 唤醒、盲审会话与 Worker 执行在目标节点启动前均经 `NodeAgentRegistry::ensure_enabled`，BuiltinPi 与 SystemPi 隔离目录及 [hitchd-guard.ts](../../runtime-assets/pi-extensions/hitchd-guard.ts) 钩子不变。
4. **单机配置归属**：工单流转与派单绝不修改目标节点的 `node.local.toml`、引擎开关或模型默认配置；敏感值写入前一律经 `SecretRedactor` 脱敏，凭证不入工单表、事件流或同步游标。
5. **托管进程回收**：提审 `verify_commands`（经 `hitchd-workspace::verify`）、关联 ACP 与 Git 命令继续统一由 `ManagedChild` 托管，Unix 进程组 / Windows 无窗口 JobObject 整树回收。
6. **拒绝继续与编排深度**：工单审批拒绝沿用 `reject_once`；工单自身层级 `ticket_depth <= 2`（根单 0、一级子单 1、二级子单 2），底层 Worker 执行仍严守 depth 0 → depth 1 且子 Worker 物理剥夺 `worker-mcp`、`board-mcp` 与 `ticket` 工具。

### 关键取舍点（2027-01-02 负责人已全部拍板采用推荐方案）

| 编号 | 取舍项 | 已冻结方案（负责人拍板） | 备选方案与影响 |
| --- | --- | --- | --- |
| D-1 | `bots_enabled = false` 时工单是否可用 | **已采用：工单底座默认独立可用**。关闭 Bot 时仅禁 Bot 指派、Bot 唤醒与跨机 `bot_dispatch` 工单写操作，保留主人与 Direct 线程的工单管理及 WorkerRun 关联。 | 强绑 `bots_enabled`（关闭即全返 `-32004`）：实现略省，但会削弱纯 Direct + Human 的本地工单追踪能力。 |
| D-2 | 异构盲审的强制级别 | **已采用：禁止自审（`reviewer != assignee`）硬拦截**；跨引擎/跨模型异构校验做成工单级开关 `require_heterogeneous_review`（`task/bug` 默认 `true`，`research/ops` 默认 `false`），单引擎节点可由主人显式豁免或转主人自审。 | 全局强硬拒绝同引擎审阅：若用户某台机器只启用了一个引擎会导致流程卡死。 |
| D-3 | Bot 接单唤醒的执行上下文 | **已采用：按 `(ticket_id, bot_id)` 建隔离工单执行席位**（复用 Room 席位机制，不污染人类 BotHome DM，终态与阻塞摘要单向回传 Inbox / Room `status`）。 | 直接注入 BotHome 主线程队列：实现更轻，但多张并行工单容易在 Home DM 互相串上下文。 |
| D-4 | 与旧 `IssueId` 槽位及 `room_goal_tasks` 的兼容周期 | **已采用**：新工单用独立 `TicketId`；关联 Thread / Artifact / Trace 时将 `IssueId(ticket_id)` 镜像写入既有 `issue_id` 槽位以零改造复用 M6 瀑布流与产物过滤；`group.task_*` 保留一个 alpha 周期作薄代理后下线。 | 直接在 `threads` / `run_artifacts` / `observability` 全量新增 `ticket_id` 列并立即废弃 `group.task_*`：模型更纯，但首期改动面和破坏性更大。 |

## 边界与验收

- **目标与验收标准**　按阶段 1 → 2 → 3 → 4 顺序交付。每阶段先补失败回归，再用隔离临时 `HITCH_HOME`、本地替身与回环/直连/中继链路验收；每阶段完工后由异构独立 Worker 按 [REVIEW.md](../../REVIEW.md) 盲审 P0/P1 与 AI Slop，最终经 Grok Build 云环境 `niancapy/Hitch` macOS 全量 `pnpm verify` 通过后方可由负责人拍板合入。
- **写入范围（In-scope / Out-of-scope）**　本次仅新增本方案文档 [2027-01-02-ticket-system.md](2027-01-02-ticket-system.md)，不改业务代码、生成物、锁文件、版本号或规则索引，不 commit、不 push。后续实施期按阶段串行冻结契约，各轨道独占写入范围如下；`AGENTS.md`、`docs/architecture/invariants.md`、`LESSONS.md` 对常规分支只读，严禁手改 `packages/protocol/src/generated/**` 或重写已合入的 `0001`–`0018` 迁移。
- **当前状态**　基于干净 `main @ 8b95330`（`2.0.0-alpha.4`），未动业务代码，实现尚未开始。

| 写入轨道 | 后续独占范围 | 阶段归属 |
| --- | --- | --- |
| 契约与生成物 | `crates/hitchd-protocol/src/{tickets.rs,lib.rs,rpc.rs}`、协议测试、`packages/protocol/src/{generated/**,client.ts}` | 1（增量扩展至 4） |
| 存储与迁移 | `crates/hitchd-storage/migrations/{mod.rs,0019_tickets.sql}`、`crates/hitchd-storage/src/{tickets.rs,lib.rs}` | 1 |
| 状态机与编排内核 | `crates/hitchd-orchestrator/src/{tickets.rs,lib.rs}` 及对应单测 | 1、3 |
| 网关与跨机同步 | `crates/hitchd-bin/src/gateway/{tickets.rs,tickets/**,rpc.rs,socket.rs,mesh/links.rs,m5.rs,planning/goals.rs,tool_router.rs,collaboration.rs,runtime.rs,inbox.rs}` | 2、3 |
| CLI 与内置技能 | `crates/hitchd-bin/src/cli/{tickets.rs,args.rs,guide.rs,mod.rs}`、`runtime-assets/skills/hitch-tickets/SKILL.md`、`runtime-assets/skills/hitch-{rooms,cli}/SKILL.md`、`crates/hitchd-acp/src/skills.rs` | 2、3 |
| 前端 UI | `packages/ui-core/src/**`、`packages/web/src/{Tickets.tsx,TicketDrawer.tsx,RoomGoals.tsx,App.tsx,useGateway.ts,style.css}` 及对应单测 | 4 |

## 进度

- [ ] 阶段 1 · 冻结协议、SQLite v19 迁移与工单状态机内核（含 `room_goal_tasks` 吸收）
- [ ] 阶段 2 · 网关宿主权威路由、Mesh 游标同步、门禁联动与 `hitch ticket` CLI
- [ ] 阶段 3 · Bot / Direct 受控工具面、事件驱动唤醒、异构盲审闭环与 `hitch-tickets` 技能
- [ ] 阶段 4 · 极简前端 UI（工单视图、详情抽屉、Room/Inbox 联动）、异构盲审与云端全量验收

---

### 核心架构设计

#### 1. 三层职责与权威同步模型

```mermaid
flowchart LR
    G["目标白板 · room_goals (Markdown)"] -.关联 group_id.-> T["一等公民 · tickets (宿主权威状态机)"]
    H["Human / Direct / Bot / CLI"] -->|"RPC + request_id + expected_revision"| A["工单权威宿主 host_node_id"]
    A -->|"单事务 CAS + host_seq"| DB[("SQLite v19: tickets / events / reviews / budgets")]
    DB -->|"Mesh 扇出 + ticket.sync_since 游标补拉"| M["配对设备只读镜像 + UI / CLI 投影"]
    A -->|"事件唤醒 (去重) / 绑定 Run"| E["执行层: Bot 席位 / WorkerOrchestrator (depth 1)"]
    E -->|"verify_commands + Delivery + Artifact"| R["异构盲审 / DecisionGate (Inbox)"]
    R -->|"approve / reject / resolve"| A
```

- **单宿主权威写（避免无主 LWW 脑裂）**：
  - 每张工单创建时永久绑定 `host_node_id`（关联 `group_id` 时取该 Room 的创建节点 `goal_host`；否则取主人指定的 `--host` 或创建者本机节点）。
  - 所有写入（创建、修改、指派、认领、流转、提审、审阅、转单、关闭、取消、Hold）均路由至 `host_node_id`，在单机 SQLite 写事务内校验权限、幂等键 `ticket_requests(origin_node_id, request_id)`、`expected_revision` 与状态机规则，再原子提交。并发抢单（Claim）与乱序更新统一返回 `409 Conflict`。
- **增量游标同步（复用 `groups.rs` 补拉不变量）**：
  - `host_node_id` 维护单调递增的宿主事件序号 `host_seq`。每次事务提交同时写入 `ticket_events(ticket_id, seq, host_seq)` 与更新 `tickets.host_seq`。
  - 提交后经认证 Mesh 扇出 `MeshFrame::Event({"ticket_changed": { host_node_id, ticket_id, revision, host_seq, snapshot, event }})`。
  - 节点冷启、重连或收到 `Lagged` 时，按持久化游标 `ticket_sync_cursors(peer_node_id -> last_host_seq)` 调用 `ticket.sync_since(after_host_seq, limit)` 分页补拉对端自产记录。接收端校验 `origin == host_node_id`、单调递增和脱敏后同事务落盘本地只读镜像并推进游标；实时推送绝不跳过缺口推进补拉游标。
  - 宿主离线时，其他节点可查阅本地只读镜像（显式标示宿主离线、缓存可能过期），拒绝一切本地假写。

#### 2. SQLite v19 迁移与核心表结构（`0019_tickets.sql`）

迁移在同一事务内从 v18 升至 v19，不删除既有数据：

1. **`tickets`**（工单主表）
   - 标识与归属：`ticket_id TEXT PK`（UUIDv7）、`host_node_id TEXT`、`display_seq INTEGER`（宿主内 `UNIQUE(host_node_id, display_seq)`，用于短显示 `#42`）、`project_id`、`mount_id`、`group_id`。
   - 层级与防套娃指针：`parent_ticket_id`、`root_ticket_id NOT NULL`（根单为自身 ID）、`ticket_depth INTEGER CHECK(ticket_depth BETWEEN 0 AND 2)`、`origin_root_msg_id`、`origin_hold_id`（关联 Room 急停）。
   - 主体与责任人：`creator_kind`（`human|bot|direct`）、`creator_id`、`creator_node_id`、`assignee_kind`（`unassigned|bot|human`）、`assignee_id`、`assignee_node_id`、`reviewer_kind`（`none|bot|human`）、`reviewer_id`、`reviewer_node_id`、`claimed_by_id`、`claimed_at_ms`、`delegation_chain_json`（宿主签名的流转 Bot 链）。
   - 契约与执行：`title`（≤ 256 B）、`description_md`（≤ 16 KiB）、`acceptance_md`（≤ 8 KiB）、`kind`（`task|bug|review|research|ops`）、`priority`（`p0|p1|p2|p3`）、`deps_json`（同宿主无环依赖数组）、`verify_commands_json`、`allowed_paths_json`、`delivery_mode`（`keep_worktree|patch|commit`）、`require_heterogeneous_review INTEGER`。
   - 状态与版本：`status CHECK(status IN ('blocked','open','claimed','in_progress','in_review','rework','done','cancelled'))`、`block_kind`（`deps|decision_gate|rework_exhausted|budget_exhausted|failure|manual`）、`blocked_reason`、`rework_count`、`max_reworks DEFAULT 3`、`revision INTEGER`、`host_seq INTEGER`、`deleted INTEGER DEFAULT 0`。
   - 关联槽位：`linked_parent_thread_id`、`linked_orch_task_id`、`linked_run_id UNIQUE`、`active_proposal_id`（关联 `needs_you_proposals`）、`latest_artifact_id`、`latest_verify_receipt_json`、`worktree_ref_json`、`created_at_ms`、`updated_at_ms`、`closed_at_ms`。
   - 索引：`(host_node_id, host_seq)`、`(group_id, created_at_ms)`、`(status, assignee_id)`、`(root_ticket_id, ticket_depth)`、`(linked_parent_thread_id, linked_orch_task_id) UNIQUE`。
2. **`ticket_events`**（不可变审计流）：`PRIMARY KEY(ticket_id, seq)`、`host_node_id`、`host_seq`、`event_kind`、`actor_kind`、`actor_id`、`actor_node_id`、`from_status`、`to_status`、`payload_json`（入库前脱敏）、`created_at_ms`。
3. **`ticket_reviews`**（提审与盲审回执）：`review_id PK`、`ticket_id`、`round`、`reviewer_kind`、`reviewer_id`、`reviewer_node_id`、`executor_adapter_slot`、`reviewer_adapter_slot`、`verdict`（`pending|approved|rejected`）、`verify_receipt_json`、`findings_md`、`p0_count`、`p1_count`、`created_at_ms`、`resolved_at_ms`。
4. **`ticket_root_budgets`**（根单防套娃配额账本）：`root_ticket_id PK`、`host_node_id`、`max_depth DEFAULT 2`、`max_total_subtickets DEFAULT 12`、`created_subtickets DEFAULT 0`、`max_total_hops DEFAULT 24`、`hops_used DEFAULT 0`、`max_budget_usd`、`spent_micros DEFAULT 0`、`paused DEFAULT 0`、`updated_at_ms`。
5. **`ticket_requests`**（写幂等表）：`PRIMARY KEY(origin_node_id, request_id)`、`method`、`digest BLOB`、`receipt_json`、`created_at_ms`。同键同参回放原回执，同键异参报 `409 Conflict`。
6. **`ticket_sync_cursors`**（跨机补拉游标）：`peer_node_id PK`、`last_host_seq INTEGER`、`updated_at_ms`。
7. **`ticket_wakeups`**（防重唤醒出站表）：`PRIMARY KEY(ticket_id, event_seq, target_bot_id)`、`target_node_id`、`reason`、`status`（`pending|delivered|expired`）、`retry_at_ms`。
8. **存量 `room_goal_tasks` 无损迁移**：v19 将全部存量 `room_goal_tasks` 行复制到 `tickets`（保留原 `task_id` 作 `ticket_id`，`group_id` 保持不变，`blocked→blocked`、`ready→open`、`dispatched→in_progress`、`succeeded→done`、`failed→blocked(failure)`、`cancelled→cancelled`），同步为每条迁移记录建初始 `ticket_root_budgets` 与 `created` 事件。将原 `room_task_feedback` 触发器替换为 `ticket_orchestration_feedback`（继续同步 `orchestration_tasks` 的 `status`/`run_id` 变更到 `tickets`）与 `ticket_dep_unblock`（上游转 `done` 时将仅因 `deps` 阻塞且依赖全部 `done` 的下游原子转为 `open`）。

#### 3. 工单状态机与防套娃刷单护栏

```text
           deps未满                认领(CAS)            开始执行(绑定Run/席位)
  create ─────────► blocked ───► open ───────► claimed ──────────────────────► in_progress
    │                  ▲          ▲ │             │                               │   ▲
    │ deps已满          │依赖解锁   │ │转单/释放     │转单                            │   │阻塞解除
    └──────────────────┼──────────┘ └─────────────┘                               ▼   │
                       │                                                    blocked(gate/failure)
                       │                                                          │
                       │          返工次数 >= max_reworks(3)                       │
                       │◄─────────────────────┐                                   │
                       │                      │                                   ▼
   done ◄── approve ── in_review ◄── submit ──┴── rework ◄── reject ◄──────── in_progress
    │                    (先过 verify_commands 门禁)
    └── reopen(主人) ──► open

   任意非终态 ── cancel(若关联活Run须先获执行端确认退出) ──► cancelled
```

**五道硬护栏（全部在 Rust 宿主事务内执行，禁止靠 Prompt 约束）**：
1. **深度上限**：`ticket_depth <= 2`（根单 0，子单 1，孙单 2）。尝试从 `depth = 2` 开子单直接返回 `403/409 TicketDepthExceeded`；同时底层 `WorkerOrchestrator` 仍严格保持 `depth 0 → depth 1` 且子 Worker 无任何编排/工单工具，避免双层深度叠加。
2. **根单子单配额**：所有子单共享 `root_ticket_id` 的 `ticket_root_budgets.created_subtickets < max_total_subtickets`（默认 12，主人可调上限 64）。满额拒绝并提示发起 `DecisionGate` 申请扩容。
3. **总流转跳数上限**：`assign / transfer / rework / reopen` 每次原子递增 `ticket_root_budgets.hops_used`，达到 `max_total_hops`（默认 24）立即熔断拒绝，阻断同层多 Bot 无限乒乓转单或反复打回。
4. **防环与链检**：
   - 依赖图 `deps` 写入时用递归 CTE 拒绝自环、跨宿主无效 ID 与任意环路；
   - 转单与开子单由宿主追加并核验 `delegation_chain`，拒绝同一 `(node_id, bot_id)` 在当前子链重入（阻断 A→B→A）；
   - 禁止自审（`reviewer_id == assignee_id` 除主人显式自验外一律拒绝）；`require_heterogeneous_review = true` 时校验 `reviewer` 默认引擎/模型族与执行者不同。
5. **返工熔断与急停联动**：`rework_count >= max_reworks`（默认 3，呼应架构不变量）时，打回动作强制转为 `blocked(rework_exhausted)` 并自动向主人 Inbox 生成 `DecisionGate`。根单 `paused = true`（Hold）或来源 Room 触发 Hold/Stop 时，冻结所有自动工单唤醒与派单，仅允许人工取消与状态查询。

#### 4. 与 Bot、Room、Worker、受控 MCP 与内置 Skill 的打通

- **BotHome 受控工具面（零膨胀 Tier-0）**：
  - 严格保留 [tool_router.rs](../../crates/hitchd-bin/src/gateway/tool_router.rs#L35-L78) 的 7 个 Tier-0 工具和冷启 10,200 B 预算。
  - 在 `capability_load` 新增 **`ticket`** 能力包，暴露受控 `hitch_action("ticket", action, payload)`：`ticket_list`, `ticket_get`, `ticket_create`, `ticket_claim`, `ticket_start`, `ticket_comment`, `ticket_block`, `ticket_submit_review`, `ticket_review`, `ticket_transfer`, `ticket_cancel`。
  - 身份、深度、根单 ID 与可见节点全部由 `BotToolRouter` 从当前会话绑定读取，忽略任何模型自报字段。`MindAccessMode::ReadOnly` 轮次仅允许 `ticket_list` / `ticket_get`（除非该轮次是经宿主明确鉴权的工单执行/审阅席位，且即使在工单席位内仍不可擅改 `SOUL/MEMORY`）。
  - 跨机操作通过 [m5.rs](../../crates/hitchd-bin/src/gateway/m5.rs#L383-L469) `bot_dispatch` 的 `collaboration` 显式分支转发，目标宿主验 `BotCapabilityToken`、双向 `visible_nodes` 与 `allowed_mount_ids`。
- **Direct 根线程工具面**：
  - 在 [collaboration.rs](../../crates/hitchd-bin/src/gateway/collaboration.rs)（`direct_broker`）增加精简工具：`ticket_list`, `ticket_get`, `ticket_create`, `ticket_update`, `ticket_submit_review`, `ticket_review`, `ticket_link_run`。子 Worker（depth 1）经 `strip_orchestration_mcp = true` 物理剥夺全部工单与编排工具。
- **验证门禁与异构盲审闭环**：
  - `ticket.submit_review` 若工单配置了 `verify_commands` 且存在目标 `mount_id`，宿主向目标挂载节点触发 [run_verify_commands](../../crates/hitchd-workspace/src/verify.rs#L129)（要求退出码 0 且 Git 树哈希匹配，否则拒绝进入 `in_review` 并把脱敏失败输出附回执行者）。
  - 进入 `in_review` 后，按去重键 `(ticket_id, event_seq, reviewer_bot_id)` 唤醒盲审 Bot 的独立审阅上下文：仅投喂工单契约、验收标准、Diff/Artifact 引用与 `VerifyGateReceipt`，严禁注入执行者对话历史（遵循 `context_firewall` 8 KiB 单摘要上限）。
- **与 Room 的低噪音联动**：
  - 关联 `group_id` 的工单仅在 `created / blocked(decision_gate) / in_review / rework / done / cancelled` 六个节点向群流投递一条 `message_kind = status` 的脱敏进度卡（按 [group_chat.rs](../../crates/hitchd-orchestrator/src/group_chat.rs#L11) 规则 `status` 不唤醒群内 Bot，杜绝群风暴）。
- **内置技能**：
  - 新增 `runtime-assets/skills/hitch-tickets/SKILL.md`（指导何时开单而非群聊、验收标准写法、提审/盲审/返工纪律、防套娃与升级 DecisionGate 边界），编译进 [skills.rs](../../crates/hitchd-acp/src/skills.rs#L22-L42)（数组从 4 增至 5），同步更新 `hitch-rooms/SKILL.md`、`hitch-cli/SKILL.md` 与 [runtime.rs](../../crates/hitchd-bin/src/gateway/runtime.rs#L638-L664) 的 `<hitch_skills>` 索引。

#### 5. RPC 协议与 `hitch ticket` CLI

- **协议文件**：新增 `crates/hitchd-protocol/src/tickets.rs`，在 [rpc.rs](../../crates/hitchd-protocol/src/rpc.rs) 增量注册 16 个方法（全部 64 位整型过 `safe_int`，写方法统一 `#[serde(deny_unknown_fields)]`）：
  - 查询：`ticket.list`, `ticket.get`, `ticket.events`, `ticket.sync_since`
  - 写操作（均带 `request_id: String` UUID，变更类必带 `expected_revision: u64`）：`ticket.create`, `ticket.update`, `ticket.assign`, `ticket.claim`, `ticket.start`, `ticket.comment`, `ticket.block`, `ticket.submit_review`, `ticket.review`, `ticket.transfer`, `ticket.close`, `ticket.reopen`, `ticket.cancel`, `ticket.hold_set`
  - 推送事件（`RpcEvent`）：`event.ticket_updated(TicketChangedNotification)`、`event.ticket_resync(EmptyParams)`（订阅 `Lagged` 时强制下发，复刻 `event.group_resync`）。
- **Agent-First CLI（`crates/hitchd-bin/src/cli/tickets.rs`）**：
  - 延续 [cli/mod.rs](../../crates/hitchd-bin/src/cli/mod.rs) 约定：stdout 仅结构化输出（`--json` 单对象/数组），stderr 承载诊断与每 15s `_keepalive`，写命令自动补 UUID `--request-id` 并回显。
  - 命令族：`hitch ticket list / show / create / update / assign / claim / start / comment / block / submit / review / transfer / close / reopen / cancel / hold / watch`，同步注册进 `hitch agent-context --json` 与 `hitch skills get tickets`。

#### 6. 极简前端 UI（贴合 Orca×Alma 视觉与 PM-708）

- **顶层导航**：在 [App.tsx](../../packages/web/src/App.tsx#L232-L237) 的 `navigation` 增加 `["tickets", "工单", IconTicket]`（位置在「审批」旁，带待办计数徽章）。
- **极简工单视图（`packages/web/src/Tickets.tsx`）**：
  - 顶部单行极简工具条：`待我处理` / `全部` 切换 + 状态/Room/项目/Bot 轻筛 + `看板 / 列表` 视图切换 + `新建工单`。
  - 看板收敛为 4 泳道：`待处理（open / blocked）` · `执行中（claimed / in_progress / rework）` · `待验收（in_review）` · `已结束（done / cancelled，默认折叠或分页）`。
  - 严格遵守 **PM-708** 与 `unslop-tokens`：每列/列表硬限高（`max-height` + 独立 `overflow-y: auto`）、首屏 30 条分页加载、窄屏自动退化为单列状态 Tab，深浅主题文本与徽章对比度 ≥ 4.5:1。
- **统一右侧工单详情抽屉（`packages/web/src/TicketDrawer.tsx`）**：
  - 复用 `.sheet.right` 与 `ContextInspector` 壳层。展示：短编号/状态/版本/权威宿主在线态、护栏指标（`深度 x/2 · 返工 x/3 · 跳数 x/24`）、验收标准、`VerifyGateReceipt` 徽章、关联 `WorkerRun` / `Delivery` / `Artifact` 跳转、阻塞中的内联 `DecisionGate` 审批卡（按 `content_id` 隔离草稿）、流转操作与分页时间线。
- **存量界面零割裂整合**：
  - [RoomGoals.tsx](../../packages/web/src/RoomGoals.tsx)：共享目标白板保留，下方任务区改由 `ticket.list({ group_id })` 驱动，点击条目拉出 `TicketDrawer`，既有 ARIA 语义保持兼容。
  - [Inbox.tsx](../../packages/ui-core/src/Inbox.tsx)：工单触发的 `DecisionGate` 与指派给主人的 `in_review` 工单自然汇入审批收件箱，一键跳抽屉处理；不破坏现有 53+ 前端单测的 role/name 约束。

---

### 分阶段验收矩阵

| 阶段 | 必测场景（本机 + 直连 + 中继） | 放行断言 |
| --- | --- | --- |
| 1 | v18 含存量 `room_goal_tasks` 升 v19、事务中断重开、`group.task_*` 兼容读写、依赖成环、深度 > 2、子单 > 12、跳数 > 24、自审、返工第 3 次、并发双 `claim` | 存量零丢失、`group.task_*` 回归全绿；越界全部在入库前拒绝；返工第 3 次自动转 `blocked(rework_exhausted)`；并发抢单仅 1 成功、其余 409 |
| 2 | 跨机创建/流转路由到权威宿主、同键同参重试、同键异参冲突、宿主离线读写、断网重连游标补拉、WS `Lagged` 重同步、`verify_commands` 失败拦截、`hitch ticket` 管道/超时保活 | 跨机零双单与脑裂；补拉无漏项、无乱序、离线不假写；验证命令非 0 或树哈希不符拒绝进 `in_review`；CLI stdout 始终纯净可解析 |
| 3 | BotHome 冷启字节计数、Tier-0 数量校验、`capability_load("ticket")`、伪造 `actor_id/depth/root_id`、子 Worker 越权调 `ticket_*`、跨机 `bot_dispatch` 令牌失效、A→B→A 互转、异构盲审上下文防火墙、Room `status` 卡片零唤醒、Hold 急停 | L0+L1 ≤ 10,200 B 且 Tier-0 仍 7 工具；伪造与子 Worker 越权全部 403；盲审上下文不含执行者推理日志；Hold 后零自动唤醒；Room `status` 零风暴 |
| 4 | 工单看板/列表与抽屉交互、宿主离线只读锁、并发改单 409 冲突刷新、大列表（200+ 工单）窄屏双主题布局、RoomGoals 投影联动、Inbox 审批草稿隔离、旧 UI 单测全回归 | PM-708 验证操作区与输入框始终可达；深浅双主题对比度达标且 `unslop-tokens` 0 违规；`pnpm verify:web` 与无头 Chrome 静态核验全绿 |

## 已排除的死路 / 关键发现

- **禁止与 `room_goal_tasks` 并行造第二套任务表**：两者若并存会导致 Room 目标面板与工单视图状态脱节、同一任务被重复派单；必须由 v19 吸收统一。
- **禁止对工单采用无主 LWW（纯 `mesh_oplog` 覆盖）**：抢单、状态流转、返工计数与配额扣减均为强不变式操作，必须走单宿主权威 CAS + 有序游标镜像同步。
- **禁止把工单工具塞进 BotHome Tier-0**：会直接突破 L0+L1 10,200 UTF-8 字节上限；必须通过 `capability_load("ticket")` + `hitch_action` 按需加载。
- **禁止为工单另建执行队列或用 PTY 推断工单进度**：执行层必须继续复用 `WorkerOrchestrator` / `AcpEndpoint`，人工终端仍仅限 `hitchd-pty` / `ui-terminal`。
- **历史事故防线（须注入故障回归）**：
  - **PM-415**：SQLite 禁止持活跃游标嵌套查询（`ticket.list` / 依赖解锁先收键释放游标再批量读）。
  - **PM-450**：工单内部席位推理与盲审上下文在生产端物理隔离，禁止靠 UI 过滤；断言历史、WS、Room 与 Mesh 零泄漏。
  - **PM-494**：取消关联活 Run 的工单须等执行端确认退出后再落 `cancelled`，重连与重启不复活已停任务。
  - **PM-708**：看板泳道、列表与抽屉时间线全部硬限高、独立滚动、分页懒加载，大列表窄屏验证交互不遮挡。
  - **TK-LOOP（新增工单特化防线）**：同时注入“深度套娃”“同层 A→B→A 转单”“反复 reject 打回”“重开绕过配额”四类循环用例，验证全部在硬上限前熔断并归口 Inbox。

## 下一步与验证命令

- **下一步**：负责人确认上文 D-1 ~ D-4 取舍点并拍板本方案后，切独立开发 worktree 从阶段 1（契约 + v19 迁移 + 状态机内核）开工。
- **本单验证**（文档只读校验，不编 Rust）：
  - `node scripts/rule-index.mjs check`
  - `git status --short`
  - 核对所有源码相对路径与行号可达
- **后续实现期必跑门禁**：
  - 协议：`HITCH_UPDATE_BINDINGS=1 cargo test -p hitchd-protocol --test export` 后默认环境跑 `cargo test -p hitchd-protocol` 与 `pnpm --filter @hitch/protocol typecheck`
  - 后端受影响 crate：`RUST_TEST_THREADS=4 cargo check -p <crate> && RUST_TEST_THREADS=4 cargo test -p <crate>`（依次覆盖 `hitchd-storage`、`hitchd-orchestrator`、`hitchd-acp`、`hitchd-bin`）
  - 前端：`pnpm verify:web` + 无头 Chrome 多宽度×双主题静态核验
  - 云端全量：Grok Build `niancapy/Hitch` macOS 跑 `pnpm install --frozen-lockfile && pnpm verify`（含 Clippy `-D warnings`）与异构独立盲审（[REVIEW.md](../../REVIEW.md)）

## 4. 收尾回执（主控与 Worker 通用）

- **分支与提交**：位于干净 `main @ 8b95330`（未提交、未推送、未动 `main`），仅新增未跟踪方案文档 [docs/plans/2027-01-02-ticket-system.md](2027-01-02-ticket-system.md)，业务代码与运行时行为零变更。
- **实跑结果**：静态核对 18 份迁移、139 个 RPC、4 份内置技能、网关调度与前端 UI 源码；`node scripts/rule-index.mjs check` 退出 0，`node scripts/rule-index.mjs for docs/plans/2027-01-02-ticket-system.md` 命中 `docs/rules/orca-orchestration.md`，全部 44 处源码相对路径与行号链接校验 0 坏链，`git status --short` 仅含本方案单。
- **范围与风险**：本单仅冻结方案，未编译 Rust、未执行实现期测试或云端验证。D-1 ~ D-4 取舍点已于 2027-01-02 全部拍板确认（全采推荐方案），与阶段 1 契约完全一致。
- **候选错题**：无。
