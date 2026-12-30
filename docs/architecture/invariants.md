---
title: Hitch 架构不变量
paths:
  - "crates/**"
  - "packages/**"
  - "runtime-assets/**"
  - "Cargo.toml"
  - "Cargo.lock"
  - "package.json"
  - "pnpm-*"
  - "docs/examples/**"
  - "scripts/**"
---

# Hitch 架构不变量

> **读取时机**：修改模块依赖、协议、状态归属、跨平台执行或高风险边界前

## 项目目标与量化护栏

首要目标是让用户从同一工作台可靠地操作跨设备 Agent，执行、授权与数据归属始终由目标节点把关。

| 指标 | 基线 | 复测条件 |
| --- | --- | --- |
| Rust 构建耗时 | `<FILL>` | `cargo build --workspace`，区分冷构建与增量构建 |
| Rust 全量测试耗时 | `<FILL>` | `cargo test --workspace`，注明编译缓存状态 |
| 核心指标，每次 BotHome 冷启的 L0 + L1 上下文字节数 | `<FILL>` | 固定同一份脱敏输入，按 UTF-8 计数，遵守下文硬上限 |

同平台、相同工具链和负载下对比变更前后，记录提交、命令与实测结果。基线未填时先测量，不能把设计上限当成实测值。

## 单向依赖

- `hitchd-protocol` 是无业务依赖的叶节点。`hitchd-storage`、`hitchd-acp`、`hitchd-workspace` 可依赖协议，`hitchd-mesh` 可复用存储和受管进程，`hitchd-orchestrator` 组合各能力，`hitchd-bin` 是最外层入口。禁止底层反向引用编排或入口。
- `@hitch/web` 和 `@hitch/desktop` 可消费 `@hitch/ui-core` 与 `@hitch/protocol`，共享 UI 只向协议层依赖。TS 负责交互与投影，子进程、Git、SSH、SQLite、状态机、权限和门禁全部归 Rust。
- 六条红线 适用于全部子系统。TS 禁止解析 SSH 配置。Rust 禁止直连 LLM HTTP 网关，推理只经 `hitchd-acp::AcpEndpoint`，两种 Pi 使用 `pi --mode rpc`，结构化传输使用 JSON-RPC 2.0 或 JSONL。

## 双轨物理隔离

- `hitchd-acp`、`hitchd-orchestrator` 禁止依赖 PTY。Chat、常驻 Bot、看板自动派单（`worker_spawn`）、审批和上下文防火墙只走 JSON-RPC 2.0 / JSONL，禁止抓屏解析。工作台偏好仅影响人工启动，优先级为单次指定、目标设备槽位 `opens_as`、全局默认（Chat）。
- 工程和远程 Shell、人工选择的 TUI Worker 仅由 `crates/hitchd-pty` 和 `packages/ui-terminal`（`@xterm/xterm`）实现。引擎启动仍须通过 `ensure_enabled`。旧配置默认跟随全局，独立的 TUI 命令和参数默认为空。补丁省略字段则保留原值，`tui_command: null` 清空命令，参数数组整体替换。
- 终端会话管理通过 `target_node_id` 路由。普通按键和实时输出用 `0x01` 二进制帧。TUI 批注通过 `pty.write_input` 写入当前连接已挂载的 `pty_id`，按请求 ID 确认入队。原始字节仅留在目标节点有界内存环形缓冲区（`PtyRingBuffer`，默认 2 MiB），绝不写入 SQLite `thread_events`。`pty.attach` 按字节偏移补发，超出窗口时返回当前窗口快照。退出通过 `event.pty_exited` 通知。
- 迁移 `0002` 在同一事务中从 v0 经 v1 或直接从 v1 升至 v2。`workbench_preferences` 用 `ui_surface_defaults` 保存全局偏好，`pty_sessions` 只保存生命周期元数据，退出后默认保留 3600 秒。
- Windows ConPTY 必须零可见窗口，禁止 `CREATE_NEW_CONSOLE`。每会话绑定独立 `JobObject`（`KILL_ON_JOB_CLOSE`）。销毁时先终止 Job，再关闭输入端，保持输出排空并在 `spawn_blocking` 中释放 `PseudoConsole`，禁止阻塞 Tokio 工作线程。Unix 按独立进程组回收。

## 状态归属与协议

- 仓库只存源码和品牌资源。`HITCH_HOME` 默认 `~/.hitch/`。`mind/` 的个人 Markdown 独立维护。`identity.key`、`peers.toml`、`node.local.toml`、`state.sqlite` 属于单机。禁止向 `mesh_oplog` 写入凭证。
- `target_node_id` 定位设置归属。本地与远程更新 `node.local.toml` 均由目标节点核对 `expected_revision`，冲突时拒绝覆盖，否则递增版本。活跃 Worker 继续运行。临时文件同目录 `fsync + rename` 成功后才热更新注册表。构造 `NodeSettingsSnapshot` 时须脱敏或过滤 `agent_configs[].extra_env` 的敏感值，Provider 只读回 `has_api_key`。写入密钥只走加密点对点通道。
- `state.sqlite.lock` 保证单实例。已合入迁移只追加。[迁移清单](../../crates/hitchd-storage/migrations/mod.rs) 按版本顺序执行，表结构和 `user_version` 在同一事务提交。v8 保留线程、看板、Bot、接管和用量数据，重复打开时跳过已提交的迁移。`ThreadEvent` 按 `(thread_id, seq)` 唯一且递增，订阅只回放大于 `after_seq` 的记录，持久化和广播前统一脱敏。
- Rust 方法表同时生成请求、方法名及调用方参数和结果映射。JSON-RPC 响应必须且只能包含 `result` 和 `error` 之一。协议变更随提交更新生成目录。
- JSON 的数字 ID、序号、版本、毫秒时间和字节数投影为 TS `number`。所有 64 位整数字段通过 `hitchd-protocol/src/safe_int.rs` 在序列化和反序列化时校验，绝对值超过 `9_007_199_254_740_991` 即报错。

- BotHome 冷启 L0 + L1 最多 10,200 UTF-8 字节，Tier-0 固定七工具。`msg_send` 的 `targets` 按渠道和 ID 去重，目标可覆盖正文，群提及用 Bot ID 或 `all`。主人私聊只写调用方主线程，未配置渠道返回独立失败回执。
- 群消息由来源节点向群内宿主和配对设备扇出。已认证的个人设备可收发和补拉本地已有的群，无需托管 Bot。跨机校验来源，补拉只取对端自产消息。实时 Bot 发言须匹配活跃成员和宿主，首次落库后才唤醒本机活跃 Bot。补拉按群和消息 ID 先去重，匹配软删成员及原宿主的旧消息仅存档，拒绝的单条消息告警后推进游标。来源、群或顺序不符及存储失败时停止该页。
- Bot 私聊禁止自发，跨机须验来源、能力令牌和双向可见性。群聊和私聊共享宿主轮次深度，深度 4 只投递，整条 `NO_REPLY` 不写群消息。远端唤醒默认只读，只有本机主人批准当前群聊轮次的 DecisionGate 后才允许该轮 `record_mistake`。

## 高风险边界

- 每台设备枚举与实例化引擎前执行 `NodeAgentRegistry::ensure_enabled`，禁用槽位禁止进入 `worker_catalog`。`BuiltinPi` 固定使用 `HITCH_HOME/runtimes/pi/agent-dir`。`SystemPi` 继承本机环境，用 `--no-session` 和 `PI_CODING_AGENT_DIR` 指向 `HITCH_HOME/runtimes/pi/system-mirror/` 下的会话副本，退出清理，严禁写 `~/.pi/agent`。两者仅通过 `--extension hitchd-guard.ts` 注入权限钩子。

- Hitch 托管的进程（含 Git、SSH、ACP）都用 `ManagedChild`。Unix 独立进程组用 `killpg` 回收。Windows 使用 `CREATE_NO_WINDOW (0x0800_0000)` 与 `JobObject`，仅显式标记的真机 GUI 调试可显示窗口。Windows 交互会话与后台窗口控制分开。默认 CLI 探针通过 `spawn_and_capture` 执行，超时或取消时回收整棵进程树，超时返回 `io::ErrorKind::TimedOut`。
- `hitchd up` 仅将已校验的回环 URL 交给系统浏览器。启动器使用独立的 `std::process::Command`，标准流置空，Windows 设置 `CREATE_NO_WINDOW`。后台只等待启动器退出，浏览器由用户管理。启动失败时仍可使用已打印的 URL。
- Windows 创建时挂起进程，绑定 JobObject 后才恢复。任务终态和孙进程退出分别断言，见 [进程树与探针回归](../../crates/hitchd-acp/tests/process_cage.rs)（`44e9f3c`、`204cd90`、`88c9a3a`、`a3efc2f`）。
- 文件路径授权须核对链接目标。Pi 自动放行前同时检查词法范围与真实路径，目标尚未创建时解析最近已存在的父目录。持有文件句柄的操作按句柄核对身份。见 [目录联接越界回归](../../crates/hitchd-acp/tests/pi_rpc.rs)（`8a5c6be`、`915186e`、M1 守卫加固）。
- 拒绝工具并继续当前轮次时选择 `reject_once`，返回 `{ outcome: "selected", optionId }`，禁止返回 `cancelled`。最大编排深度 2，子 Worker 物理剥夺 `worker-mcp` 和 `board-mcp`。
- 子 Worker 不得获得编排 MCP，Bot 操作同时受 `visible_nodes` 与能力令牌限制。
- 目标宿主拒绝过期 `lease_epoch`。每轮先保存 Git 树，回滚不得移动分支 HEAD。挂载节点独立执行 `verify_commands`，仅退出码 0 且树哈希匹配时放行审阅。自动返工达到 3 次转 `Blocked`。
- SSH 自举先验证主机，二进制校验通过再自检切槽。SSH 与直接配对共享节点身份。跨机同步按内容哈希更新，保留构建缓存。

### macOS 进程生命周期

- 自举和提升每次使用独立的 launchd 标签。守护进程退出后，启动它的 Shell 注销本次任务，不删除其他实例。
- ACP 和 PTY 仅在确认进程组已空或所有成员都已退出时，才把 XNU 的 `killpg` 权限错误视为回收完成。无法确认时保留错误。
- PTY 主端非阻塞读取遇到空队列时限时等待可读事件，输出帧间隔只限制等待上限。慢订阅者仍通过有界队列和环形缓冲区续接。
- SQLite 连接关闭后显式释放实例锁，避免并发 fork 继承的描述符延迟同目录重启。
