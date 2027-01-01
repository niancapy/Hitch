---
title: Hitch v2.2 Lody 韧性、队列与心智版本控制
summary: 冻结配置可编辑线程队列、至多一次中断续跑、ACP 能力缓存反降级与内存环境指纹、Bot 心智自动 Git 历史、会话期冻结与只读隔离。
applies_to:
  - "crates/hitchd-acp/src/capability_cache.rs"
  - "crates/hitchd-acp/src/stdio_acp.rs"
  - "crates/hitchd-acp/tests/capability_cache.rs"
  - "crates/hitchd-acp/tests/stdio_acp.rs"
  - "crates/hitchd-bin/src/gateway/lody.rs"
  - "crates/hitchd-bin/src/gateway/m5.rs"
  - "crates/hitchd-bin/src/gateway/mesh.rs"
  - "crates/hitchd-bin/src/gateway/runtime.rs"
  - "crates/hitchd-bin/src/gateway/settings.rs"
  - "crates/hitchd-bin/tests/gateway/lody.rs"
  - "crates/hitchd-orchestrator/src/bot_host.rs"
  - "crates/hitchd-orchestrator/src/bot_mind.rs"
  - "crates/hitchd-orchestrator/tests/bot_mind.rs"
  - "crates/hitchd-protocol/src/lody.rs"
  - "crates/hitchd-protocol/tests/lody.rs"
  - "crates/hitchd-storage/src/lody.rs"
  - "packages/ui-core/src/Composer.tsx"
  - "packages/ui-core/src/Timeline.tsx"
  - "packages/ui-core/src/components/MessageQueueTray.tsx"
  - "packages/ui-core/tests/lody-queue-mind.test.tsx"
  - "packages/web/src/App.tsx"
  - "packages/web/src/useGateway.ts"
  - "packages/web/tests/app.test.tsx"
---

# Hitch v2.2 Lody 韧性、队列与心智版本控制

本子系统将四项生产韧性与体验核心能力在协议、存储、ACP、编排器、网关与薄前端全链路收口，严格遵守双轨物理隔离（控制面零 PTY、`hitchd-acp` 与 `hitchd-orchestrator` 零 `hitchd-pty` 依赖）。

## 1. 冻结配置可原地编辑线程消息队列

[Lody 协议契约](../../../crates/hitchd-protocol/src/lody.rs) 定义 `QueuedMessage`、`QueuedMessageConfig`、`QueueUpdatedNotification` 与 4 个 RPC（`thread.queue_list`、`thread.queue_enqueue`、`thread.queue_edit`、`thread.queue_remove`）及实时广播 `event.queue_updated`。

- **SQLite 持久化与原子出队**：[SQLite 迁移 0006](../../../crates/hitchd-storage/src/lody.rs) 维护 `thread_message_queue` 表。入队时冻结当前发送配置（`profile_id`、`agent_slot`、`model`、`effort`、`permission_mode`）及附件路径；`thread.queue_edit` 原地更新文本、冻结配置与附件，严格保留 `queue_id` 与 `position`，不触发发送、插话或中断；内容未变化时返回 `changed: false` 且不广播事件。
- **并发出队预加锁与取消边界**：[网关运行时](../../../crates/hitchd-bin/src/gateway/runtime.rs) 在当前轮次 `ThreadStatus::Completed` 且释放 endpoint / 工作区锁后，经 [Lody 网关](../../../crates/hitchd-bin/src/gateway/lody.rs) `dispatch_next_queued_message` 先调用 `peek_next_queued_message` 核查队首，再经 `try_lock_session_and_workspace` 原子预占会话与工作区锁（`LockedSession`），确认空闲后才执行 `pop_next_queued_message`、广播 `reason: "dispatched"` 并经 `prompt_with_locked_overrides` 按 `frozen_config` 启动下一轮（必要时切换模型或重建 ACP endpoint）。若线程或工作区并发繁忙（`409`），静默返回 `Ok(None)`，绝不提前弹出队首、不写伪 `TurnFailed`、不污染 `threads.status`。用户取消当前轮次（`ThreadStatus::Cancelled`）或失败时绝不自动消费后续队列条目，保持人工可控。

## 2. 断电 / 重启至多一次中断续跑引擎

[Lody 网关](../../../crates/hitchd-bin/src/gateway/lody.rs) 在守护进程启动并绑定回环服务后执行 `recover_interrupted_turns_on_startup`，配合 `turn_continuations` 表与 2 个 RPC（`turn.continuation_list`、`turn.continuation_cancel`）及实时事件 `event.turn_continuation_updated`：

- **永不重放旧轮次**：仅扫描 `CONTINUATION_RECOVERY_WINDOW_MS`（30 分钟）内处于 `Running` / `AwaitingPermission`、内存会话空闲（`is_session_busy == false`）且最新 `TurnStarted` 缺少终态事件的本机线程；先向事件流写入带 `interrupted: true` 的 `TurnFailed` 退役旧轮次，再安排一条新的可见 `"continue"` 续跑轮次。超过 30 分钟的历史停滞绝不自动续跑。
- **至多一次防崩溃循环**：续跑记录按 `(thread_id, interrupted_turn_id)` 持久化状态机（`pending -> dispatched / cancelled / exhausted`）。若被中断的轮次本身就是前一次续跑（或已达到尝试上限），存储层直接标记 `exhausted`、广播 `reason: "exhausted"` 且永不再次派发。
- **人类优先（Human Wins）**：任何人工介入（`thread.prompt`、`thread.steer`、`thread.cancel`、`thread.rollback`、`thread.handoff`、`workspace.submit_review_batch`、`bot.delete` 或显式 `turn.continuation_cancel`）立即取消待决续跑并广播 `reason: "cancelled"`；`execute_pending_continuation` 在调用原子 `mark_continuation_dispatched` 之前先经 `try_lock_session_and_workspace` 预占会话与工作区，遇并发占用（`409`）立即取消待决续跑（`thread_busy`）且不写入伪失败事件。

## 3. ACP 能力缓存反降级与进程内启动环境归属

守护进程在启动时通过 `warm_capabilities` 通知网关预热。探测与监听器同属 `GatewayServer::serve`，取消服务会一并丢弃在途探测，由 `ManagedChild` 回收进程树。原地重启时须等旧连接释放存储引用并完成 `Storage` 析构，强引用计数归零时 `state.sqlite.lock` 仍可能处于释放过程中。

[能力缓存守卫](../../../crates/hitchd-acp/src/capability_cache.rs) 与 [Stdio ACP 适配器](../../../crates/hitchd-acp/src/stdio_acp.rs) 收口 `agent.capabilities_refresh`（含 `DEFAULT_CAPABILITY_TTL_MS = 30 min`）及 `stderr` 竞态修复：

- **反降级不变量与单次批量探测**：`degraded_catalog_reason` 在 `has_model_select && models.is_empty()` 或 `models.is_empty() && modes.is_empty()` 时强制判定为 `CapabilityAuthority::Degraded`。`CapabilityCacheGuard::record_probe_result` 与 [SQLite 缓存层](../../../crates/hitchd-storage/src/lody.rs) 双重保证：`Degraded` 探针绝不覆写同一 `(adapter_slot, capability_source_version)` 的 `Authoritative` 缓存条目，并在结果 `degraded_slots` 中显式报告本次探测降级。`CapabilityProbeProvider::probe_slots` / `DefaultCapabilityProbeProvider` 将单次刷新中所有待重探槽位合并为一次 `probe_all_agents` 调用（$O(N)$ 替代 $O(N^2)$）。
- **纯内存环境指纹隔离与 Hitch Agent 缓存失效**：`LaunchProbeInput` 刻意不实现 `Serialize` / `Deserialize`，启动环境键值对经 `compute_env_fingerprint`（自包含 FIPS 180-4 SHA-256 + 排序与长度前缀）仅保存在守护进程内存 `RwLock` 中，绝不落盘 SQLite、绝不通过 RPC 返回或跨 Mesh 同步。进程重启后内存表为空（`process-restarted`），即使 `force: false` 也强制执行首次探测；本机 `node.settings_patch` 修改配置或 `extra_env` 时内存指纹即刻变化（`launch-env-changed`）触发重探。`Hitch Agent` 额外将 `models.json` 的 `config_revision`（`__hitch_builtin_pi_models_revision`）计入环境指纹，且 [网关设置](../../../crates/hitchd-bin/src/gateway/settings.rs) 持久化 `models.json` 后主动调用 `invalidate_capability_slot("builtin_pi")`，确保模型增删即时失效旧缓存。
- **Stdio ACP stderr 控制优先与单次在途排空**：`run_stderr_task` 的 `tokio::select! { biased; }` 将控制指令通道（`Attach` / `Flush`）置于 `stderr.read()` 之前，避免高频 stderr 洪泛饿死控制响应；`drain_available_stderr` 通过 `waited_in_flight` 保证每次同步排空至多等待一个短窗口，防止持续低速输出拖慢或阻塞 `Flush`。

[模型目录](../../../crates/hitchd-bin/src/gateway/capabilities.rs) 的 SQLite 行保留模型 ID，`model-catalog.json` 记录对应的富元数据。实时目录只有在两边的缓存行完全相同、逐模型信息完整且存在档位列表时才可复用 30 分钟 TTL。文件丢失、损坏或失配时重新探测，失败保留可验证的旧条目并标记降级。仅当缓存未因启动环境或来源版本变更失效、且本次探测版本与缓存一致时，才按模型 ID 补全旧元数据。只有 `acp` 来源可继承缺失的档位与默认值，Pi 和 Codex 等逐模型来源可以移除已失效的档位。

会话观测到的新档位经脱敏后在同一刷新锁内增量合并，不延长探测 TTL。已有 SQLite 行但侧车不完整时，跳过本次增量写入和广播，等待完整刷新。探测正在进行时延后合并，过期配置的会话不能更新新配置的目录。只有目录实际变化且落盘成功，才通过既有 `event.capabilities_updated` 推送该槽位。仅凭会话观测建立的条目仍需完整探测，推送的 `degraded_slots` 保留降级标记。

## 4. 常驻 Bot 心智自动 Git 历史、会话冻结与只读隔离

[Bot 心智存储](../../../crates/hitchd-orchestrator/src/bot_mind.rs) 与 [Bot 宿主管理器](../../../crates/hitchd-orchestrator/src/bot_host.rs) 直接挂载至 [网关 M5/Lody 入口](../../../crates/hitchd-bin/src/gateway/m5.rs)（零临时适配器），服务 `bot.mind_put`、`bot.mind_history`、`bot.mind_rollback`：

- **受控路径自动 Git 提交与前进式回滚**：每个 Bot 的 `HITCH_HOME/mind/bots/<bot_id>/` 在写入 `SOUL.md`、`MEMORY.md` 或 `memory/<topic>.md` 时自动初始化局部 `.git` 并按受控路径范围提交，绝不卷入无关文件或符号链接。`rollback_mind` 通过 7-40 位十六进制 OID 校验并恢复受控文件后生成新的前进提交（`mind: rollback to <short_oid>`），绝不破坏 append-only 历史。
- **会话期 Prompt 缓存冻结与取消/重建释放**：常驻 Bot 线程在 [网关运行时](../../../crates/hitchd-bin/src/gateway/runtime.rs) 启动轮次时调用 `get_or_freeze_mind_session` 冻结当前快照，并将生效的 `permission_mode` 与 `profile` / `host` / `adapter` / `model` / `effort` 一并纳入 `binding_key`；会话存续期间磁盘编辑或回滚不会破坏进行中的 LLM Prompt Cache，且 `bot.mind_history` / `bot.mind_rollback` 如实返回 `session_frozen: true`。Bot 休眠（`on_sleep`）、空闲释放、出错退出、交接、ACP endpoint 重建（含适配器/权限模式切换与动态切模失败回退重建）以及轮次取消导致 `endpoint.is_none()` 时，均立即调用 `release_bot_mind_for_thread` / `invalidate_mind_sessions` 释放冻结快照；改配（`bot.upsert` 关键字段变更、`thread.set_model`）或工程接管换绑/解绑时同步失效。
- BotHome 每轮准备时核对宿主和主线程，按当前 `visible_nodes` 刷新工具代理的调用范围。工具逐次复核授权，轮中可见范围变化时拒绝旧范围，下一轮采用新范围。调整可见节点或增删设备绑定保留已冻结的前缀，新矩阵在会话重建或切模等重新冻结心智时生效。
- 首轮冻结心智时，从当前 Bot 未删除的设备绑定中筛出可见节点，按主绑定优先写入 L1。每行依次列出绑定 ID、节点 ID、平台、角色、策略与路径，单行最多 120 字节，L1 最多 1,600 字节，含外层标签的 UTF-8 前缀最多 10,200 字节。仅有绑定时也注入矩阵。
- Studio 和工具共用同一个 `BotMindStore`，在 `BotHostManager` 写锁内完成心智变更与清醒状态的指纹更新。`mind_write` 支持 remember、forget、record_mistake、write_topic 和 update_soul，拒绝密钥和被墓碑拦截的事实。`mind_read` 可读取错题索引与 `mistakes/<id>` 详情。
- 遗忘墓碑按规范化文本匹配。单字符仅匹配全文，多字符子串的 ASCII 字母数字端点要求相邻字符为非 ASCII 字母数字或文本边界，中文短语仍可命中句内子串。模糊匹配要求至少三个共同词项且 Jaccard 相似度 ≥ 0.72。
- 已验签的跨主体 Bot 请求只能向接收方可见范围内的本机 BotHome 发送 `thread.prompt`，禁止覆盖权限模式。代理以只读心智权限启动，`mind_write` 返回 `ReadOnly`。本机与入站轮次切换时销毁原 ACP 会话与代理，再按当前权限启动。
- `worker_dispatch(op="spawn", binding_id, prompt)` 校验绑定归属、可见节点和项目范围。优先使用绑定适配器，缺省使用 Bot 默认配置，候选节点限于绑定节点。跨机执行由宿主签发 `allowed_mount_ids`，目标节点验签并按挂载策略准备工作区。
- **主人与 Bot 权限分离**。已配对主人的 `bot.mind_get`、`bot.mind_put`、`bot.mind_history`、`bot.mind_rollback` 与记忆检索、遗忘均由权威宿主执行。远端修改须有绑定的 BotHome。Bot 专用 `receive_bot_dispatch` 先以 403 拒绝心智读写，跨主体入站轮次仍由 `BotMindAccessMode::ReadOnly` 在写盘前拒绝。
- `bot.memory_search` 只读人格、记忆、主题、错题索引与详情，逐行匹配已脱敏正文，最多返回 50 个相对路径和各 512 字节以内的片段。`bot.memory_forget` 按事实、主题名或错题 ID 移除记忆并提交墓碑。记忆整篇覆盖、主题写入与错题记录同样复核墓碑。遗忘保留 Git 历史，显式回滚会还原该版本的文档和墓碑。

## 前端薄投影与验证入口

- **前端薄投影与盲审韧性不变量**：
  - [输入器冻结配置与原地编辑](../../../packages/ui-core/src/Composer.tsx) & [队列托盘](../../../packages/ui-core/src/components/MessageQueueTray.tsx)：编辑排队消息使用独立隔离草稿态（`EditingQueueState`），绝不覆写主输入器未发送草稿与常规配置，被编辑条目外部派发/移除时无损退出，内容/配置/附件未变时跳过冗余 RPC；编辑态保留并展示已有附件列表、支持逐项移除并在保存时透传最新 `attachments`（不再清空）。
  - [网关订阅与状态合并](../../../packages/web/src/useGateway.ts) & [Web 入口](../../../packages/web/src/App.tsx)：追踪 `activeQueueThread` 与 `loadedQueueThreads` 并维护 `reconnectEpoch`，WebSocket 重连时以 `AbortController` 与递增 `queueVersion` 刷新队列且丢弃迟到响应；乐观取消续跑时保留服务端 `updated_at_ms` 绝不捏造未来客户端时间戳，避免屏蔽后续服务端续跑状态。
  - [Bot 心智 Git 历史与回滚](../../../packages/ui-core/src/components/BotStudioPanel.tsx)：通过当前选定 Bot 引用与请求序列号守卫隔离跨 Bot 切换时的迟到异步回调；回滚成功后使用 `Promise.allSettled` 刷新文档与历史，刷新部分失败时明确提示已回滚需手动刷新并同步 `session_frozen`，不误报回滚失败。
  - [续跑横幅](../../../packages/ui-core/src/Timeline.tsx)：纯投影待决续跑与取消动作。
- 回归测试：[Lody 协议测试](../../../crates/hitchd-protocol/tests/lody.rs)、[ACP 能力缓存测试](../../../crates/hitchd-acp/tests/capability_cache.rs)、[Stdio ACP 测试](../../../crates/hitchd-acp/tests/stdio_acp.rs)、[Bot 心智与接管测试](../../../crates/hitchd-orchestrator/tests/bot_mind.rs)、[Lody 网关端到端测试](../../../crates/hitchd-bin/tests/gateway/lody.rs)、[前端队列与心智测试](../../../packages/ui-core/tests/lody-queue-mind.test.tsx)、[Web 应用集成测试](../../../packages/web/tests/app.test.tsx)。
