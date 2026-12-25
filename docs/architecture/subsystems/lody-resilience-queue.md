# Hitch v2.2 Lody 韧性、队列与心智版本控制

本子系统将四项生产韧性与体验核心能力在协议、存储、ACP、编排器、网关与薄前端全链路收口，严格遵守双轨物理隔离（控制面零 PTY、`hitchd-acp` 与 `hitchd-orchestrator` 零 `hitchd-pty` 依赖）。

## 1. 冻结配置可原地编辑线程消息队列

[Lody 协议契约](../../../crates/hitchd-protocol/src/lody.rs) 定义 `QueuedMessage`、`QueuedMessageConfig`、`QueueUpdatedNotification` 与 4 个 RPC（`thread.queue_list`、`thread.queue_enqueue`、`thread.queue_edit`、`thread.queue_remove`）及实时广播 `event.queue_updated`。

- **SQLite 持久化与原子出队**：[SQLite 迁移 0006](../../../crates/hitchd-storage/src/lody.rs) 维护 `thread_message_queue` 表。入队时冻结当前发送配置（`profile_id`、`agent_slot`、`model`、`effort`、`permission_mode`）及附件路径；`thread.queue_edit` 原地更新文本、冻结配置与附件，严格保留 `queue_id` 与 `position`，不触发发送、插话或中断；内容未变化时返回 `changed: false` 且不广播事件。
- **自动派发与取消边界**：[网关运行时](../../../crates/hitchd-bin/src/gateway/runtime.rs) 在当前轮次 `ThreadStatus::Completed` 且释放 endpoint / 工作区锁后，经 [Lody 网关](../../../crates/hitchd-bin/src/gateway/lody.rs) `dispatch_next_queued_message` 原子弹出队首条目、广播 `reason: "dispatched"`，并按该条目的 `frozen_config` 启动下一轮（必要时切换模型或重建 ACP endpoint）。用户取消当前轮次（`ThreadStatus::Cancelled`）或失败时绝不自动消费后续队列条目，保持人工可控。

## 2. 断电 / 重启至多一次中断续跑引擎

[Lody 网关](../../../crates/hitchd-bin/src/gateway/lody.rs) 在守护进程启动并绑定回环服务后执行 `recover_interrupted_turns_on_startup`，配合 `turn_continuations` 表与 2 个 RPC（`turn.continuation_list`、`turn.continuation_cancel`）及实时事件 `event.turn_continuation_updated`：

- **永不重放旧轮次**：仅扫描 `CONTINUATION_RECOVERY_WINDOW_MS`（30 分钟）内处于 `Running` / `AwaitingPermission` 且最新 `TurnStarted` 缺少终态事件的本机线程；先向事件流写入带 `interrupted: true` 的 `TurnFailed` 退役旧轮次，再安排一条新的可见 `"continue"` 续跑轮次。超过 30 分钟的历史停滞绝不自动续跑。
- **至多一次防崩溃循环**：续跑记录按 `(thread_id, interrupted_turn_id)` 持久化状态机（`pending -> dispatched / cancelled / exhausted`）。若被中断的轮次本身就是前一次续跑（或已达到尝试上限），存储层直接标记 `exhausted`、广播 `reason: "exhausted"` 且永不再次派发。
- **人类优先（Human Wins）**：任何人工介入（`thread.prompt`、`thread.steer`、`thread.cancel`、`thread.rollback`、`thread.handoff`、`workspace.submit_review_batch`、`bot.delete` 或显式 `turn.continuation_cancel`）立即取消待决续跑并广播 `reason: "cancelled"`；延迟派发器执行前通过原子 `mark_continuation_dispatched` 二次核验状态，取消后绝不漏发。

## 3. ACP 能力缓存反降级与进程内启动环境归属

[能力缓存守卫](../../../crates/hitchd-acp/src/capability_cache.rs) 与 [Stdio ACP 适配器](../../../crates/hitchd-acp/src/stdio_acp.rs) 收口 `agent.capabilities_refresh`（含 `DEFAULT_CAPABILITY_TTL_MS = 30 min`）及 `stderr` 竞态修复：

- **反降级不变量**：`degraded_catalog_reason` 在 `has_model_select && models.is_empty()` 或 `models.is_empty() && modes.is_empty()` 时强制判定为 `CapabilityAuthority::Degraded`。`CapabilityCacheGuard::record_probe_result` 与 [SQLite 缓存层](../../../crates/hitchd-storage/src/lody.rs) 双重保证：`Degraded` 探针绝不覆写同一 `(adapter_slot, capability_source_version)` 的 `Authoritative` 缓存条目，并在结果 `degraded_slots` 中显式报告本次探测降级。
- **纯内存环境指纹隔离**：`LaunchProbeInput` 刻意不实现 `Serialize` / `Deserialize`，启动环境键值对经 `compute_env_fingerprint`（自包含 FIPS 180-4 SHA-256 + 排序与长度前缀）仅保存在守护进程内存 `RwLock` 中，绝不落盘 SQLite、绝不通过 RPC 返回或跨 Mesh 同步。进程重启后内存表为空（`process-restarted`），即使 `force: false` 也强制执行首次探测；本机 `node.settings_patch` 修改配置或 `extra_env` 时内存指纹即刻变化（`launch-env-changed`）触发重探。

## 4. 常驻 Bot 心智自动 Git 历史、会话冻结与只读隔离

[Bot 心智存储](../../../crates/hitchd-orchestrator/src/bot_mind.rs) 与 [Bot 宿主管理器](../../../crates/hitchd-orchestrator/src/bot_host.rs) 直接挂载至 [网关 M5/Lody 入口](../../../crates/hitchd-bin/src/gateway/m5.rs)（零临时适配器），服务 `bot.mind_put`、`bot.mind_history`、`bot.mind_rollback`：

- **受控路径自动 Git 提交与前进式回滚**：每个 Bot 的 `HITCH_HOME/mind/bots/<bot_id>/` 在写入 `SOUL.md`、`MEMORY.md` 或 `memory/<topic>.md` 时自动初始化局部 `.git` 并按受控路径范围提交，绝不卷入无关文件或符号链接。`rollback_mind` 通过 7-40 位十六进制 OID 校验并恢复受控文件后生成新的前进提交（`mind: rollback to <short_oid>`），绝不破坏 append-only 历史。
- **会话期 Prompt 缓存冻结**：常驻 Bot 线程在 [网关运行时](../../../crates/hitchd-bin/src/gateway/runtime.rs) 启动轮次时调用 `get_or_freeze_mind_session` 冻结当前快照；会话存续期间磁盘编辑或回滚不会破坏进行中的 LLM Prompt Cache，且 `bot.mind_history` / `bot.mind_rollback` 如实返回 `session_frozen: true`。Bot 休眠（`on_sleep`）、空闲释放、出错退出或交接时调用 `release_mind_session` / `invalidate_mind_sessions`；改配（`bot.upsert` 关键字段变更、`thread.set_model`）或工程接管换绑/解绑时自动使冻结快照失效。
- **只读物理隔离**：外部 / 跨主体入站 Mesh 请求（[Mesh 网关](../../../crates/hitchd-bin/src/gateway/mesh.rs) `incoming` 与 `receive_bot_dispatch`）以及非宿主节点的本地控制面对 `bot.mind_put` 与 `bot.mind_rollback` 强制传入 `BotMindAccessMode::ReadOnly`，由 `BotHostManager::put_mind_checked` / `rollback_mind` 与 `BotMindStore` 在触碰磁盘前物理拒绝（返回 `403`），仅放行只读 `bot.mind_get` / `bot.mind_history`。

## 前端薄投影与验证入口

- 前端投影：[队列托盘](../../../packages/ui-core/src/components/MessageQueueTray.tsx)、[输入器冻结配置与原地编辑](../../../packages/ui-core/src/Composer.tsx)、[续跑横幅](../../../packages/ui-core/src/Timeline.tsx)、[Bot 心智 Git 历史与回滚](../../../packages/ui-core/src/components/BotStudioPanel.tsx)、[网关订阅与状态合并](../../../packages/web/src/useGateway.ts)。
- 回归测试：[Lody 协议测试](../../../crates/hitchd-protocol/tests/lody.rs)、[ACP 能力缓存测试](../../../crates/hitchd-acp/tests/capability_cache.rs)、[Bot 心智与接管测试](../../../crates/hitchd-orchestrator/tests/bot_mind.rs)、[Lody 网关端到端测试](../../../crates/hitchd-bin/tests/gateway/lody.rs)、[前端队列与心智测试](../../../packages/ui-core/tests/lody-queue-mind.test.tsx)。
