---
title: Alma ACP 网关调度
summary: 热会话回收、重放与压缩、取消和后台轮次收口、工具结算与静默通知。
applies_to:
  - "crates/hitchd-acp/src/scheduling.rs"
  - "crates/hitchd-bin/src/gateway/acp_pool.rs"
  - "crates/hitchd-bin/src/gateway/replay.rs"
  - "crates/hitchd-bin/src/gateway/runtime.rs"
  - "crates/hitchd-bin/tests/gateway/alma_scheduling.rs"
---

# Alma ACP 网关调度

[网关运行时](../../../crates/hitchd-bin/src/gateway/runtime.rs) 按线程持有会话，使用 [ACP 调度原语](../../../crates/hitchd-acp/src/scheduling.rs)。交互式终端由独立的 PTY 轨道管理。

## 热会话与失效

- 端点锁覆盖启动、工作区快照、压缩、用户指令和结算。Turn 开始时清空空闲时刻，结束时解除在途状态并记录单调时钟。仅通过模型切换或 steer 建立的端点从启动时开始计时。
- [空闲池](../../../crates/hitchd-bin/src/gateway/acp_pool.rs) 跟随网关监听循环，每 60 秒巡检。空闲满 10 分钟直接回收。剩余超过 4 个时按最早空闲优先回收，保留空闲不足 2 分钟的端点，短期允许超过容量。实际回收前再次以 try_lock 核对端点、在途状态和空闲时刻。
- 退役时释放受管进程树、启动配置与该线程冻结的 Bot 心智。线程记录、权限模式和持久历史继续由原宿主管理。回滚成功或交接源轮次释放时更新线程压缩标记，旧端点与线程标记失配时重建。

## 同线程切换

- `thread.set_model` 在宿主节点先通过 `ensure_enabled` 校验目标引擎。禁用返回 403，线程正忙返回 409 `Thread busy`，均保留原会话。成功沿用线程 ID、宿主、工作区、权限和序号，返回最新 `ThreadSummary`。`thread.handoff` 仍显式创建新线程。
- 跨引擎时，空 `model` 取目标槽位默认模型和档位，槽位缺省时由引擎决定。显式模型搭配 `effort: null` 表示使用引擎默认档位。持有端点锁退役旧进程树、工具代理、预热副本与冻结心智。关闭宽限 300 毫秒，超时由 `ManagedChild` 回收。线程目标与脱敏后的 `model_changed` 在同一 SQLite 事务提交，载荷含 `thread_id`、`adapter`、`model`、`effort`。切换时不握手，下一条普通提示按目标窗口重放。
- 同引擎热会话原地应用。空模型沿用当前选择，可单改档位。首次新建、无历史的线程显式选模型时立即校验，拒绝则不追加事件。有历史的冷线程仅保存选择，启动错误在下一次使用时返回。若模型已切换而档位被拒绝，退役该端点，下轮恢复上次成功的选择。
- 空闲回收、权限变更、压缩重建及守护进程重启后，按轮次显式覆盖、同引擎最新 `model_changed`、槽位默认的顺序恢复选择。已保存的空值保留引擎默认语义。复用预热进程时同样先设模型，再设档位。热切换的事件记录实际匹配档位，懒启动时记录待应用的选择，启动后按真实选项匹配。

## 历史与压缩

[重放](../../../crates/hitchd-bin/src/gateway/replay.rs) 在新端点首次派发时逆序分页读取已脱敏的完成轮次，经过回滚点时跳回 seq_before_turn。只取用户消息、工具输出和最终回答。Lody 自动续跑仍只派发 continue。普通请求将历史封装为 JSON 数组，当前用户输入作为原文尾段，SQLite 只写原始用户消息。交接沿用编排层筛选的 HandoffContext，在执行节点按目标配置裁剪，保留 next_instruction。降级重试按新目标重新计算。

预算取上下文的 25%，agy 和 agy-acp 另受命令字节预算约束。超限时先裁剪旧大段，再按用户边界从最早轮次省略。JSON 转义和外层标记计入普通重放预算。最新用户原文单独超限时仍完整发送。裁剪日志仅含 omitted_messages 和 clipped_parts。

窗口按槽位 extra_env、宿主环境的 CLAUDE_CODE_AUTO_COMPACT_WINDOW、模型名末尾的窗口标记（如 [1m]）、默认 200000 依次解析。槽位可通过 extra_env 中的 HITCH_ACP_ADVERTISED_COMMANDS 声明初始命令，逗号或空格分隔。收到 available_commands_update 后用 availableCommands[].name 替换当前列表，名称允许带前导斜杠。用量达到 90% 后，在下一条用户指令前优先执行 /compact，其次 /compress。命令也经过费用、取消、权限与工具结算，只有成功结束才继续。未声明命令时重建并重放。

stdio 将 usage_update.used 作为 ContextUsage 传给网关，显式零可清空窗口用量。端点首次上报 used 前，网关用 ApiUsage 的正数 input_tokens 与 output_tokens 之和估算用量。仅含费用的快照保留已有窗口用量。ApiUsage 继续独立计费，轮末累计快照只结算一次。

## 轮次收口

- 取消请求记录首次时刻。沿用 3 秒取消期限，超时后丢弃端点并写入 TurnCancelled。交接等待原轮次释放工作区。
- BotHome、WorkerRun 和编排 Worker 开启 EndAtReply。已有可见回复且无在途工具时，带 cost 对象的 usage_update 才能启动默认 2 秒宽限，排除 _meta 中 _claude/origin.kind 为 task-notification 的后台回声。新工具启动即撤销倒计时，工具结束后需再次收到主回复信号。宽限期间优先采用正常返回值。超期时按完成收口，保留回复，退役悬挂端点，并结算最后的临时费用快照。普通 Direct 会话等待正常结束或显式取消。
- 每次派发独立维护待结算调用和有界结果缓存。开始时清除同 ID 及其去重前缀的旧值。完成时先精确匹配，再按开始顺序匹配去掉 _dup_N 后的基 ID，立即用原在途 ID 写入 ToolResult。仅未匹配的结果进入侧通道。结束前为悬空调用补写 ToolResult，优先消费侧通道结果，缺失时采用 NO_TOOL_RESULT_RECORDED 与 is_error=true。所有记录经过原有脱敏与持久化广播路径。
- 后台 Worker 的整条无输出哨兵转为空摘要。Bot 和 Worker 的纯哨兵评论保留在本地评论记录中，跳过 steer、本机通知和 Mesh 广播。带正文、带附件和人工评论照常投递。Inbox 的审批、验收和熔断事件沿用业务状态。

[网关回归](../../../crates/hitchd-bin/tests/gateway/alma_scheduling.rs) 通过本地 Node ACP 替身、WebSocket、SQLite、Git 回滚和可注入时钟验证。运行 `cargo test -p hitchd-bin --test gateway alma_scheduling --locked`。

## 会话工具目录

[运行时](../../../crates/hitchd-bin/src/gateway/runtime.rs) 按新 Endpoint 绑定的 Broker 和功能开关准备约 150 token 的目录。Direct 根线程通过 `skill_read(name)` 读取，BotHome 先加载 `skills` 包。SystemPi 只提供会话私有目录，保持临时镜像与工具凭据隔离。子 Worker、探针、只读咨询和无工具的远端单次执行不注入。

实际业务请求发送前才消费待注入目录，斜杠压缩不消费。目录仅出现在模型输入中，保留 UserMessage、历史事件与交接原文。与冻结的 BotMind 同时发送时，按 UTF-8 边界为目录和闭合标签预留空间，合计不超过 10,200 字节。复用热会话不重复注入，重建和 429 切换按新 Endpoint 重算。
