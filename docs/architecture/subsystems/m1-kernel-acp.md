# M1 内核与引擎接入

## 协议与存储

- [hitchd-protocol](../../../crates/hitchd-protocol/src/rpc.rs) 的 Rust 方法表同时生成请求、方法名和 TS 参数与结果映射。[导出测试](../../../crates/hitchd-protocol/tests/export.rs) 逐文件核对生成目录。JSON-RPC 响应在 `result` 与 `error` 中二选一，64 位数字在收发两端限制为 JS 安全整数。
- [hitchd-storage](../../../crates/hitchd-storage/src/lib.rs) 的 `Storage::open` 先独占 `state.sqlite.lock`，再检查 WAL 模式并运行迁移。线程事件写入前由 `SecretRedactor` 脱敏，在事务内分配递增序号。广播使用已提交的事件，回放只取 `seq > after_seq`。

## 进程、注册表与会话

- [ManagedChild](../../../crates/hitchd-acp/src/process_cage/mod.rs) 托管探针和引擎。Unix 回收独立进程组，Windows 默认隐藏窗口，挂起创建、绑定 JobObject 后再恢复主线程。
- [NodeAgentRegistry](../../../crates/hitchd-acp/src/registry.rs) 在目标节点核对版本，同目录临时文件同步并原子替换成功后才发布新配置。新会话通过 `acquire_session` 检查开关，已有租约保留原启动配置。
- [spawn_endpoint](../../../crates/hitchd-acp/src/lib.rs) 返回 `Box<dyn AcpEndpoint>`。Codex、Antigravity、Claude、CustomAcp 使用 [stdio ACP](../../../crates/hitchd-acp/src/stdio_acp.rs) 的 JSON-RPC，拒绝单次工具调用时选 `reject_once`。两种 Pi 共用 [JSONL 传输](../../../crates/hitchd-acp/src/pi_rpc.rs) 和 [事件适配](../../../crates/hitchd-acp/src/pi_endpoint.rs)，以 `get_state` 获取会话和当前 provider，支持 `provider/model`、沿用 provider、单独设置思考级别和 `abort`。
- BuiltinPi 隔离至 `HITCH_HOME/runtimes/pi/agent-dir`。SystemPi 继承宿主环境，通过 `--extension` 加载[权限守卫](../../../runtime-assets/pi-extensions/hitchd-guard.ts)。守卫校验词法路径与真实路径，未创建的目标检查最近已存在父目录。只有受信任工作树可自动放行范围内写入。审批经带会话令牌的 [PermissionBroker](../../../crates/hitchd-acp/src/permission_broker.rs) 在 `127.0.0.1` 处理，两种允许决定返回批准，拒绝与取消返回原因。

## CLI 验收

[hitchd-bin](../../../crates/hitchd-bin/src/main.rs) 提供 `hitchd --version`、`hitchd self-test` 与 `hitchd probe [--home <dir>] [--json]`。自检使用独立临时目录，核对 WAL、锁冲突、关闭重开后的脱敏事件、配置版本冲突和磁盘与热加载结果的一致性。探测按 `--home`、`HITCH_HOME`、默认目录的顺序选择节点，首次加载创建配置。五个标准槽位和已配置的自定义槽位并发探测，禁用项仅报告静态状态。
