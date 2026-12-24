# M4 Worker 编排、配额、Arena 与交接

## 执行边界

[网关后端](../../../crates/hitchd-bin/src/gateway/orchestration.rs) 把共享的 Storage、SecretRedactor、节点注册表和 MeshRouter 接到 [WorkerOrchestrator](../../../crates/hitchd-orchestrator/src/worker.rs)。目录按 visible_nodes 过滤本机和可路由的互信节点。槽位须启用，探针须发现二进制且鉴权就绪，配额健康时才可选。profile.list、profile.upsert、profile.delete 读写本机配置，按主选及 fallback_chain 决定节点、引擎、模型和推理强度。

`hitchd worker-mcp [--depth <u8>] [--parent-thread <id>] [--visible-nodes <id1,id2>]` 独占 HITCH_HOME 对应的 SQLite 实例锁，通过标准输入输出逐行处理 JSON-RPC。独立 CLI 使用本地目录，提供 worker_catalog、worker_spawn、worker_inspect、worker_wait、worker_reply、worker_release。调用者范围由进程参数确定，depth ≥ 1 时内核拒绝派生并返回 MaxDepthExceeded。

目标节点在拉起子进程前重新校验 ensure_enabled。子 Worker 的独立注册表剔除编排参数、槽位环境和父进程继承的编排变量。会话仅使用 AcpEndpoint，Pi 使用 RPC。普通子任务的权限问询通过 mailbox 传递，明确回复 allow_once 才可单次授权。本地 Arena 使用 Inbox。执行 future 持有 endpoint，取消会释放 ManagedChild 的作业或进程组。

## 配额与账单

quota.status_get 与 quota.cooldown_clear 省略 target_node_id 时查询本机，指定其他节点时由目标处理。每次探测和设置快照都重新计算冷却状态。普通轮次和 Worker 在实际执行节点检查冷却及 Pi 日预算，正数上限达到后返回 429。配置热更新作用于下次检查。

标准 ACP 的终态 usage 优先于同轮更新快照，Pi 按结束消息中的 assistant 用量计费。DailyBudgetGuard 按 UTC 日、槽位和 Provider 原子累计，目标节点独自入账。node.settings_get 从账本读取 today_api_spent_usd。限流终态写入冷却，缺失或已过期的重置时间使用内核的一分钟冷却。用量、冷却、上限变更与拦截通过 event.quota_updated 发送 NodeQuotaSummary。

## Arena 与跨节点执行

arena.create 固定 base_ref 对应的提交，ArenaManager 用 WorktreeManager 为每个候选准备独立目录。arena.list、arena.get 用于恢复快照，event.arena_updated 携带完整 ArenaSession。workspace.diff 以候选 thread_id 定位发起端的工作树，支持同值 turn_id、latest 或省略。即使前端传入远端候选的 target_node_id，仍在发起端校验工作树归属并对固定基线生成 DiffFile。arena.adopt 校验并应用选中差异，arena.discard 取消在跑任务，二者均清理候选工作树。

[远端执行](../../../crates/hitchd-bin/src/gateway/orchestration/remote.rs) 使用经过认证的 Mesh 事件、每次执行独立的传输 ID 和连接世代。对端在隔离的临时目录执行，远端权限请求默认拒绝。Arena 通过 M3 清单、分块和哈希校验往返同步工作树，跳过 .env 系列文件及受保护目录。发起端在回写前复查本地清单。远端候选结束后才能看到同步的改动。发起端释放任务时发送结束信号，断开连接也会终止远端执行。接收确认限时 30 秒，单次远端执行限时一小时。

## 交接与回放

thread.handoff 提取源工作区差异，HandoffEngine 校验目标与降级链、脱敏并写入继承工作区的新线程和首条 UserMessage。网关只取消交接开始时的源轮次，等待工作区释放后沿用预写的 turn_id 提交一次推理。远端接收脱敏的 handoff_context，在临时目录推理，原工作区仍归发起端。结果通过本地线程事件流回放，启动失败写入 TurnFailed。前端调用 thread.list 获取新线程，再从 after_seq = 0 订阅即可恢复已完成的轮次。

## 验证入口

[WS 集成测试](../../../crates/hitchd-bin/tests/gateway/m4.rs) 使用隔离的 Git 仓库、两个回环节点和本机 Node 引擎替身，验证重启、配额、计费、候选差异、进程回收和交接回放。[CLI 集成测试](../../../crates/hitchd-bin/tests/cli.rs) 通过受管进程读写真实 MCP stdio。
