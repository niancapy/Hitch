# M1 内核与引擎接入

## 协议与存储

- [hitchd-protocol](../../../crates/hitchd-protocol/src/rpc.rs) 的 Rust 方法表同时生成请求、方法名和 TS 参数与结果映射。[导出测试](../../../crates/hitchd-protocol/tests/export.rs) 逐文件核对生成目录。JSON-RPC 响应在 `result` 与 `error` 中二选一，64 位数字在收发两端限制为 JS 安全整数。
- [hitchd-storage](../../../crates/hitchd-storage/src/lib.rs) 的 `Storage::open` 先独占 `state.sqlite.lock`，再检查 WAL 模式并运行迁移。创建线程或追加事件时，首次成功扫描工作区根目录的 `.env*` 普通文件后缓存结果，跳过 `.env.example`、`.env.sample` 和 `.env.template`。
- [线程事件](../../../crates/hitchd-storage/src/threads.rs)在事务内分配递增序号，写入前由 `SecretRedactor` 脱敏。与已登记密值完全匹配的 JSON 数字也会替换为掩码。广播使用已提交的事件，回放只取 `seq > after_seq`。

## 进程、注册表与会话

- [ManagedChild](../../../crates/hitchd-acp/src/process_cage/mod.rs) 托管探针和引擎。Unix 为独立进程组启动[监护进程](../../../crates/hitchd-acp/src/process_cage/unix.rs)。若父进程被 `SIGKILL` 等异常终止，监护进程从控制管道读到 EOF，向进程组发送 `SIGTERM`，宽限期后再发 `SIGKILL`。Windows 默认隐藏窗口，挂起创建、绑定 JobObject 后再恢复主线程。
- [NodeAgentRegistry](../../../crates/hitchd-acp/src/registry.rs) 在目标节点核对版本，同目录临时文件同步并原子替换成功后才发布新配置。新会话通过 `acquire_session` 检查开关，已有租约保留原启动配置。
- [spawn_endpoint](../../../crates/hitchd-acp/src/lib.rs) 返回 `Box<dyn AcpEndpoint>`。Codex、Antigravity、Claude、CustomAcp 使用 [stdio ACP](../../../crates/hitchd-acp/src/stdio_acp.rs) 的 JSON-RPC。审批按 `kind` 精确匹配 `allow_once`、`allow_always` 或 `reject_once`，返回 `selected` 和对应的 `optionId`。缺少匹配项时终止会话并报错，只有取消整轮才返回 `cancelled`。
- [Antigravity](../../../crates/hitchd-acp/src/quirks.rs) 在 Ask 和 Auto 下仅对受信任工作树内的 `read`、`edit` 自动选择 `allow_once`，前提是对端提供该选项。仅当 `end_turn` 无工具调用且回复以配额或限流错误开头时，才判定配额耗尽。正文提及 HTTP 429 仍按正常结束处理。

## Pi 会话与审批

- 两种 Pi 共用 [JSONL 传输](../../../crates/hitchd-acp/src/pi_rpc.rs) 和 [事件适配](../../../crates/hitchd-acp/src/pi_endpoint.rs)，以 `get_state` 获取会话和当前 provider，支持 `provider/model`、沿用 provider、单独设置思考级别和 `abort`。对带 ID 的 `extension_ui_request` 弹窗（`confirm`、`select`、`input`、`editor`），即使在轮次外也自动回复取消。
- BuiltinPi 将 `PI_CODING_AGENT_DIR` 设为 `HITCH_HOME/runtimes/pi/agent-dir`。SystemPi 继承宿主环境，以 `--no-session` 禁用 Pi 会话落盘，避免写入 `~/.pi/agent/sessions`。
- 两者都通过 `--extension` 加载[权限守卫](../../../runtime-assets/pi-extensions/hitchd-guard.ts)。自动放行只接受本地字面路径，同时校验词法范围和真实路径，未创建的目标检查最近已存在父目录。`file://` 等 URL 和以 `~`、`@` 开头的路径在只读模式下被拒绝，其他模式下转交审批。只有受信任工作树可自动放行范围内写入。
- [PermissionBroker](../../../crates/hitchd-acp/src/permission_broker.rs) 在 `127.0.0.1` 校验会话令牌，仅在活动轮次内受理审批。Bash 自动放行须同时匹配配置的命令前缀和安全参数白名单。跨轮请求失效，`CancelTurn` 关闭审批入口并触发 `abort`，轮次以 `Cancelled` 结束。

## CLI 验收

[hitchd-bin](../../../crates/hitchd-bin/src/main.rs) 提供 `hitchd --version`、`hitchd self-test` 与 `hitchd probe [--home <dir>] [--json]`。自检使用独立临时目录，核对 WAL、锁冲突、关闭重开后的脱敏事件、配置版本冲突和磁盘与热加载结果的一致性。

`hitchd probe` 按 `--home`、`HITCH_HOME`、`~/.hitch` 的顺序选择目录，只读加载 `node.local.toml`。首次探测若缺少配置，仅在内存中使用默认值，不写入 `~/.hitch/node.local.toml` 或指定目录下的配置文件。

五个标准槽位和已配置的自定义槽位并发探测，禁用项仅报告静态状态。[探针](../../../crates/hitchd-acp/src/probe.rs)在执行版本检查和认证命令前、处理命令结果时复核注册表开关。若槽位在探测期间被禁用，探针丢弃命令结果，停止后续命令并返回禁用状态。
