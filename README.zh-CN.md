[English](./README.md) | [简体中文](./README.zh-CN.md)

# Hitch

Hitch 是基于 `@earendil-works/pi-agent-core` 设计的个人 Multiharness。按规划，主 Agent 将通过长期记忆保留跨会话偏好，并通过 Agent Client Protocol（ACP）将编码任务派给使用不同 CLI 的小队成员。角色、技能、提示词和 MCP 配置保存在 Git 资产库中。后续还将支持多设备调度，并以独立种子 Agent 配合蓝绿升级与回滚脚本，为自举开发保留恢复通道。

**当前处于 Phase 0，已完成 Ticket 0.1。** 仓库已具备工作区配置、示例资产和本地发布脚本。Agent 运行时和面向用户的命令仍待开发。

## 五层中心辐射架构规划

| 层级 | 职责 |
| --- | --- |
| 1 · 客户端 | CLI、Web 应用和即时通信桥接通过 HTTP 或 WebSocket 连接中心守护进程。 |
| 2 · 控制面 | Orchestrator 负责 Playbook 状态机与审批门控。Daemon 负责 WebSocket 游标同步与节点注册。 |
| 3 · 资产 | 编译器将资产库中的角色、技能和提示词转换为各 Agent 的原生配置。 |
| 4 · 执行 | ACP 驱动在隔离的 Git 工作树中启动 Agent，节点执行器在其他设备上运行任务。 |
| 5 · 状态与模型 | SQLite 黑板记录任务与交接产物，Magpie 负责模型路由。 |

## 仓库结构

- `docs/tickets/` 存放切片施工单。
- `vault/` 提供角色、提示词、技能和 MCP 注册表示例。
- `scripts/` 包含本地升级和回滚脚本。
- 根目录包含 pnpm 工作区、TypeScript 和 Vitest 配置。规划中的 `packages/` 将存放运行时组件，`apps/` 将存放客户端。

## 本地开发

准备 Node.js 22 或更高版本及 pnpm，在仓库根目录运行以下命令。

```sh
pnpm install
pnpm verify
pnpm build
```

`verify` 运行各工作区包已定义的类型检查与测试脚本，`build` 运行各包的构建脚本。Ticket 0.1 阶段尚无可检查或构建的业务包。

本地升级时，在工作区干净的 `main` 分支运行 `pnpm promote <branch>`。脚本先将当前提交标记为 `stable/last-good`，再合并目标分支并执行验证与构建。如果合并、验证或构建失败，脚本会恢复到该标签。`pnpm rollback` 会切换到 `main`，硬重置到该标签并重新构建，丢弃已跟踪文件的工作区改动。

## 路线图

| 阶段 | 交付目标 |
| --- | --- |
| 0 · 地基 | Ticket 0.1 已完成。共享 Schema、工作树管理、ACP 驱动和 Pi 种子 Agent 待开发。 |
| 1 · 规划中 | 以 SQLite 黑板和 MCP 工具支持跨 Agent 交接。 |
| 2 · 规划中 | 实现资产编译器，让编码与审查角色可切换 CLI 驱动。 |
| 3 · 规划中 | 实现主 Agent、守护进程及含人工审批的 Playbook。 |
| 4 · 规划中 | 提供 CLI、Web 看板与即时通信桥接。 |
| 5 · 规划中 | 支持远程节点调度，复盘失败任务以改进技能和提示词。 |

## 文档索引

- [系统架构、Schema 与 CLI 设计](./ARCHITECTURE.md)
- [里程碑与自举条件](./ROADMAP.md)
- [贡献者与 Agent 工程规范](./AGENTS.md)
- [切片施工单](./docs/tickets/)
