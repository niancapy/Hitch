# 跨设备会话清理、统一交接与多 Worker 异步编排（2027-01-01）

> 基线 `main @ ff6a606`。本稿冻结三阶段的职责、接口和失败语义，供负责人确认后分段实施。控制端负责交互，数据宿主裁决变更，执行节点负责进程与工作区。三者可以是不同设备。

## 前置实证与裁决（复杂需求、新依赖或大重构必填）

- **实证核对**　核对 `ff6a606^1..ff6a606`、下列源码及调用方，参照 Alma Lead / Swarm 技能说明和 `orca skills get orchestration --full`。以下为静态证据，未测时延或吞吐。
- **目标与护栏**　同一操作在本机、直连和经一次中继时具有相同的授权与失败语义。删除后重连不复活，交接只生成一个目标，派单丢回包不双起，父线程忙碌或重启不丢回执。
- **四选一裁决**　`Adapt`（调整后采用）。采用 Alma 的单一交接入口和定向汇报、Orca 的依赖与回执机制，由 Hitch 宿主验证身份、持久化并调度。人工终端保持独立，子 Worker 只有执行和回报权。

| 对照 | Hitch 实证与裁决 |
| --- | --- |
| Alma Lead 将停止事件汇成 `<lead-report>` 唤醒，Swarm 用 `@mention` 指定接棒者，Lead Handoff 以摘要和下一步开启新会话 | 用持久化父子关系定向合并，忽略正文中的提及和伪造标签。四种交接共用预览、确认、创建与溯源管线。 |
| Orca Task DAG `deps`、Mailbox 唤醒、`worker_done` / `ask` / Decision Gate、同链 3 次派发失败熔断、`unverifiable` 禁止自行恢复 | 复用 [worker.rs](../../crates/hitchd-orchestrator/src/worker.rs) 的限定作用域、Profile、配额和脱敏报告。把任务结果、进程存活证据和投递确认分开，禁止用终端活动推断完成。 |
| 本机生命周期 | [GatewayState::orchestrator](../../crates/hitchd-bin/src/gateway/orchestration.rs) 每次 `new`，`tool_router.rs` 分次调用会得到不同的 `active`、`changes: watch` 及其中的 `reply: oneshot`。SQLite 能查 Run，跨调用回复和取消却可能找不到活任务。[workers.rs](../../crates/hitchd-storage/src/workers.rs) 已同事务保存 Run 和待答问题，尚无可靠反馈发件箱。 |
| 跨机执行 | [remote.rs](../../crates/hitchd-bin/src/gateway/orchestration/remote.rs) 每次建随机 `transfer`，`receive_worker` 遇 `target_mount_id` 要求启用 Bot 且验证令牌，链路变化可直接返回。远端 `WorkerPermission(None)` 默认拒绝，本地为 `Some(mailbox)`。`cleanup_worktree_async` 常规清理失败后可强删脏树。 |
| 契约缺口 | [orchestration.rs](../../crates/hitchd-protocol/src/orchestration.rs) 已有 `WorkerRunSummary`、`WorkerQuestion`、`WorkerTaskReport` 与 Chat 专用交接类型。`WorkerRunStatus` 仅覆盖 queued / running / waiting_reply / completed / failed / cancelled，缺 DAG、派发身份、失联证据和反馈游标。 |

遵守[六条架构红线](../architecture/invariants.md)，每阶段按对应边界验收。

1. TS 只做交互与投影，Rust 决定状态和权限，所有推理只经 `hitchd-acp::AcpEndpoint`。
2. 控制与自治面零 PTY。人工终端由 `hitchd-pty` / `ui-terminal` 承载，`hitchd-acp`、`hitchd-orchestrator` 均不得依赖 PTY 或解析屏幕。
3. 目标节点枚举、实例化前均 `ensure_enabled`。BuiltinPi 用独立 agent-dir，SystemPi 用 `--no-session` 和 system-mirror 副本，均只经 `hitchd-guard.ts` 注入权限钩子。
4. 节点配置仅由目标校验 `expected_revision`，同目录 `fsync + rename` 后热更新。交接和派单不改设备默认配置。
5. 托管命令统一 `ManagedChild`，整树回收。Windows 默认无窗口并绑定 JobObject，交互终端沿用 ConPTY 生命周期。
6. 拒绝并继续选 `reject_once`。编排最多两层，根 depth 0、子 depth 1，本地和远端启动时均用 `child_registry` 剥离子进程的 `worker-mcp`、`board-mcp`、相关参数、环境和凭证。

## 边界与验收

- **目标与验收标准**　按 1 → 2 → 3A → 3B 顺序交付。每段先固定失败用例，再按文末矩阵验证本机与跨设备行为。三阶段全部通过后统一发布。
- **当前状态**　从干净的 `main @ ff6a606` 创建 `docs/cross-device-orchestration-plan`。本次唯一新增文件为 `docs/plans/2027-01-01-cross-device-session-handoff-and-orchestration.md`，无业务、生成物、锁文件或版本变更。
- **写入范围（In-scope / Out-of-scope）**　以下仅划分后续实现写权。共享文件按阶段串行，先冻结协议、迁移与回归样例，再分派互斥文件。每条轨道同时负责对应测试和子系统设计。

| 轨道 | 独占写入范围 |
| --- | --- |
| 主控契约 | `crates/hitchd-protocol/src/{rpc,pty_and_surface,thread,orchestration}.rs`、协议测试和 `packages/protocol/src/{generated,client.ts}`，生成目录只用导出测试更新。主控独占规则索引和发布清单。 |
| 存储 | `crates/hitchd-storage/{migrations,src}`，只追加迁移，负责会话删除、交接关联、任务依赖、Run、邮箱、游标和交付物关联。 |
| 执行 | 1–2 的 `crates/hitchd-pty`，2–3 的 `crates/hitchd-orchestrator`、`crates/hitchd-workspace` 各由单一作者负责。 |
| 网关 | `crates/hitchd-bin/src/gateway` 的 RPC、Socket、Mesh、PTY、编排、工具路由与 Lody 接线归同一集成者，传输层变动单列 `crates/hitchd-mesh`。 |
| 客户端 | `packages/web`、`packages/ui-core`、`packages/ui-terminal` 各包独占，跨阶段复用同一菜单、对话框和订阅入口。 |

禁止顺带启用 Bot、改工作区内容或 Git 历史、引入新依赖、手改生成文件。`AGENTS.md`、`LESSONS.md`、`docs/architecture/invariants.md` 只读。公开 API 和 Schema 在本稿确认后方可实现，超出冻结范围回主控裁决。

### 三阶段总览与冻结契约

| 阶段 | 用户可见结果 | 权威状态 |
| --- | --- | --- |
| 1 | 统一手动新建，按行停止、关标签或永久清除 | 控制端管标签，原宿主管会话 |
| 2 | 右上角「交接」覆盖 Chat / Terminal × Chat / TUI | 源端核对来源，目标端解析挂载并创建，双方记录关联 |
| 3A → 3B | 根线程派单，子任务异步汇报，跨机问答、审批与交付 | 父线程宿主管 DAG 与唤醒，执行节点管去重、进程、回执和工作树 |

统一以 `(origin_node_id, kind, id)` 定位对象，`target_node_id` 指向实际处理请求的节点。跨机复用认证 Mesh，宿主逐次校验来源、配对仍有效、控制者身份、对象归属及操作权限。远程 Direct 沿用 [mesh/chat.rs](../../crates/hitchd-bin/src/gateway/mesh/chat.rs) 的控制者与宿主绑定，禁止仅凭 ID 或挂载路径授权。新方法纳入 Rust RPC 方法表，序号遵守 `safe_int`。旧端缺能力时禁用并说明，禁止静默转本机或降级成更宽权限。

### 阶段 1 · 拆除互换，按会话管理生命周期

**精确拆除**　移除 `WorkspaceTabBar.tsx` 的 `[ 对话 | 终端 ]`、`onSwitchMode`、`activeMode` 和 `.ws-mode-switch` 样式。清掉 `App.tsx` 的 `switchWorkspaceMode`、`modeHistory`（含草稿晋升更新）、`modeFocus`、`focusMode` 与快捷键分支。移除 `desktopWindow.ts` 的 `isWorkspaceModeShortcut`、`Settings.tsx` 提示、`ContextMenu.tsx` 和 `Composer.tsx` 的按键拦截及输入器「切换到终端模式」入口，释放 `⌘⇧\` / `Ctrl+Shift+\`。同步 README 和测试。保留 `+`、空态与侧栏快捷新建共用的手动 Chat / Shell / TUI 选择、混排标签、分屏、底部抽屉与启动偏好。

**Alma 风格行菜单**　`OrcaSidebar.tsx` 的 `session(item, isTab)` 为已打开行和全部「其他会话」行绑定同一 `ContextMenu`，支持右键与键盘，操作固定到触发行的设备、工作区、会话与标签实例。复用别名和置顶偏好，按设备分键。危险项分隔置底，离线禁用远端写入并保留行。

| 行操作 | 冻结行为 |
| --- | --- |
| 重命名 / 置顶或取消置顶 / 交接 | 前两项更新本机投影。交接在阶段 1 复用已有 Chat 能力，未支持的来源说明原因，阶段 2 统一入口。 |
| 停止 | Chat 对指定 Turn 调 `thread.cancel`，终端调 `pty.kill` 并等待远端确认退出。保留历史和已退出行，未运行时禁用。 |
| 关闭标签 | 只关闭指定标签、释放对应订阅或 detach，保留会话和后台进程。「其他会话」无标签时禁用。从 `App.tsx` 的关标签、快捷键和批量关闭路径移除 `closeTerminal` / `killRunningTerminalsBatch` 的杀进程副作用。 |
| 永久删除 | 二次确认展示设备、标题、删除范围，明确「绝不删除工作区文件或 Git 历史」。运行中须先停止并获确认，未确认或仍有活跃子任务时拒绝。草稿仅本地丢弃，BotHome / WorkerRun 不允许按 Direct 删除。 |

- `pty.remove(target_node_id, pty_id)` 清除已退出会话的管理器条目、挂载流、内存环和 `pty_sessions` 记录。复用 `PtySessionManager` 的退出完成信号和 `delete_pty_session`，与默认 3600 秒保留期清理互斥。完成后发 `event.pty_removed(origin_node_id, pty_id)`。
- `thread.delete(target_node_id, thread_id)` 在宿主会话锁内复查空闲和权限，禁止新 Turn 插入。事务清除 Direct、事件、检查点记录、排队消息、续跑和待处理审批，解除订阅与关联，不删除独立产物、Git 对象或其他会话。提交后发 `event.thread_deleted(origin_node_id, thread_id)`。
- 两者返回对象键和 `removed`，授权范围内重复删除返回 `false`。通知仅给获权客户端。成功回包或事件按节点清理列表、标签、缓存、别名与置顶，递增节点变更序号，忽略迟到快照。超时显示待核实，重连按宿主列表对账，禁止本地假删。
- [pty/remote.rs](../../crates/hitchd-bin/src/gateway/pty/remote.rs) 断链已手拼 `reason: "disconnected"`，`PtyExitedNotification` 未声明，`client.ts` 与 `useGateway.ts` 都会误置 `running=false`。补可选 `reason`，统一类型化发送。`disconnected` 只标连接中断，保留偏移量，重连 `pty.list` 后再 `pty.attach`。`exited` 表示进程退出，旧端缺字段时本地沿用退出语义、远端先查列表，禁止由空退出码推定死亡。

### 阶段 2 · 右上角跨设备 2×2 统一「交接」

右上角和行菜单共用 `HandoffDialog`。选源会话 → 目标设备、挂载、Chat 或 TUI、已启用引擎 → 编辑简报和下一步 → 确认。`hitchd-bin` 组合两轨，`workspace.handoff` 仅接受人工请求，复用 `thread.handoff` 的 Chat 语义，保留其原有入参与返回值。

| 来源 \ 目标 | Chat（Direct / ACP） | TUI（人工终端） |
| --- | --- | --- |
| Chat | 复用 `build_handoff_context` 和 `HandoffEngine` 的选型、脱敏及结构化上下文，在目标创建 Direct 并启动交接 Turn | 源端生成同一简报，目标落临时文件并启动 `AgentTuiWorker`，由用户在 TUI 内引用 |
| Terminal（Shell 或 TUI） | 用户自写说明，可手动摘录辅助编辑。仅提交用户确认的交接稿，人工确认发送后才进入 Chat | 用户确认交接稿后，目标落临时文件并新建 TUI，不重放按键或命令 |

1. **源端取材**　仅用户点击交接后可调用 `pty.export_excerpt(target_node_id, pty_id)`。调用须持有一次性、短时、绑定源会话和获权交互连接的预览凭据。宿主从 `PtyRingBuffer` 有界取尾部，去 ANSI、OSC 和控制序列，按工作区密钥脱敏后按 UTF-8 边界限至 8 KiB，返回 `text, truncated`。越界或无法安全解析时退回手填。预览可删改、取消即丢弃，确认时再脱敏限长。原始字节和未确认片段不落库、不进日志、`thread_events` 或后台摘要。禁止向 MCP、Worker、自治和自动推理面开放，禁止自动投喂屏幕内容。
2. **目标寻址**　`workspace.handoff` 携 `handoff_id`、源对象键、`target_node_id`、目标 `mount_id`、目标类型、引擎选择和确认稿，返回交接 ID、源和目标对象键。源和目标分别向原控制端验权。现有 [handoff.rs](../../crates/hitchd-orchestrator/src/handoff.rs) 在本库用 `..source` 建线程，[mesh.rs](../../crates/hitchd-bin/src/gateway/mesh.rs) 拒绝转发 `ThreadHandoff`。保留入口，在网关拆分源端准备和目标端创建，跨机禁止照抄源路径或直接放开旧 RPC。目标按本机 `mount_id` 校验节点、项目、真实路径、访问策略、引擎和租约，缺失或冲突就停止，不回退到同名目录。
3. **交付与恢复**　目标在 `HITCH_HOME` 私有受管临时目录独占创建简报文件，限制为当前用户可读写，防链接替换。Chat 经结构化输入读取确认稿，TUI 仅提示用户引用目标端文件。简报正文禁止进入 `extra_args`、argv、环境变量或项目目录。消费完、失败、取消或到期即清理，启动时清扫过期残留。源有活跃任务时先请求用户停止，目标失败保留源供恢复，不自动杀源终端。
4. **双向溯源**　目标按 `(控制端, handoff_id)` 幂等创建，同键不同内容拒绝。回包丢失查原目标，禁止重复启动。双方只持久化关联键与必要展示元数据，缺一侧则重连补记。目标显示「交接自」，源显示「已交接至」，可按设备跳转。离线、已删或无权时禁跳，不能据此恢复已删内容。

### 阶段 3 · 跨设备多 Worker 与异步反馈

```mermaid
flowchart LR
    U["控制端 · 父线程 / 人工决策卡"] <--> R["父线程宿主 · Direct 根协调者 depth 0"]
    R --> D["共享 WorkerOrchestrator · DAG / dispatch_id"]
    D -->|"本机或已认证 Mesh"| E["执行节点 · 去重 / 有界队列 / 并发许可"]
    E --> W["子 Worker depth 1 · ACP · 无编排 MCP"]
    W -->|"done / ask / 权限 / Turn 终态"| O["执行节点 SQLite · Run + 回执 seq"]
    O -->|"按序补推"| I["父线程宿主 SQLite · 收件去重 / owed"]
    I --> L["Lody 锁 · Hold / 合并窗口"]
    L -->|"系统反馈"| R
    R -->|"答复 / 决策 / 取消"| E
```

**状态机**　保留现有 Run 六态，依赖、派发与存活另记，防止断网改写业务终态。

```text
Task      blocked(deps) → ready → dispatched → succeeded | failed | cancelled
Run       queued → running ⇄ waiting_reply
          queued | running | waiting_reply → cancelled（执行端确认）
          running → completed | failed
Dispatch  同链可证实未启动或已退出的非业务失败 → ready 重试 → 第 3 次 circuit_broken
存活      reachable → unreachable（链路丢失）→ unverifiable（无法核实）
          原宿主对账 → 仍在运行 / 已结束 / 仍不可验证
反馈      owed → 已认领批次 → 父 Turn 持久接纳 → 已消费
```

#### 3A · 调度、执行与持久化反馈

**共享实例与权限**　`GatewayState` 惰性持有每网关唯一的 `WorkerOrchestrator`，沿用 `Weak<GatewayState>` 后端，访问器只克隆共享句柄。工具、交接、问答、取消和调度器共用 `active`、`watch` 和 `oneshot`。重启从库恢复未结项并对账，内存句柄仅服务当前进程。禁止为每次调用另起 `worker-mcp` 打开同一 `state.sqlite`。

| 主体 | 暴露能力与限制 |
| --- | --- |
| 用户授权的根 Direct | `runtime.rs` 的现有 broker 受 `bots_enabled` 限制，`BotToolRouter::start` 还要求 BotHome。分离 Direct 工具路由，复用网关代理，默认关闭 Bot 也可用。宿主从真实线程绑定 depth 0、父 ID、获准设备与挂载，拒绝调用方自报作用域。 |
| 根工具 | `worker_spawn` 提交任务、`deps`、目标和 Profile 或 adapter，立即返回任务标识。`worker_list` 只列本父线程任务，`worker_inspect` 查限定 Run，`worker_reply` 精确答题，`worker_cancel` 请求取消并等宿主确认。`worker_mcp.rs` 现有 `worker_wait` / `worker_release` 不提供列表和远端取消确认。新增列表复用 `list_worker_runs` 并校验父作用域，取消复用 `worker_release` 的本机回收逻辑，保留原 `worker_wait` 等兼容入口，禁用轮询驱动。 |
| 子 Worker | 强制 depth 1 和 `strip_orchestration_mcp=true`。只允许用绑定本次 Run 的单向上报通道发 `worker_done`、`worker_ask`，不能列任务、派生、代答或调用看板工具。无专用通道的适配器由 Turn 终态兜底。 |
| 执行节点 | `receive_worker` 分流受控 Direct 与 Bot。Direct 必须核实认证来源、父线程授权、目标挂载、派发范围与有效期。Bot 仍强制 `bots_enabled`、`visible_nodes` 和能力令牌。身份混用、授权过期或旧端不支持均拒绝。 |

**派单与故障边界**

3B 交付保护通过前，3A 禁止向远端临时工作树派发可写任务。

1. 父宿主事务保存任务及 `deps`，拒绝跨父线程、缺失、自环和环路。所有前置成功后原子解锁一次，失败、取消或熔断阻塞下游并显示原因。`worker_done` 报失败保留失败，审阅或验收未过不解锁。
2. 首次派发前持久化 `dispatch_id = (父宿主, parent_thread_id, task_id, attempt)` 的确定性编码。传输重试仅换 `transfer`。执行节点先按来源与派发 ID 唯一登记，再入有界队列，获本节点共享许可后才建工作树和进程。重放返回原 Run 或结果，同键异载荷拒绝。队满明确返回未接纳和退避信息，终态或启动失败归还许可。崩溃窗口先核实原进程，禁止盲目再起。
3. Mesh 断开只撤销订阅，执行与回执脱离连接存活。`unreachable` / `unverifiable` 时冻结派发、跨机 fallback 与写租约转移。超时、取消请求、租约到期、收到业务报告均不能证明退出。先向原节点按 `dispatch_id` 核实，确认未启动或进程树已退出且旧写权失效，才可新建 attempt。沿用 `lease_epoch` 拒绝旧写入。
4. 同一任务重试链连续 3 次已证实的非业务失败（如启动、握手失败）置 `circuit_broken`，任务失败并交人工，同链成功后清零。断线重放不重复计数。业务失败、用户取消、配额冷却及验收返工各走原有规则，预算不可核实禁止自动降级。

**持久化 `owed` 与单调 `seq`**

1. `worker_ask` 同事务写问题与 `waiting_reply` 后立即结束本轮，释放推理许可，休眠期间零模型调用、零轮询。答复落库后重新获取许可，按原 Run 恢复。`worker_done` 提交结果，网关核对 Turn 终态，缺显式回报时由网关统一收集本机与远端 Turn 终态兜底（含 `runtime::terminal`）。以 Run、轮次和事件类型去重，已挂起提问不被轮末覆盖，显式结果与兜底只结算一次。
2. 执行宿主在同一 SQLite 事务更新 `worker_runs`、`worker_mailbox` 和待投递回执，按 `(执行节点, dispatch_id)` 递增 `seq`，记录 `owed=true`。提交后推送，断网留在执行宿主。父宿主事务去重入库、更新任务投影、设置父线程待唤醒 `owed` 后才 ACK 连续高水位。乱序不越洞，重连从最后 ACK 后补推，重复只补 ACK。执行端收到 ACK 才清对应回执的 `owed`，父线程消费单独确认。
3. 父调度器复用 [Lody](../../crates/hitchd-bin/src/gateway/lody.rs) 的 `dispatch_next_queued_message` 与 `try_lock_session_and_workspace`。忙时保留待办，用户消息优先，空闲从首条待办起等 5–8s 合并，最迟 8s 尝试认领。锁内复核父线程、权限、预算与 `Hold`。急停锁持久化，冻结自动派发和唤醒，继续收件与允许取消，人工解除后重扫。
4. 按父线程与本批各流高水位生成唯一批次，系统来源标为 `worker_feedback`，携设备、Run、状态、疑问及脱敏摘要。按不可信数据呈现，严禁伪装成用户指令。沿用报告上限（单摘要 8192 UTF-8 字节，最多 128 条路径，每条 4096 字节），合并正文也限 8 KiB，超限标 `truncated` 并提供 inspect 引用，未纳入项留待下一批。父 Turn 与批次接纳记录同事务持久化才清对应 `owed`，失败释放认领，重启按批次查重。处理中新增回执不被旧批次清掉。

#### 3B · 跨设备提问、审批、交付与 UI

- **提问与审批**　将远端 `WorkerPermission(None)` 换为绑定派发的 Mesh 回传处理器。`worker_ask` 和 ACP `WorkerPermission` 沿同一可靠回执通道送至协调端，区分业务问题与权限请求。父协调者可在授权内 `worker_reply`，涉及新增权限、不可逆选择或超出授权时升级为统一 `Ask / DecisionGate` 人工卡。权限挂起保留原 ACP 请求句柄，不将其当成可自由重放的普通问题。
- **防错答**　卡片展示设备、引擎、动作、影响和选项，携 `dispatch_id, run_id, question_id/request_id, content_id`。内容 ID 绑定请求版本、动作和选项，修改即换 ID。宿主核实来源、权限、未过期和仍待答，原子消费一次，旧卡、跨 Run 和重复答复不得生效。仅对匹配请求传递一次批准，普通文本不能授权。拒绝继续用 `reject_once`，断网不自动批准，失效请求重新提请。
- **工作树交付**　目标按 `target_mount_id` 复用 `PreparedMountWorkspace`。ReadOnly 禁提权，InPlaceExclusive 核租约，GitWorktree 为每次派发隔离。显式清理、`Drop` 和异常恢复统一检查交付状态，取消、失败、未跟踪文件、脏树或结果未确认时保留工作树和分支，禁止强删。保留时向父端提供可定位的节点与挂载引用。
- **交付选择**　`keep_worktree` 原地保留供接手。patch 记录基线、受控差异和未包含文件，commit 仅在获准的隔离分支提交，记录基线与提交 SHA，不移动主分支。复用 `run_artifacts` 和 `mesh.push_artifact` / `mesh.list_artifacts`，按线程关联产物 ID，内容独立传输，核验长度及 `sha256_hex`，不外发缓存路径。交付确认前不清理，遗漏、校验失败或仅有本地提交时继续保留。只有确认已交付且无未保存变更的临时树才允许正常移除。
- **父线程子任务面板**　在父线程提供轻量「子任务面板」，按任务展示设备、引擎、依赖、状态、存活证据、待答卡与答复、摘要、产物和跳转。通过受权列表、订阅和重连补拉恢复，失联显式标「无法核实」，禁重派。跳转回原节点详情，审批按内容 ID 隔离草稿。面板提供 Hold / 恢复与取消，关闭面板不影响调度。

## 进度

- [x] 核对 `ff6a606` 与调用方，形成三阶段设计稿。
- [ ] 负责人确认契约与权限范围，阶段 1 完成互换移除、会话管理和断链纠偏。
- [ ] 阶段 2 完成四种交接及双向溯源。
- [ ] 阶段 3A 完成共享编排、派发去重、DAG、可靠回执与合并唤醒。
- [ ] 阶段 3B 完成跨机问答审批、工作树交付与子任务面板。
- [ ] 各阶段异构盲审、云端 macOS 全量验证、统一升版与获批发布。

## 已排除的死路 / 关键发现

- PTY-first 替代 ACP、解析终端输出判断进度、静默抓取摘录，均越过双轨隔离。人工确认稿是终端交接唯一可带出的文本。
- 直接给子 Worker 开 `worker_spawn`、复用 Bot 身份或允许正文 `@mention` 触发派单，都会绕开深度和授权限制。
- 把简报放进 `extra_args` / argv、照搬源机绝对路径、断网后本机兜底，分别会泄露内容、写错目录或重复执行。
- 仅前端隐藏行会被列表补拉恢复。仅靠 `watch`、`oneshot` 或随机 `transfer` 无法跨重启对账。任务结束和进程退出必须分别举证。

## 下一步与验证命令

**下一步**　主控确认本稿后冻结分阶段接口，在授权集成分支按文件派发。以下实现与发布命令均为后续门禁，本次仅运行文档检查。遵守[测试规范](../rules/test-standards.md)，隔离临时 `HITCH_HOME`、数据库、Git 和回环端口，使用本机替身与可控时钟，记录首次失败、耗时、退出码及未覆盖平台。

**文档检查**　暂存后执行 `node scripts/rule-index.mjs for --diff`、`node scripts/rule-index.mjs check` 和 `git diff --cached --check`。提交后执行 `git diff --check main...HEAD`、`git diff --name-status main...HEAD`、`git status --short`，仅允许新增本文件。

**各阶段共同命令**　实现时根目录执行 `pnpm install --frozen-lockfile`。协议变化先用 `HITCH_UPDATE_BINDINGS=1 cargo test -p hitchd-protocol --test export` 更新生成目录，复查差异，再在默认环境运行 `cargo check -p hitchd-protocol`、`cargo test -p hitchd-protocol`、`pnpm --filter @hitch/protocol typecheck`。前端执行 `pnpm verify:web`。矩阵中每个受影响 crate 均运行 `cargo check -p <crate>` 和 `cargo test -p <crate>`，含新增影响的 crate。仓库全量与 macOS 校验只在 Grok Build 云环境执行。

| 阶段 | 追加验收命令（仓库根目录） | 必须观测的结果 |
| --- | --- | --- |
| 1 | `cargo check -p hitchd-pty -p hitchd-storage -p hitchd-bin && cargo test -p hitchd-pty -p hitchd-storage -p hitchd-bin`、`pnpm verify:web` | 互换入口和按键拦截消失，手动新建与分屏可用。默认网关真实挂载，所有行可操作，关标签不杀进程、停止不删记录、永久删除后重启不复活。拒绝越权与在跑删除，断网不报退出，乱序列表不复活，Git HEAD 和工作区内容不变。 |
| 2 | `cargo check -p hitchd-pty -p hitchd-orchestrator -p hitchd-bin && cargo test -p hitchd-pty -p hitchd-orchestrator -p hitchd-bin`、`pnpm verify:web` | 四格逐一覆盖同机、跨机不同路径、目标离线、挂载撤销、引擎禁用、回包丢失。双向跳转正确且仅创建一次。含 ANSI、密钥、超长多字节和取消预览，核对 argv、日志、事件、临时文件权限与回收。 |
| 3A | `cargo check -p hitchd-storage -p hitchd-orchestrator -p hitchd-bin && cargo test -p hitchd-storage -p hitchd-orchestrator -p hitchd-bin` | 分次获取服务仍可回复和取消。Bot 关闭可派 Direct，子工具越权失败。DAG 环拒绝、并发解锁一次、队满退避、重复派发只起一棵进程树、失联不双写、第 3 次熔断。注入断网、重启、ACK 丢失、序号缺口与终态竞态，断言忙时不插队、空闲 5–8s 合并一次、Hold 零唤醒、休眠零推理。 |
| 3B | `cargo check -p hitchd-workspace -p hitchd-storage -p hitchd-orchestrator -p hitchd-bin && cargo test -p hitchd-workspace -p hitchd-storage -p hitchd-orchestrator -p hitchd-bin`、`pnpm verify:web` | 跨机问答与拒绝后继续，旧卡、错 Run、撤权和重复批准被拦。三种交付逐一验收，脏树、未跟踪文件、取消、进程异常与摘要不符均不丢数据。面板重连后与宿主一致。 |

### 统一版本发布计划

1. 阶段 1、2、3（含 3A / 3B）各自交异构独立 Worker，在干净上下文仅凭目标、基线、候选提交与验收条件按 [REVIEW.md](../../REVIEW.md) 盲审 P0/P1 和 AI Slop。修复后按新 SHA 复审，零 P0/P1 方可进入发布候选。
2. 在 Grok Build `niancapy/Hitch` 的 macOS 环境对完整候选执行 `pnpm install --frozen-lockfile`、`pnpm verify:web`、`pnpm verify`（含 Clippy），验证桌面启动、跨机链路和进程树回收。全部通过后仅由发布负责人统一升至 `2.0.0-alpha.2`。
3. `node scripts/package-release.mjs --check-version` 必须退出 0 且明确报告目标版本和 **9 份清单**一致。核对根 `Cargo.toml`、根 `package.json`、`packages/{desktop,protocol,ui-core,ui-terminal,web}/package.json` 和 `packages/desktop/src-tauri/{Cargo.toml,tauri.conf.json}`。升版提交复跑云端全量与版本检查，任何失败停止发布。
4. 负责人确认最终 SHA 和合入、推送授权后，合并并推送 `main`。从该提交在云端 macOS 执行 `pnpm package:desktop` 重建 DMG，核验产物后退出旧应用、保留可回退副本，从 DMG 替换 `/Applications/Hitch.app`。复核安装版本、启动、连接和交接，失败恢复旧应用并记录证据。本次不执行上述发布动作。

## 4. 收尾回执（主控与 Worker 通用）

各 Worker 在独立回执提交证据，由主控按阶段汇总，不并发修改本稿。

- **分支与提交**　设计分支 `docs/cross-device-orchestration-plan`，仅新增本稿，运行时行为与调用方不变。提交 SHA 和行数以提交后回执为准。
- **实跑结果**　基线 `node scripts/package-release.mjs --check-version` 退出 0，`2.0.0-alpha.1` 共 9 份清单一致。文档检查退出码随提交回传。实施回执逐项列命令、耗时、首败、复验和护栏对比。
- **范围与风险**　本次未编译、未执行实现矩阵、盲审或发布。多节点断网恢复、权限撤销、临时文件清理与脏工作树保护均待实现后实测。
- **候选错题**　无。
