---
title: EXT-01 交互终端与双轨执行
summary: 人工启动选项、终端生命周期、二进制续传和独立 PTY Diff。
applies_to:
  - "crates/hitchd-acp/src/system_pi.rs"
  - "crates/hitchd-bin/src/gateway/pty.rs"
  - "crates/hitchd-bin/src/gateway/pty/**"
  - "crates/hitchd-bin/src/gateway/workspace.rs"
  - "crates/hitchd-bin/tests/gateway/pty_shell.rs"
  - "crates/hitchd-protocol/src/pty_and_surface.rs"
  - "crates/hitchd-pty/**"
  - "packages/ui-core/src/WorkerLauncher.tsx"
  - "packages/ui-terminal/**"
---

# EXT-01 交互终端与双轨执行

## 启动与生命周期

Chat、常驻 Bot 和自动派单由 ACP 与编排层通过 JSON-RPC / JSONL 执行。[人工启动器](../../../packages/ui-core/src/WorkerLauncher.tsx) 按本次选择、目标设备槽位 `opens_as`、全局 `default_worker_surface`（默认 Chat）依次决定打开方式。启用项目记忆时，上次选择预填本次选项。只有 `@hitch/ui-terminal` 使用 xterm 渲染终端。

`hitchd daemon` 通过 `GatewayState::open` 挂载 [PtySessionManager](../../../crates/hitchd-pty/src/manager.rs)，共享节点注册表和 SQLite 存储。网关校验本机 `target_node_id`。PlainShell 启动交互 Shell，AgentTuiWorker 先检查引擎开关并取得会话租约，再按需创建独立 Git 工作树。

Windows 用 ConPTY 挂起创建进程（`CREATE_SUSPENDED`），绑定每会话独立的 JobObject（`KILL_ON_JOB_CLOSE`）后才恢复主线程。退出时终止 Job、关闭输入，在 `spawn_blocking` 内释放伪控制台，独立读线程持续排空输出。Unix 按会话 SID 回收进程组，非阻塞读取输出。断开连接释放视图，`pty.kill` 等待回收，`event.pty_exited` 通知退出。

Shell 与 TUI 在目标节点复用 [ACP 的 PATH 水合和可执行文件解析](../../../crates/hitchd-acp/src/env_path.rs)。槽位的 `extra_env.PATH` 覆盖水合结果，Windows 上键名不区分大小写。命令查找、System Pi 镜像准备和子进程使用同一份 PATH。带目录的相对命令从会话工作目录解析。Home 发送 `cwd: null`，由目标节点选择用户主目录。挂载工作区使用目标设备的绝对路径。

会话的 `command_line` 和默认标题使用解析前的命令文件名，保留显式扩展名，忽略 Windows 通过 `PATHEXT` 补出的后缀。启动时使用解析后的可执行路径。Unix 对脚本首行指定的绝对解释器路径检查常规文件类型和执行位。

`pty.spawn` 对无效参数返回 `-32602`，对命令缺失、目录访问、工作树创建、终端打开和会话保存失败返回 `-32603`。诊断只使用固定提示和内置命令名，不回显自定义命令、参数、路径、环境变量或底层错误。引擎选择弹窗可关闭提示，重试或切换引擎时清空上一次错误。

人工选择 OMP 终端时，[TUI 启动器](../../../crates/hitchd-pty/src/tui_launcher.rs) 依次取 `tui_command`、`binary_path` 或 `omp`，传入 `--no-session`，按需追加 `--model <provider/model>` 和 `--thinking <effort>`。登录态默认来自本机 `~/.omp/agent`。终端内的交互和审批由 OMP 原生界面处理。

Pi 的 RPC 与 TUI 共用[镜像实现](../../../crates/hitchd-acp/src/system_pi.rs)。每个会话在 `HITCH_HOME/runtimes/pi/system-mirror/` 下隔离用户配置和托管安装包资源，持有 `fs4` 独占文件租约。退出时删除会话副本，启动和新建镜像时只清扫失去租约的遗留副本。

`pty.kill` 仅停止进程，退出记录仍按保留期清理。`pty.remove({ pty_id, target_node_id?, force? })` 省略目标时在本机执行。运行中的终端默认返回 409，显式 `force: true` 与 kill 共享进程树回收结果。回收成功后立即清除内存和持久化元数据，广播 `event.pty_removed({ origin_node_id, pty_id })`。已清理的 ID 返回 `removed: false`，与保留期到时清理互不冲突。

## 字节流与恢复

[网关](../../../crates/hitchd-bin/src/gateway/pty.rs) 在同一 WebSocket 上复用 JSON-RPC 控制消息和二进制帧。帧头为 `0x01 | ID 字节数 (u16) | UTF-8 pty_id`，整数均为大端。输入帧随后是原始字节，输出帧在原始字节前增加排他结束偏移 `end_byte_offset (u64)`。

每个 PTY 有独立写线程和 64 帧有界输入队列，每帧最多 256 KiB。输入要求当前连接已挂载该终端。网关从收到输入起限时 100 ms 入队，队列满（`PtyError::InputBackpressure`）返回 429，超时返回 408。普通按键的二进制输入失败时，高优先级 JSON-RPC 控制通道返回 `id: null`、`error.data` 为 `{ "pty_id": "<会话 ID>", "kind": "pty_input_failed" }` 的错误，仅用于提示。

TUI 批注通过 `pty.write_input` 发送 `{ pty_id, data }`，按当前连接的挂载关系定位终端。整段 UTF-8 文本作为一帧进入同一队列，超出 256 KiB 返回 429。成功回执 `{ written_bytes }` 表示已入队的 UTF-8 字节数。成功和错误响应都携带原请求 ID。客户端确认整批入队后清除本次提交中未改动的批注和总评，保留等待期间的编辑。失败时保留全部草稿。

每个会话在内存保留默认 2 MiB 的 `PtyRingBuffer`（`scrollback_ring_bytes` 范围 4 KiB–64 MiB）。客户端等待旧视图 `pty.detach` 完成后，用已消费的 `last_byte_offset` 调用 `pty.attach`，响应中的 `current_byte_offset` 标记快照末尾，`snapshot_base64` 为空。快照和实时数据都走二进制帧。游标早于窗口时补发整个可用窗口。SQLite 的 `pty_sessions` 仅存元数据，退出后默认保留 3600 秒。

## 独立终端 Diff

独立终端调用 `workspace.diff` 时将 `thread_id` 和 `turn_id` 都设为 `pty_id`。[处理器](../../../crates/hitchd-bin/src/gateway/workspace.rs) 优先查询线程，线程缺失时由 `is_session_accessible_for_diff` 校验 PTY。仅当前进程持有的运行会话或仍在保留期内的正常退出记录可访问，其余返回 404。启动对账将遗留的 `running` 持久化为 `exited` 且 `ended_at_ms = 0`，立即失效，下次启动按过期记录清理。由 `workspace_diff(cwd, None)` 打开 Git 仓库并返回相对 HEAD 的文件与 Hunk。回滚和提交审阅仍要求真实线程。

[真实 Shell 回归](../../../crates/hitchd-bin/tests/gateway/pty_shell.rs) 覆盖二进制写入、偏移连续性、断线回放、Diff、进程树回收和 `thread_events` 零写入。

## 手动交接预览

用户点击「交接」后，交互客户端可调用 `pty.export_excerpt`。主人 CLI 显式执行 `pty export-excerpt` 时，在同一连接内临时附着、导出脱敏摘要并分离。二进制快照不写入 CLI 输出。成功的 spawn 或 attach 为该连接和终端授予一次预览，120 秒后过期。远端用 Mesh 视图 ID、连接世代、来源、终端 ID 和当前配对关系验权。保留期内已退出的终端在回放完成后立即释放输出视图，预览凭据仍可用一次。detach、删除终端或断开连接会撤销凭据。每条 Mesh 连接最多保留 128 份凭据，超限淘汰最早到期的一份。凭据用完、过期或被淘汰后须重新 attach。通知、Bot 转发、MCP 和后台任务没有预览入口。是否发生点击由交互客户端把关。

宿主在环形缓冲锁内只复制末尾至多 128 KiB。窗口失去开头时丢弃首个不完整行，无法安全解码时返回空摘录及 `truncated: true`，允许手填。去除控制序列、规范换行、按工作区密钥及凭据规则脱敏后截取尾部。默认 4000 字符，上限 8000 字符和 8192 UTF-8 字节。只读 Git 状态按真实工作区范围提取，跳过敏感路径和链接，至多 128 个文件及 4096 字节状态文字。预览不写事件、日志或文件，取消时客户端丢弃。交接请求独立提交确认稿。

目标 TUI 使用 `HITCH_HOME/handoff-briefs/` 下独占创建的随机 Markdown 文件。拒绝目录重定向和工作区内落盘。Unix 目录权限 0700、文件权限 0600。内置引擎通过独立参数收到短引导和目标机文件位置，Antigravity 使用 `-i`。正文不进参数、环境或会话摘要。自定义 ACP 必须配置 `tui_command`，启动后以 `requires_manual_copy: true` 提示用户手动引用。返回的 `brief_path` 相对目标 HITCH_HOME。进程退出或启动失败时释放文件，启动守护进程和写新稿时清扫超过 24 小时的遗留稿。

## TUI 会话技能

目标节点为每个 Agent TUI 在 `HITCH_HOME/runtimes/session-skills/<pty-id>/` 独占创建五份内置技能（含 `hitch-tickets`）。PlainShell 不参与。Unix 目录 0700、文件 0600，拒绝重定向。启动失败或子进程退出时释放目录，管理器启动时清理 24 小时前遗留的 UUID 目录。保留 `HITCH_AGENT_CONTEXT=1`，剥离主人、Worker 和工具 Broker 凭据。

[引导参数](../../../crates/hitchd-pty/src/tui_launcher.rs) 对 OMP 与两种 Pi 使用 `--skill`，保留各自目录和会话策略。Claude 通过 `--plugin-dir` 加载会话内的 `skills/`，追加系统引导。Codex 与 Antigravity 将技能目录和可选交接路径合入一个位置参数或一次 `-i`。CustomAcp 不追加未知参数。会话引导独立于主人选择的持久化安装。

新增的 `--skill`、`--plugin-dir` 和 `-i` 位于槽位 `tui_extra_args` 与引擎默认参数之后、请求 `extra_args` 之前。Antigravity 查找已有提示选项时跳过包装命令最后一个 `--` 及之前的参数，遇到请求中的第一个 `--` 即停止。
