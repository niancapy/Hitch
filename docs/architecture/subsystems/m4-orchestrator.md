---
title: M4 Worker 编排、配额与交接
summary: 设备目录、用量结算、跨节点执行与续推。
applies_to:
  - "crates/hitchd-bin/src/gateway/orchestration.rs"
  - "crates/hitchd-bin/src/gateway/orchestration/**"
  - "crates/hitchd-bin/tests/cli.rs"
  - "crates/hitchd-bin/tests/gateway/m4.rs"
  - "crates/hitchd-orchestrator/**"
  - "crates/hitchd-protocol/src/orchestration.rs"
---

# M4 Worker 编排、配额与交接

## 执行边界

[网关后端](../../../crates/hitchd-bin/src/gateway/orchestration.rs) 把共享的 Storage、SecretRedactor、节点注册表和 MeshRouter 接到 [WorkerOrchestrator](../../../crates/hitchd-orchestrator/src/worker.rs)。目录按 visible_nodes 过滤本机和可路由的互信节点。槽位须启用，探针须发现二进制且鉴权就绪，配额健康时才可选。profile.list、profile.upsert、profile.delete 读写本机配置，按主选及 fallback_chain 决定节点、引擎、模型和推理强度。

`hitchd worker-mcp [--depth 1] [--parent-thread <id>] [--visible-nodes <id1,id2>]` 独占 HITCH_HOME 对应的 SQLite 实例锁，通过标准输入输出逐行处理 JSON-RPC。worker_wait 独立并发等待，控制请求按输入顺序执行，worker_reply、worker_inspect 和 worker_release 可立即处理。有界队列交给单一写端逐帧输出，以请求 ID 关联响应。EOF 后排空已派发请求。独立 CLI 使用本地目录，提供 worker_catalog、worker_spawn、worker_inspect、worker_wait、worker_reply、worker_release。无参数的独立主人进程须提供 `HITCH_WORKER_MCP_TICKET` 并原子消费本机主人预置的 `HITCH_HOME/worker-mcp-<uuid>` 一次性文件。旧版 `--depth 1` 须通过相同环境变量提供独立的 `HITCH_HOME/worker-mcp-catalog-<uuid>` 一次性票据，仅可查询本机受限目录，忽略自报父线程，派生返回 MaxDepthExceeded。拒绝自报 Bot、项目和深度 0。

目标节点在拉起子进程前重新校验 ensure_enabled。子 Worker 的独立注册表剔除编排参数、槽位环境和父进程继承的编排变量。会话仅使用 AcpEndpoint，Pi 使用 RPC。未绑定 Direct 派发的旧版 mailbox 文本只可结束等待，不能授予工具权限。执行节点在根锁内对比 Worker 运行前后的工作区。Git 目录比较两棵临时树，报告相对路径、增删行数。普通目录复用文件清单，报告写入和删除数量。报告经 sanitize_task_report 脱敏和截断。执行 future 持有 endpoint，取消会释放 ManagedChild 的作业或进程组。

一个 run_id 对应一个执行器。首次本地执行在根锁内捕获 Git 树或普通目录清单，429 降级期间保留根锁、初始路径和快照。成功时仅比较初始与最终状态，计入主选遗留的改动，剔除后续还原的文件。失败、取消、释放及降级链耗尽时随执行器销毁快照并释放根锁。

## 配额与账单

quota.status_get 与 quota.cooldown_clear 省略 target_node_id 时查询本机，指定其他节点时由目标处理。每次探测和设置快照都重新计算冷却状态。普通轮次和 Worker 在实际执行节点检查冷却及 Pi 日预算，正数上限达到后返回 429。配置热更新作用于下次检查。

`worker_spawn` 支持 `adapter: {"slot":"omp"}`，经目标节点的 Stdio ACP 会话执行。OMP 的用量与冷却按独立槽位 `omp` 记账，遵循标准 ACP 规则。Pi 专属的每日预算拦截仍只覆盖内置 Pi 与系统 Pi。

标准 ACP 的终态 usage 优先于同轮更新快照，Pi 按结束消息中的 assistant 用量计费。迁移 0004 将历史美元余额四舍五入为整数微美元。DailyBudgetGuard 校验金额有限且非负，按每笔 1 USD = 1,000,000 微美元取整，按 UTC 日、槽位和 Provider 原子累计，目标节点独自入账。日硬顶以 spent_micros >= cap_micros 判定，零表示未设置，对外仍返回美元。工种 max_turn_budget_usd 随本机与远端启动请求传递。累计快照只在触顶终止时提前入账，已结算用量按增量累计。达到单轮上限后返回 TurnBudgetReached，报告已用和上限微美元。node.settings_get 从账本读取 today_api_spent_usd。限流终态写入冷却，缺失或已过期的重置时间使用内核的一分钟冷却。用量、冷却、上限变更与拦截通过 event.quota_updated 发送 NodeQuotaSummary。

同一 Worker Run 的所有尝试共享单轮上限。执行节点在成功和配额耗尽时通过尝试报告的 spent_micros 返回本次已结算费用，编排层只累计预算，待结算用量才写入账本。每次 429 后先按微美元扣减本次费用，达到或超出上限即以 TurnBudgetReached 终止。下一候选的 max_turn_budget_usd 仅包含剩余额度。

零费用时执行节点显式发送 spent_micros = 0，备选沿用本次尝试前的剩余额度。旧版远端 429 回执缺少该字段时，主控先记录节点冷却。已设置 max_turn_budget_usd 时，主控因无法核验剩余额度而报错并终止降级。未设置单轮上限时仍可降级。

## 跨节点执行

[远端执行](../../../crates/hitchd-bin/src/gateway/orchestration/remote.rs) 使用经过认证的 Mesh 事件、旧版交接或 Bot 每次执行独立的传输 ID 和连接世代。无挂载时对端在临时目录执行。旧版交接和 Bot 缺少 Direct 父线程与派发授权，工具权限请求按 reject_once 拒绝。发起端释放任务时发送结束信号，旧流式交接断开连接也会终止远端执行。阶段 3A 的 Direct 子任务改用下述持久派发通道。接收确认限时 30 秒，单次远端执行限时一小时。

[Bot 派发](../../../crates/hitchd-orchestrator/src/worker.rs) 在当前绑定的 BotHome 宿主保存 WorkerRun 子线程和脱敏的首条任务指令。子线程不继承 `bot_id`，通过运行的父线程关联 BotHome。即使执行节点不同，回放仍由 Bot 宿主提供。运行结束写入成功、失败或取消事件，正文取自报告。成功和错误摘要在限长与持久化前先脱敏，包括行内凭据。旧运行没有子线程时仍可列出，标题为空，不补造历史。控制端的只读订阅与 Worker 邮箱、权限处理和编排工具相互独立。

## 3A · Direct 父线程调度与反馈

[网关](../../../crates/hitchd-bin/src/gateway/orchestration.rs) 通过 OnceLock 惰性创建每个网关唯一的 `Arc<WorkerOrchestrator>`。后端弱引用网关。交接、Bot、Direct 工具、取消、在途任务和等待者共享实例。Direct 和 BotHome 的会话代理只转发请求，不打开数据库。Direct 预热进程在 initialize 阶段不接收代理凭据，领用时才将当次代理绑定到 session/new。Bot 默认开启，原有可见范围、宿主与能力令牌门禁保持生效。

[Direct 工具](../../../crates/hitchd-bin/src/gateway/orchestration/direct/tools.rs) 仅绑定本机持有的无 Bot 的 Direct 根线程。每次调用重新校验父线程、远端控制者的配对、父挂载和同工程目标挂载。worker_spawn 接受 prompt、可选 task_id 和 deps、node_id、target_mount_id、workspace_strategy 及 profile_id 或 adapter。工种冻结主引擎和预算，派单固定在一个执行节点，不自动跨机降级。本机未选挂载时使用独立目录。本机 Direct 临时 Git 工作树按 `worker-<run_id>` 保留，续答复核源目录、工作树和 Git 指针，交付前不自动删除。远端要求同工程挂载。ReadOnly 禁止提权，InPlaceExclusive 在目标端检查租约。Bot 有挂载且省略策略或指定 GitWorktree 时走 GuardedMountWorker，目标按本机挂载和原能力令牌复核，旧端无法识别步骤时拒绝。worker_list、worker_inspect、worker_reply、worker_cancel 和兼容的 worker_wait、worker_release 受父线程限制。

- 主人 RPC `orchestrator.tasks_list` 与 `orchestrator.hold_set` 接受 parent_thread_id 和可选 target_node_id，后者另传 hold。返回父线程、Hold、任务与 Run。跨机走原 Direct 控制者授权，Bot 无权代调。Hold 持久化，停止新派发和父反馈 Turn，保留执行、收件和取消。解除时立即重扫。撤销子挂载后仍可按持久化父线程、Run 和派发 ID 向原执行节点请求取消，其他操作仍按当前权限校验。并发取消共享一次停止信号，所有调用等待托管任务退出。
- Storage::open 按[迁移清单](../../../crates/hitchd-storage/migrations/mod.rs)执行[迁移 0014](../../../crates/hitchd-storage/migrations/0014_orchestration.sql)，编排表、视图、触发器与 user_version 14 在同一事务提交。网关启动只对账未结派发。父线程的空 batch_id 行保存 Hold。任务和依赖由一次写事务保存，递归检查本父图，全成功才变为 ready。失败、取消和熔断阻塞下游。每次 attempt 对父宿主、父线程、任务 ID、次数的 JSON 数组取 SHA-256 作为 dispatch_id，发送前存盘。
- [调度器](../../../crates/hitchd-bin/src/gateway/orchestration/direct/scheduler.rs) 通过已认证的 Mesh 内部 `mesh.handoff` 信封传输 WorkerV1 派发、回执和 ParentV1 控制。阶段 2 节点能解析外层方法，遇到未知步骤会拒绝该请求并保留链路。每次传输使用独立请求 ID。执行端核对来源、目标、有效期和摘要，向父宿主反查派发授权，按来源与 dispatch_id 登记。重放返回原 Run，载荷冲突 409。最多 32 项等待，满时 429 返回 accepted=false 与 retry_after_ms。执行节点共享 4 个许可，取得许可后复查授权，再建工作区和启动 ACP。断线不释放进程和写权。失联先记 unreachable，再记 unverifiable，只向原节点对账。重启对缺失进程句柄的在跑派发冻结处理，禁止未核实重启或移交写权。确认启动失败的链重试至第 3 次熔断，业务失败和配额不计数。
- [子任务](../../../crates/hitchd-bin/src/gateway/orchestration/direct/execution.rs) 固定 depth 1。child_registry 剥离编排参数和凭据。独立的短期代理绑定 Run、派发和轮次，仅接收 worker_ask 和 worker_done。提问与 Run 的 waiting_reply 同事务提交，派发保持 suspending，直至进程回收且旧写权失效才可续答。此时交还推理许可，重启时未能证明退出的派发冻结。队满退避保留待答问题，精确答复后同一 Run 重新排队，带着已回答的问题继续。专用工具不可用时（如 SystemPi），网关按 ACP 终态生成报告。worker_done 后最多等待 60 秒接收真实 Turn 终态，取消始终可打断等待。仅已完成的 Turn 可采纳显式成功报告。显式与兜底结果互斥，轮末不覆盖挂起问题。
- [回执](../../../crates/hitchd-bin/src/gateway/orchestration/direct/feedback.rs) 与执行 Run、邮箱同事务写入发件箱，按执行节点和派发 ID 递增 seq。父端去重缓存乱序项，仅对已连续投影的前缀 ACK。执行端按 ACK 清 owed，链路变化补发。退出超时、写租约未释放或重启丢失进程句柄时，同事务登记不可核实回执。父端按来源、派发和 Run 核实，连续接收后冻结在 dispatched 与 unverifiable，保留原 Run 和问题，迟到报告、链路变化和父宿主重启均不得解除已确认的冻结。问题与终态在父端单独保留 owed。忙碌和待审批父线程不设置反馈定时器，父轮终态落库后通知调度器。调度器从每个父线程的首条待办起等 5 秒，独立认领，慢握手不阻塞其他父线程，在 Lody 锁内复查用户队列、权限、预算和 Hold。合并正文限 8192 UTF-8 字节，超限提供 truncated 与 run_id。系统来源 worker_feedback 随 TurnStarted 保存，正文按不可信数据传入，不写 UserMessage 或解析提及。事件插入触发器在同一事务检查队列和 Hold，唯一登记父线程与水位摘要的批次，按纳入水位逐流清 owed。提交失败和随后到达的回执保留待办。

[网关回归](../../../crates/hitchd-bin/tests/gateway/orchestration.rs) 通过真实 tool-proxy 和回环节点检查隔离、问答、取消、熔断与断网恢复。[事务测试](../../../crates/hitchd-bin/src/gateway/orchestration/direct/tests.rs) 覆盖乱序高水位、并发解锁、限流和崩溃时的写权冻结。

## 3B · 跨机问答与交付

[迁移 0015](../../../crates/hitchd-storage/migrations/0015_worker_gates_delivery.sql) 在原迁移事务内建立 worker_scopes、worker_gates、worker_deliveries 和索引，推进 user_version 到 15。升级时从父任务或执行端原始派发的线程 ID 还原控制者，兼容十六进制编码的节点 ID，使解除配对同样撤销存量授权。执行端在写卡片、答复或工作树引用的同一事务追加有序回执。父宿主按原有连续水位投影与去重，历史尝试的树仍以 Run 为键保留。

派单和反查分别使用 submit_v2 与 verify_v2，旧端在接单前拒绝不兼容的命令。父端提交、执行端接单时各自绑定 Run 授权，执行端在准备工作区前固定挂载规范路径摘要。挂载换址、配置换版、撤销挂载或解除配对会删除授权，重建同名挂载不会恢复。取消仍按原派发身份处理。

### 人工门禁

- [请求处理](../../../crates/hitchd-bin/src/gateway/orchestration/direct/gates.rs) 将请求类型、版本、派发、Run、请求 ID、设备、引擎、动作、影响范围、选项和有效期纳入 content_id。权限还绑定原始工具输入和 ACP 选项 ID，卡片仅展示脱敏值。权限动作和影响范围分别限制为 512 和 8192 个 UTF-8 字节，超限时仅截断脱敏预览并以省略号结尾。摘要仍绑定完整的原始工具名、输入和选项。业务提问在脱敏后复核长度，超限返回 invalid_request，当前轮次可重新提问。路径兼容工作区根目录的规范路径和原始拼写，按目录组件校验，工作区外部或无法确认的路径显示隐去标记。同一 Run 同时最多一张待答卡。普通问题到期后由执行端换版，旧版存量问题转人工。权限只有原 ACP 请求仍在等待才可重新提请，执行宿主重启时作废并保留退出围栏。
- worker_ask 接收 prompt 和可选 options。escalate、irreversible、requires_permission、out_of_scope 任一为真，或给出 action、impact 时必须人工答复。父协调者通过 worker_list 获取当前版本，使用 worker_reply 传 run_id、question_id、content_id 和 reply，或传 escalate=true 交给人工。缺少 content_id 的调用一律拒绝。工具权限从不写进普通问答邮箱。
- 人工通过 orchestrator.gate_resolve 传 parent_thread_id、dispatch_id、run_id、request_id、content_id、decision 和可选 target_node_id。业务卡使用 reply 决策和 reply 字段，选项非空时必须精确命中。权限卡仅接受原请求提供的 allow_once 或 reject_once。父宿主逐次验证控制者、配对、父线程和挂载，执行端校验原派发来源、租约、挂载和版本。写事务只消费仍然待答的卡片，提交后向内存中匹配的 oneshot 交付一次。过期、错答和重复决策返回 409，越权返回 403。断线时只保留请求，禁止自动批准。权限卡五分钟换版，业务卡一天换版。

### 工作树与产物

[交付流程](../../../crates/hitchd-bin/src/gateway/orchestration/direct/delivery.rs) 在准备工作树前登记执行节点、挂载、Run 和受管相对名 worker-<run_id>，分支为 hitch-worker-<run_id>。准备后读取创建时保存的基线。Git 操作使用 [WorktreeManager](../../../crates/hitchd-workspace/src/worktree.rs) 和 libgit2 核对注册目录、Git 元数据和隔离分支。Drop、取消、失败、异常重启和旧版 Bot 执行均不回收工作树。独占租约沿用原回收逻辑。

| worker_spawn 的 delivery_mode | 结果与保留条件 |
| --- | --- |
| keep_worktree（Git 默认） | 原地保留，凭 exec_node_id、mount_id、worktree_path_ref 和 branch 接手。 |
| patch | 比较基线与索引和工作区，生成 unified diff。二进制、未跟踪、敏感、超过 1 MiB 的文件以及超出 8 MiB 总额度的部分写入 omitted。敏感名称隐藏。遗漏超过 128 项时交付失败并保留工作树。 |
| commit | 在已授权的隔离分支提交已跟踪改动。对比基线树与目标树，检查所有新增或修改的文件名和内容，包括 Worker 已自行提交的文件。命中敏感文件名或凭证过滤，或存在部分暂存冲突（含索引删除、工作区保留）时保留现场并失败。按原分支尖端条件更新具名引用，记录 baseline_sha 和 commit_sha，保留本地分支与工作树。 |

补丁按 parent_thread_id 存入 run_artifacts，worker_deliveries 将其关联到 task_id 和 run_id。独立的 mesh.push_artifact 在源端读取、目标端写入及回读时按 byte_size 和 sha256_hex 校验，mesh.list_artifacts 只返回元数据。仅当接收端确认成功终态及同一完整产物，且执行端复验无遗漏、无本地新提交、无脏文件、忽略文件或未跟踪文件时，才可安全移除临时树。产物生成沿用执行时的工作区锁，清理前重新独占，抢锁失败保持 retained。产物回执按顺序入库，即使缓存缺失或校验不符也要推进回执序号，任务按交付失败结算，禁止解锁依赖或清理。

### 父线程面板

[协议](../../../crates/hitchd-protocol/src/orchestration.rs) 的 orchestrator.tasks_list 和 orchestrator.hold_set 返回同一快照。任务行含父线程、依赖、派发、Run、设备、引擎、业务状态、存活证据、摘要、pending_gate、last_answer、delivery_mode、delivery 与 previous_deliveries。人工取消调用 orchestrator.task_cancel，提交 parent_thread_id、dispatch_id、run_id 和可选 target_node_id，等待原执行节点确认。Hold 期间仍可收件和取消。

[客户端](../../../packages/protocol/src/client.ts) 通过 onOrchestratorUpdated 监听 event.orchestrator_updated，按 origin_node_id 和 parent_thread_id 使当前面板失效，重新调用 orchestratorTasksList。通知不带审批正文。Mesh 链路换代或 chat_resync 时，宿主只向对应控制者补发其父线程的失效通知。控制端共享帧通道溢出时，网关按已配对节点广播失效，每条客户端 WebSocket 只为自己成功查询过的对应面板补发通知。单条连接的面板通知积压溢出时，按该连接的快照范围重新通知，保留连接和其他订阅。客户端 WebSocket 重连后即使没收到事件也应补拉。远端控制沿用 ParentV1 和 Direct 控制者绑定。TurnStartedPayload 的 source=worker_feedback、batch_id、watermarks 和 text 与普通用户消息分开。

## 交接与回放

thread.handoff 提取源工作区差异，HandoffEngine 校验目标与降级链、脱敏并写入继承工作区的新线程和首条 UserMessage。网关只取消交接开始时的源轮次，等待工作区释放后沿用预写的 turn_id 续推。工种首轮遇 429 或 QuotaExhausted 时，执行节点写入冷却并广播 event.quota_updated，网关按原解析顺序复查剩余候选，更新线程节点和引擎并以 ModelChanged 记录实际模型和推理强度。整个降级过程共用一次检查点和一条用户消息，链耗尽才因配额失败。远端接收脱敏的 handoff_context，在临时目录推理，原工作区仍归发起端。结果通过本地线程事件流回放，启动失败写入 TurnFailed。前端调用 thread.list 获取新线程，再从 after_seq = 0 订阅即可恢复已完成的轮次。

## 验证入口

[WS 集成测试](../../../crates/hitchd-bin/tests/gateway/m4.rs) 使用隔离的 Git 仓库、两个回环节点和本机 Node 引擎替身，验证重启、配额、计费、工作区差异和交接回放。[CLI 集成测试](../../../crates/hitchd-bin/tests/cli.rs) 通过受管进程读写真实 MCP stdio。

## 人工跨设备交接

[网关](../../../crates/hitchd-bin/src/gateway/handoff.rs) 组合 Direct 与人工终端。控制端通过 `workspace.handoff` 选择来源和目标。源和目标可以分别是不同的配对节点。两端只接受经验证且仍受信的控制端，内部 Mesh 步骤不对 WebSocket 或 Bot 开放。旧 `thread.handoff` 仍使用原有建聊位置及工种降级链。

- Chat 来源从受权的 Direct 生成结构化摘要，合并确认稿和下一步。转 Chat 前先检查目标引擎、配额、挂载租约与工作区写锁。目标目录、父目录或子目录被其他线程占用时返回 409，保留源轮次。仅同节点交接可忽略源线程自己的锁。预检通过才释放起始时观测到的源轮次，启动时仍须取得目标写锁。转 TUI 时源轮次忙则报 409。Terminal 来源只核对 PTY 生命周期、所属节点及工作区，必须提交非空 `confirmed_brief`。来源终端保持运行，交接不会调用[摘录接口](ext01-terminal-and-dual-mode.md#手动交接预览)。
- 手选须给节点和引擎。工种按指定节点或默认节点选择主引擎，未配置节点时使用控制端。Chat 的配额降级仅在选定节点内进行。目标重新核对本地挂载、项目、读写策略、真实路径和有效独占租约。省略挂载时同机沿用源挂载或本地工作目录，跨机要求同工程有唯一匹配的目标挂载。离线、撤销、歧义和冲突均报错。
- 源端和目标端分别加载工作区密钥并过滤简报。跨节点不传工作目录。目标 Chat 以 Ask 权限取得工作区锁，在同一事务内创建 Direct 和首条用户消息，复用预写轮次启动 ACP。失败事件留在目标线程。目标 TUI 使用受管简报文件，按目标端配置创建人工终端。
- 客户端应在首次发送前生成 `handoff_id`，不传时由网关生成并返回。请求超时或关联写入未确认时，向原控制端用相同 ID 和原参数重试。目标以控制端和 ID 独占登记，重复请求核对摘要并返回原对象键，参数冲突或崩溃后启动结果未明时返回 409。源、目标和控制端在各自 `HITCH_HOME/handoff-links/` 保存关联键、请求摘要和必要的展示元数据。重试补记缺失的关联，不保存预览和简报正文。对象已删除时不重建。

[网关回归](../../../crates/hitchd-bin/tests/gateway/handoff.rs) 在同机、控制端到对端、对端到控制端和两台远端之间分别执行四条路径。

## Direct 根线程的协作工具

[同一会话 Broker](../../../crates/hitchd-bin/src/gateway/collaboration.rs) 为 depth 0 提供 `skill_read` 和 `hosts_list`。设备摘要只投影节点、别名、在线状态、启用的引擎及挂载摘要，排除 SSH 与 Relay 连接参数。关闭 `bots_enabled` 保留这两个工具、工单工具和原有 Worker 工具，拒绝 Bot、群聊和目标操作。depth 1 仍只可调用 `worker_ask` 与 `worker_done`。

[Direct 工单工具](../../../crates/hitchd-bin/src/gateway/tickets/agents.rs)包括 `ticket_list/get/create/update/submit_review/review/link_run`。当前根线程和本机节点共同标识 Direct，所有者权限、预算、验证命令和异构豁免均不可通过工具指定。Direct 可以编辑本线程在本机创建的单，提交未指派的 open 工单时在同一事务认领。用 `ticket_link_run` 传 `linked_orch_task_id` 或 `linked_run_id`，宿主仅关联当前根线程已派发且未被占用的任务。无单独 Direct 责任人枚举，执行或审阅身份沿用 human 槽位，以线程 ID 和节点 ID 区分。提审给本机另一 Direct 时传 `reviewer_kind=human` 与目标根线程 ID，宿主先校验线程归属，原执行者不能代审。主人 RPC 的 Human ID 仍等于节点 ID。

BuiltinPi 从会话 Broker 获取同一目录。子 Worker 的注册表剥离编排参数和凭据，报告工具拒绝未授权动作并返回 403。

开启 Bot 后可用 `bot_list` 查找对象、`bot_consult` 等待隔离只读答复、`bot_ask` 获取异步回执。`bot_offer` 强制进入主人 Inbox 审批。`room_list` 与 `room_messages` 用于查群和分页读取消息，每页最多 50 条。`room_post` 以主人身份写入，正文标注 Direct 线程，重试须复用请求 UUID。`room_goal_get/set/clear` 沿用共享目标的版本及请求 ID 检查。响应脱敏后按 JSON 编码限制为 128 KiB，截断时返回 `truncated`。

## 工单内核与宿主门禁

[工单协议](../../../crates/hitchd-protocol/src/tickets.rs) 和 [Rust 方法表](../../../crates/hitchd-protocol/src/rpc.rs) 按[方案](../../plans/2027-01-02-ticket-system.md)逐项注册 4 个查询、14 个写方法和两个通知。[网关](../../../crates/hitchd-bin/src/gateway/tickets.rs)和[认证 Mesh](m3-mesh-ssh-remote.md#工单宿主与只读镜像)共用同一个宿主入口。内核本身不要求启用 Bot，关停 Bot 时拒绝 Bot 身份写入、指派和 Bot 审阅。Human、Direct 与 WorkerRun 关联仍可使用。Direct 仅可编辑本节点该根线程创建的工单。创建子单时，Direct 必须是父单执行者，或与父单的 Direct 创建者同时匹配线程和来源节点。审阅豁免和配额变更仅限主人。

[状态机](../../../crates/hitchd-orchestrator/src/tickets.rs) 接受宿主提供的身份，在 [SQLite 写事务](../../../crates/hitchd-storage/src/tickets.rs)内先核对来源节点、请求 UUID 和摘要。同参重试返回首次脱敏回执，同键异参、版本落后或抢单失败返回冲突（409）。事件流按单内 `seq` 和宿主内 `host_seq` 排序。迁入旧任务的首次事件序号为 1，沿用原任务版本。

- 新建时检查同宿主依赖 DAG，群内依赖还须同群。未完成的依赖令工单进入 `blocked(deps)`，全部完成后，未绑定 Run 的工单转 `open`，已绑定的工单等待编排任务反馈。认领后按 `claimed → in_progress → in_review` 流转。主人可直接验收他人执行的工单。手动阻塞可由原执行人恢复，主人也可重开。取消已关联的 Run 由原执行端确认并反馈。
- 同时指定挂载和验证命令时，提审须有退出码为 0、挂载与命令序列一致且 Git 树标识非空白的回执。`ticket.update` 仅在 `mount_id` 或 `verify_commands` 实际改变时清除旧回执。取消待审工单时，同事务删除未决审阅，保留已决轮次和审计事件。
- 审阅者和执行者 ID 必须不同。Bot 互审时，task、bug 默认要求宿主登记的引擎槽位或模型至少一项可证实不同，research、ops、review 默认关闭。主人可以显式调整，或指定人工验收。通过转 `done`，打回转 `rework`，第 3 次转 `blocked(rework_exhausted)`。重开保留返工和跳数，审阅轮次独立递增。
- 根单深度 0，最多两层子单。全树默认累计允许 12 张子单，主人最多调整到 64。指派、转单、退回和重开共享 24 跳。子单继承宿主记录的节点与 Bot 流转链，禁止重入。根 Hold、群暂停或过期的群 Hold 标识拦截新工作，保留查询、人工取消和主人解除根 Hold。
- [工单席位](m5-board-bots-takeover.md#工单席位与盲审)按宿主、工单、Bot 和执行或盲审角色隔离。提交与处理审阅均重新检查执行者与审阅者身份。启用异构检查时，执行者与审阅者均为 Agent 时，双方必须具有已知且不同的引擎槽位或模型族，包括以 human 槽位登记的 Direct。Direct 使用本机线程的引擎和已固定的模型，同引擎且缺少模型证据时拒绝。模型族取去掉供应商前缀后、首个连字符、冒号或点号之前的小写名称。远端默认值来自配对宿主的 `bot.get`，只用于本次检查。

### 提审、取消与主人 CLI

[提审门禁](../../../crates/hitchd-bin/src/gateway/tickets/gates.rs)在执行外部动作前检查重试回执和版本。挂载节点只接收内部工单 ID 和版本，回查已配对宿主的工单。它检查工程和可写策略，持有根目录锁和独占挂载租约，通过 `run_verify_commands` 运行命令。租约时长为命令数乘以单条命令超时，另留 60 秒做 Git 快照。挂载节点与宿主之间的请求在此基础上多留 30 秒，提交端到宿主再加 30 秒。回传前复核租约 epoch，退出时按相同 epoch 释放。命令失败、执行前后 Git 树变化、挂载换版或回执与节点、挂载、命令序列不符均阻止提审。失败返回脱敏摘要。宿主在最终事务再次检查版本，并将回执写入工单与本轮审阅。

`ticket.start` 关联本机 Direct 时复核父线程控制权。取消按原父线程、任务、派发和 Run 请求执行端停止，收到明确退出确认才提交。若 Worker 反馈已在同一版本上先落下取消，只补原请求回执。已失败的 Run 须核对任务、节点和有结束时间的失败报告。断连、超时或退出未能核实不视为成功。

[CLI](../../../crates/hitchd-bin/src/cli/tickets.rs)用 `hitch skills get tickets` 查看各命令。用 `hitch ticket create --title Test --file - --json` 从标准输入创建，用 `hitch ticket show ID --full --json` 查看预算与审阅。修改命令传 `--expected-revision`，重试保留同一 `--request-id` 和参数。Human 的执行者和审阅者 ID 均须与其节点 ID 一致，`local` 指 CLI 所在节点。验证命令用 `--verify-commands '["cargo test"]'`。宿主不可达时，列表和详情在缓存记录中标出 `host_status=offline_cached` 和 `read_only=true`，数据可能过期。受限 Agent 只能读取指南。

`hitch ticket watch ID` 按工单事件序号接续，省略 ID 则按 `--host` 指定的宿主序号接续，默认本机。可用 `--after-host-seq` 排除已读事件。输出逐行 JSON，WS 只提示重新查询。断线后与 Room 订阅共用退避重连，保留已消费游标。重启时等待运行文件发布，核对节点、PID 和启动时间后才发送凭证。显式 `--listen` 遇到其他节点或不兼容服务时返回 `WRONG_SERVICE`。每 15 秒向 stderr 写入心跳，超时退出 124。
