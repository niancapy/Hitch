---
title: M6 自愈热升级看门狗、全链路 Trace 与全网资源仪表盘
summary:  A/B 双槽看门狗切槽回滚、跨节点 Trace 瀑布流与定点微美元资源聚合。
applies_to:
  - "crates/hitchd-bin/src/bootstrap.rs"
  - "crates/hitchd-bin/src/gateway/m6.rs"
  - "crates/hitchd-bin/src/gateway/mesh.rs"
  - "crates/hitchd-bin/src/observability.rs"
  - "crates/hitchd-bin/src/watchdog.rs"
  - "crates/hitchd-bin/tests/gateway/m6.rs"
  - "crates/hitchd-bin/tests/observability.rs"
  - "crates/hitchd-bin/tests/watchdog.rs"
  - "crates/hitchd-protocol/src/observability.rs"
  - "crates/hitchd-protocol/tests/m6.rs"
  - "packages/ui-core/src/Settings.tsx"
  - "packages/ui-core/src/index.ts"
---

# M6 自愈热升级看门狗、全链路 Trace 与全网资源仪表盘

## A/B 双槽自愈热升级看门狗

[看门狗引擎](../../../crates/hitchd-bin/src/watchdog.rs) 在 `HITCH_HOME/bin` 下管理 `hitchd-stable`、`hitchd-next` 和 `hitchd-prev` 三个可执行槽位，共用 `.hitchd-deploy-lock` 互斥目录锁。`PromoteWatchdog::stage_and_promote_and_watch`（及独立入口 `stage_and_promote_and_watch`）先获取 `.hitchd-deploy-lock`，再在锁内执行 `DualSlotPaths::stage_next_binary`（同目录临时文件校验 64 位 SHA-256 与 `fsync`，Unix 赋 `0o755`，原子替换 `hitchd-next`）-> 候选 `--self-test` 与可选 `--version` 预检 -> 原子切槽 -> 观察/回滚，全流程持锁直至结束以彻底避免无锁覆写 `hitchd-next` 的并发竞态。Windows 保持无可见窗口与 `JobObject` 进程树绑定，Unix 独立进程组回收。

切槽后看门狗拉起新 `hitchd-stable` 并按 `HttpHealthProbe` 持续核验回环 `GET /health` 五字段契约（`status`、`service`、`protocol`、`node_id`、`daemon_version`）与 `observation_window`（默认 `30_000 ms`，统一强制安全上下界 `[500 ms, 300_000 ms]`，由 `MIN_SELF_UPGRADE_OBSERVATION_WINDOW_MS`、`MAX_SELF_UPGRADE_OBSERVATION_WINDOW_MS` 与 `validate_observation_window_ms` 在看门狗配置、本机/跨节点网关及 CLI 入口前移校验，越界参数在加锁和跨网调用前直接报错，防止 `Instant + Duration` 溢出或绕过观察窗）。若新进程异常退出或连续 10 秒探针超时，看门狗回收异常进程树、原子还原 `hitchd-prev -> hitchd-stable` 并等待旧版恢复健康后返回 `PromoteOutcome::RolledBack`。

[网关 M6 接线](../../../crates/hitchd-bin/src/gateway/m6.rs) 将 `node.self_upgrade` 纳入跨节点 Mesh 路由白名单，按 `target_node_id` 透明转发至目标对等节点执行。**受控升级源与强制完整性校验不变量**：升级源仅允许 `cache://<name>`（严格单文件名，禁止路径分隔符、`..` 与符号链接逃逸，解析到受控目录 `HITCH_HOME/cache/bins/<name>` 并核验 canonical 路径前缀）或 `https://`（受管 `curl` 强制 `--proto =https --proto-redir =https` 下载至受控临时文件），彻底拒绝任意裸绝对路径、相对路径、`file://`、`http://` 与 `..`；所有本地、HTTPS 及跨节点升级均强制校验调用方提供的 64 位十六进制 `expected_sha256`，禁止回退自算哈希，未校验二进制绝不进入 `--self-test` 执行；结果按 `SelfUpgradeOutcomeKind::{Promoted, RolledBack, Rejected}` 返回。[CLI 启动器](../../../crates/hitchd-bin/src/bootstrap.rs) 为 `hitchd promote --self-test` 提供可选 `--watch`、`--observation-ms` 与 `--health-url` 触发持锁看门狗切槽，观察晋升或回滚恢复后优雅停止临时观察子进程，改由 OS 服务管理器拉起独立脱离的 `hitchd-stable` 常驻进程并复核 `/health` 在线后输出真实存活 PID，避免 CLI 退出时通过 `Drop` 杀死刚恢复的服务。

## 跨节点 Trace 瀑布流与全网资源仪表盘

[可观测引擎](../../../crates/hitchd-bin/src/observability.rs) 直接复用 [M6 协议契约](../../../crates/hitchd-protocol/src/observability.rs) 的冻结结构，保持只读不写 SQLite 业务状态：

- **`observability.trace_waterfall`**：支持按 `trace_id` 直接查询或按 `issue_id` 反查 `trace_id`，从本机线程、轮次里程碑、Worker 运行、验收门禁 `VerifyGateReceipt`、交接事件与 `ArtifactStore` 产物构建脱敏后的局部 `TraceWaterfall`。当 `include_remote_nodes != Some(false)` 时，网关并发向已连接对等节点请求局部时间线，出站强制携带 `include_remote_nodes: Some(false)`，入站 [Mesh 网关](../../../crates/hitchd-bin/src/gateway/mesh.rs) 二次强制关闭远端扇出以物理杜绝循环递归死锁；当本机仅持有同步的 `verify_receipt` 或产物而生成合成占位 `trace_id = "issue:<id>"`、且远端返回该卡片真实 `trace_id` 时，无论本机 `spans` 是否为空均将本机及仍带占位 ID 的远端瀑布流归一化为该真实 `trace_id`，再经 `merge_remote_waterfalls` 按 `span_id` 去重、按时间戳与因果序严格排序并汇总 `nodes_involved`。
- **`observability.mesh_dashboard`**：按 UTC 日期采集本机 `NodeResourceSnapshot`，全部花费与预算上限在定点微美元（`u64` / `1 USD = 1_000_000 micros`）内精确累计以消除浮点漂移，同时汇总活跃冷却槽位与工作负载（活跃线程、运行中 Worker、未关闭卡片数）。本机并发向已连接在线节点拉取单跳本地快照（入站 Mesh 固定单节点模式防递归），离线或超时节点标记 `online: false` 不阻塞返回，经 `aggregate_mesh_dashboard` 生成全网总花费与 `QuotaAlertSlot` 告警列表。

## 前端视图与验证入口

[@hitch/ui-core](../../../packages/ui-core/src/index.ts) 提供 [远程自升级面板](../../../packages/ui-core/src/Settings.tsx)、[Trace 瀑布流面板](../../../packages/ui-core/src/components/TraceWaterfallPanel.tsx) 与 [全网资源仪表盘](../../../packages/ui-core/src/components/ResourceDashboardPanel.tsx)，并保持前端零子进程与终端组件严格懒加载。

- 协议与安全整数契约：[M6 协议测试](../../../crates/hitchd-protocol/tests/m6.rs)
- 看门狗与可观测单元测试：[看门狗实测](../../../crates/hitchd-bin/tests/watchdog.rs)、[可观测实测](../../../crates/hitchd-bin/tests/observability.rs)
- 双节点跨网端到端测试：[M6 网关集成测试](../../../crates/hitchd-bin/tests/gateway/m6.rs)
