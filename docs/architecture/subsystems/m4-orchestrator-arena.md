# M4 Worker 编排、配额、Arena 与交接

## 执行边界

[网关后端](../../../crates/hitchd-bin/src/gateway/orchestration.rs) 把共享的 Storage、SecretRedactor、节点注册表和 MeshRouter 接到 [WorkerOrchestrator](../../../crates/hitchd-orchestrator/src/worker.rs)。目录按 visible_nodes 过滤本机和可路由的互信节点。槽位须启用，探针须发现二进制且鉴权就绪，配额健康时才可选。profile.list、profile.upsert、profile.delete 读写本机配置，按主选及 fallback_chain 决定节点、引擎、模型和推理强度。

`hitchd worker-mcp [--depth <u8>] [--parent-thread <id>] [--visible-nodes <id1,id2>]` 独占 HITCH_HOME 对应的 SQLite 实例锁，通过标准输入输出逐行处理 JSON-RPC。worker_wait 独立并发等待，控制请求按输入顺序执行，worker_reply、worker_inspect 和 worker_release 可立即处理。有界队列交给单一写端逐帧输出，以请求 ID 关联响应。EOF 后排空已派发请求。独立 CLI 使用本地目录，提供 worker_catalog、worker_spawn、worker_inspect、worker_wait、worker_reply、worker_release。调用者范围由进程参数确定，depth ≥ 1 时内核拒绝派生并返回 MaxDepthExceeded。

目标节点在拉起子进程前重新校验 ensure_enabled。子 Worker 的独立注册表剔除编排参数、槽位环境和父进程继承的编排变量。会话仅使用 AcpEndpoint，Pi 使用 RPC。普通子任务的权限问询通过 mailbox 传递，明确回复 allow_once 才可单次授权。本地 Arena 使用 Inbox。执行节点在根锁内对比 Worker 运行前后的工作区。Git 目录比较两棵临时树，报告相对路径、增删行数。普通目录复用文件清单，报告写入和删除数量。报告经 sanitize_task_report 脱敏和截断。执行 future 持有 endpoint，取消会释放 ManagedChild 的作业或进程组。

一个 run_id 对应一个执行器。首次本地执行在根锁内捕获 Git 树或普通目录清单，429 降级期间保留根锁、初始路径和快照。成功时仅比较初始与最终状态，计入主选遗留的改动，剔除后续还原的文件。失败、取消、释放及降级链耗尽时随执行器销毁快照并释放根锁。

## 配额与账单

quota.status_get 与 quota.cooldown_clear 省略 target_node_id 时查询本机，指定其他节点时由目标处理。每次探测和设置快照都重新计算冷却状态。普通轮次和 Worker 在实际执行节点检查冷却及 Pi 日预算，正数上限达到后返回 429。配置热更新作用于下次检查。

标准 ACP 的终态 usage 优先于同轮更新快照，Pi 按结束消息中的 assistant 用量计费。迁移 0004 将历史美元余额四舍五入为整数微美元。DailyBudgetGuard 校验金额有限且非负，按每笔 1 USD = 1,000,000 微美元取整，按 UTC 日、槽位和 Provider 原子累计，目标节点独自入账。日硬顶以 spent_micros >= cap_micros 判定，零表示未设置，对外仍返回美元。工种 max_turn_budget_usd 随本机与远端启动请求传递。累计快照只在触顶终止时提前入账，已结算用量按增量累计。达到单轮上限后返回 TurnBudgetReached，报告已用和上限微美元。node.settings_get 从账本读取 today_api_spent_usd。限流终态写入冷却，缺失或已过期的重置时间使用内核的一分钟冷却。用量、冷却、上限变更与拦截通过 event.quota_updated 发送 NodeQuotaSummary。

同一 Worker Run 的所有尝试共享单轮上限。执行节点在成功和配额耗尽时通过尝试报告的 spent_micros 返回本次已结算费用，编排层只累计预算，待结算用量才写入账本。每次 429 后先按微美元扣减本次费用，达到或超出上限即以 TurnBudgetReached 终止。下一候选的 max_turn_budget_usd 仅包含剩余额度。

零费用时执行节点显式发送 spent_micros = 0，备选沿用本次尝试前的剩余额度。旧版远端 429 回执缺少该字段时，主控先记录节点冷却。已设置 max_turn_budget_usd 时，主控因无法核验剩余额度而报错并终止降级。未设置单轮上限时仍可降级。

## Arena 与跨节点执行

arena.create 固定 base_ref 对应的提交，ArenaManager 用 WorktreeManager 为每个候选准备独立目录。arena.list、arena.get 用于恢复快照，event.arena_updated 携带完整 ArenaSession。workspace.diff 以候选 thread_id 定位发起端的工作树，支持同值 turn_id、latest 或省略。即使前端传入远端候选的 target_node_id，仍在发起端校验工作树归属并对固定基线生成 DiffFile。候选按实际执行节点、引擎、模型和推理强度更新，失败即回收独立工作树。arena.adopt 与普通轮次、审批、回滚共用规范化源仓根锁，冲突返回 409，锁覆盖阻塞应用和落盘。arena.discard 取消在跑任务。两种操作均清理工作树。采纳落盘后若清理中断，已清理路径置空，仅同一胜者可重试剩余路径，applied_files 为空。

[远端执行](../../../crates/hitchd-bin/src/gateway/orchestration/remote.rs) 使用经过认证的 Mesh 事件、每次执行独立的传输 ID 和连接世代。对端在隔离的临时目录执行，远端权限请求默认拒绝。Arena 通过 M3 清单、分块和哈希校验往返同步工作树，跳过 .env 系列文件及受保护目录。发起端在回写前复查本地清单。远端候选结束后才能看到同步的改动。发起端释放任务时发送结束信号，断开连接也会终止远端执行。接收确认限时 30 秒，单次远端执行限时一小时。

## 交接与回放

thread.handoff 提取源工作区差异，HandoffEngine 校验目标与降级链、脱敏并写入继承工作区的新线程和首条 UserMessage。网关只取消交接开始时的源轮次，等待工作区释放后沿用预写的 turn_id 续推。工种首轮遇 429 或 QuotaExhausted 时，执行节点写入冷却并广播 event.quota_updated，网关按原解析顺序复查剩余候选，更新线程节点和引擎并以 ModelChanged 记录实际模型和推理强度。整个降级过程共用一次检查点和一条用户消息，链耗尽才因配额失败。远端接收脱敏的 handoff_context，在临时目录推理，原工作区仍归发起端。结果通过本地线程事件流回放，启动失败写入 TurnFailed。前端调用 thread.list 获取新线程，再从 after_seq = 0 订阅即可恢复已完成的轮次。

## 验证入口

[WS 集成测试](../../../crates/hitchd-bin/tests/gateway/m4.rs) 使用隔离的 Git 仓库、两个回环节点和本机 Node 引擎替身，验证重启、配额、计费、候选差异、进程回收和交接回放。[CLI 集成测试](../../../crates/hitchd-bin/tests/cli.rs) 通过受管进程读写真实 MCP stdio。
