# 子系统设计索引

[架构蓝图](../../../ARCHITECTURE.md) 描述整体拓扑与协议设计。[架构不变量](../invariants.md) 记录现行依赖方向、状态归属和高危边界。

| 子系统 | 职责边界 | 设计与契约 |
| --- | --- | --- |
| [shared](../../../packages/shared/) | 跨包 Schema、协议类型与标识 | [共享契约](../../tickets/ticket-0.2-shared-schemas.md) |
| [seed](../../../packages/seed/) | 独立安全模式、工作树与 ACP 启动 | [自举门槛](../../../ROADMAP.md) |
| [core-assets](../../../packages/core-assets/) · [vault](../../../vault/) | 资产加载、密钥解析和配置编译 | [资产契约](../../tickets/ticket-2.1-core-assets.md) |
| [core-blackboard](../../../packages/core-blackboard/) | SQLite 持久化、迁移和黑板 MCP | [黑板契约](../../tickets/ticket-1.1-core-blackboard.md) |
| [core-drivers](../../../packages/core-drivers/) | ACP、终端回退、进程与工作树隔离 | [执行驱动](../../tickets/ticket-2.2-core-drivers.md) |
| [core-orchestrator](../../../packages/core-orchestrator/) · [main-agent](../../../packages/main-agent/) | 前者管理 Playbook 与审批，后者管理对话与记忆 | [编排](../../tickets/ticket-3.1-core-orchestrator.md) · [主 Agent](../../tickets/ticket-3.2-main-agent.md) |
| [daemon](../../../packages/daemon/) · [node-worker](../../../packages/node-worker/) | 中心调度与 HTTP/SSE 接入、远端执行 | [控制面](../../tickets/ticket-3.3-daemon.md) · [多节点](../../tickets/ticket-9.6-multinode-runtimes-and-herdr-bridge.md) |
| [cli](../../../apps/cli/) · [bot-bridge](../../../apps/bot-bridge/) | 命令行、TUI 与消息接入 | [客户端用法](../../../README.zh-CN.md) |
| [web](../../../apps/web/) · [desktop](../../../apps/desktop/) | Web 工作台、Windows 连接栏与 WebView2 宿主 | [产品](../../../apps/web/PRODUCT.md) · [设计](../../../apps/web/DESIGN.md) · [品牌](../../brand/BRAND_GUIDELINES.md) |
| [installer](../../../apps/installer/) · [打包脚本](../../../scripts/package.mjs) | 组件打包、安装、复用与升级 | [发布工作流](../../../.github/workflows/release.yml) |

改动接口、状态机、兼容性或失败语义时，同提交更新对应设计。纯内部重构无需改表，引用路径和符号即可。
