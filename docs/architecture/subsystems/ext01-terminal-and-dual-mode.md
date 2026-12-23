# EXT-01 交互终端与双轨执行

## 启动与生命周期

Chat、常驻 Bot 和自动派单由 ACP 与编排层通过 JSON-RPC / JSONL 执行。[人工启动器](../../../packages/ui-core/src/WorkerLauncher.tsx) 按本次选择、目标设备槽位 `opens_as`、全局 `default_worker_surface`（默认 Chat）依次决定打开方式。启用项目记忆时，上次选择预填本次选项。只有 `@hitch/ui-terminal` 使用 xterm 渲染终端。

`hitchd daemon` 通过 `GatewayState::open` 挂载 [PtySessionManager](../../../crates/hitchd-pty/src/manager.rs)，共享节点注册表和 SQLite 存储。网关校验本机 `target_node_id`。PlainShell 启动交互 Shell，AgentTuiWorker 先检查引擎开关并取得会话租约，再按需创建独立 Git 工作树。

Windows 用 ConPTY 和每会话独立的 JobObject（`KILL_ON_JOB_CLOSE`）。退出时终止 Job、关闭输入，在 `spawn_blocking` 内释放伪控制台，独立读线程持续排空输出。Unix 回收 Shell 和前台命令进程组。断开连接释放视图，`pty.kill` 等待回收，`event.pty_exited` 通知退出。

## 字节流与恢复

[网关](../../../crates/hitchd-bin/src/gateway/pty.rs) 在同一 WebSocket 上复用 JSON-RPC 控制消息和二进制帧。帧头为 `0x01 | ID 字节数 (u16) | UTF-8 pty_id`，整数均为大端。输入帧随后是原始字节，输出帧在原始字节前增加排他结束偏移 `end_byte_offset (u64)`。

每个会话在内存保留默认 2 MiB 的 `PtyRingBuffer`。客户端用已消费的 `last_byte_offset` 调用 `pty.attach`，响应中的 `current_byte_offset` 标记快照末尾，`snapshot_base64` 为空。快照和实时数据都走二进制帧。游标早于窗口时补发整个可用窗口。SQLite 的 `pty_sessions` 仅存元数据，退出后默认保留 3600 秒。

## 独立终端 Diff

独立终端调用 `workspace.diff` 时将 `thread_id` 和 `turn_id` 都设为 `pty_id`。[处理器](../../../crates/hitchd-bin/src/gateway/workspace.rs) 优先查询线程，仅在线程缺失时按同一 ID 读取 PTY 的 `cwd`。由 `workspace_diff(cwd, None)` 打开 Git 仓库并返回相对 HEAD 的文件与 Hunk。两种记录皆缺失返回 404。回滚和提交审阅仍要求真实线程。

[真实 Shell 回归](../../../crates/hitchd-bin/tests/gateway/pty_shell.rs) 覆盖二进制写入、偏移连续性、断线回放、Diff、进程树回收和 `thread_events` 零写入。
