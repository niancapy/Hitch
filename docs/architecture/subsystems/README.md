---
title: Hitch 子系统索引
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
  - "ARCHITECTURE.md"
---

# Hitch 子系统索引

先读[架构不变量](../invariants.md)。新增子系统时填写 YAML 头，使用 `title` 和 `applies_to`（或 `paths`）路由，`summary` 供人阅读。运行 `node scripts/rule-index.mjs write` 后按代表路径核对命中。

> **读取时机**：定位职责、调整模块边界或派发跨包任务前

[M1 内核与引擎接入](m1-kernel-acp.md) 记录协议、存储、七类引擎与 CLI 的实现边界和验收入口。

[M2 网关、工作区与客户端](m2-gateway-workspace-surfaces.md) 记录事件续订、Git 快照、Diff 批注和桌面通知的实现边界与验收入口。

[EXT-01 交互终端与双轨执行](ext01-terminal-and-dual-mode.md) 记录人工启动选项、终端生命周期、二进制续传和独立 PTY Diff。

[M3 对等网络、SSH 与远程终端](m3-mesh-ssh-remote.md) 记录身份互信、一跳中继、SSH 自举、增量同步与跨设备设置。

[M4 Worker 编排、配额与交接](m4-orchestrator.md) 记录设备目录、用量结算、跨节点执行与续推。

[M5 跨机多挂载点、看板门禁、常驻 Bot 与接管工作台](m5-board-bots-takeover.md) 记录 Fencing 锁、Board DAG 门禁与熔断、常驻 Bot L0/L1/L2、能力令牌双重围栏、换帅、`board-mcp` 与四大薄工作台。

[M6 自愈热升级看门狗、全链路 Trace 与全网资源仪表盘](m6-watchdog-observability.md) 记录 A/B 双槽看门狗切槽回滚、跨节点 Trace 瀑布流与定点微美元资源聚合。

[v2.2 Lody 韧性、队列与心智版本控制](lody-resilience-queue.md) 记录冻结配置可编辑线程队列、至多一次中断续跑、ACP 能力缓存反降级与内存环境指纹、Bot 心智自动 Git 历史、会话期冻结与只读隔离。

[v2.3 Alma ACP 调度](alma-acp-scheduling.md) 记录热会话回收、重放与压缩、取消和后台轮次收口、工具结算与静默通知。

| 子系统与入口 | 职责 | 约束 |
| --- | --- | --- |
| [hitchd-protocol](../../../crates/hitchd-protocol/src/lib.rs) | 领域模型、JSON-RPC 方法、TS 导出 | [导出验证](../../rules/test-standards.md) |
| [hitchd-storage](../../../crates/hitchd-storage/src/lib.rs) | WAL、单实例锁、事件流与脱敏 | [状态归属](../invariants.md) |
| [hitchd-acp](../../../crates/hitchd-acp/src/lib.rs) | 进程树、引擎开关、探针、Pi 与 ACP | [单机设置](../../examples/node.local.example.toml) |
| [hitchd-pty](../../../crates/hitchd-pty/src/lib.rs) | 交互 Shell、TUI 会话与字节回放 | [双轨隔离](../invariants.md) |
| [hitchd-workspace](../../../crates/hitchd-workspace/src/lib.rs) | 挂载、租约、快照与 Diff | [工作区契约](../../../crates/hitchd-protocol/src/workspace.rs) |
| [hitchd-mesh](../../../crates/hitchd-mesh/src/lib.rs) | 互信、SSH 自举、路由与增量同步 | [主机契约](../../../crates/hitchd-protocol/src/node.rs) |
| [hitchd-orchestrator](../../../crates/hitchd-orchestrator/src/lib.rs) | Worker 调度、配额和交接 | [编排契约](../../../crates/hitchd-protocol/src/orchestration.rs) |
| [hitchd-bin](../../../crates/hitchd-bin/src/main.rs) | CLI、服务入口和升级 | [架构](../../../ARCHITECTURE.md) |
| [@hitch/protocol](../../../packages/protocol/src/index.ts) | 生成类型与客户端接口 | [RPC 方法表](../../../crates/hitchd-protocol/src/rpc.rs) |
| [@hitch/ui-core](../../../packages/ui-core/src/index.ts) | 共享状态投影与交互 | [依赖边界](../invariants.md) |
| [@hitch/ui-terminal](../../../packages/ui-terminal/src/index.ts) | 终端交互与 xterm 渲染 | [终端契约](../../../crates/hitchd-protocol/src/pty_and_surface.rs) |
| [@hitch/web](../../../packages/web/src/index.ts) | 浏览器与移动 PWA | [依赖边界](../invariants.md) |
| [@hitch/desktop](../../../packages/desktop/src/index.ts) | 桌面交互与原生通知 | [依赖边界](../invariants.md) |

接口、状态机、兼容性或失败语义改动同提交更新对应设计。入口只链接源码与契约。
