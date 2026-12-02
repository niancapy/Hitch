# AGENTS.md — Hitch 个人 Multiharness 工程宪法

本文件适用于所有参与 `hitch` 仓库开发的外部 Coding Agent（Claude Code、Codex 等）及后续自举阶段的内部小队 Agent。任何改动必须先通读本文件与 `ARCHITECTURE.md`。

## 1. 项目定位与核心原则

`Hitch` 是基于 `@earendil-works/pi-agent-core` 构建的个人 Multiharness（主 Agent 管日常与长期记忆 + ACP 异构小队协作 + Magpie 式资产管理 + 多设备调度）。

开发必须遵守以下三条第一性原则：
1. **极简优先，禁止过度设计：** 只实现当前 Ticket 明确要求的功能。严禁提前创建抽象工厂、依赖注入容器或未在任务单中声明的未来模块。
2. **契约与测试先行：** 任何公开接口、数据结构或状态流转逻辑都必须附带 `Vitest` 单元测试；未跑通 `pnpm verify` 禁止宣称任务完成。
3. **单一职责改动：** 单次任务原则上只改动 1~2 个相邻包，控制 Diff 规模与可读性（原则上不超过 500 行）。

## 2. 全局命名规范

- **代码仓库名：** `hitch`（npm Scope 统一为 `@hitch/*`）
- **资产仓库名：** `hitch-vault`（挂载于 `vault/`，独立私有 Git 管理）
- **CLI 主命令：** `hitch`
- **环境变量前缀：** `HITCH_*`
- **工作区隐藏目录：** `.hitch/`（存放双写镜像 `.hitch/artifacts/` 与编译产物）
- **内置黑板 MCP ID：** `_hitch_blackboard`
- **自开发分支前缀：** `hitch-dev/<taskId>`
- **默认服务端口：** `7420`（Prod）/ `7421`（Dev）

## 3. 技术栈与编码规范

- **语言与运行时：** TypeScript 5.x（`strict: true`），Node.js 22+ ESM（`"type": "module"`）。
- **包管理与构建：** `pnpm` Workspace + `tsup` + `Vitest`。
- **类型安全：** 禁止使用 `any`（除极少数底层 JSON-RPC 原始载荷解析，且必须立刻用 `zod` 校验收窄）。
- **错误处理：** 所有外部进程调用（Git、ACP 子进程、文件 IO）必须显式处理超时、非零退出码与资源清理（防止僵尸进程）。
- **依赖管控：** 严禁擅自安装重型框架或未在 Ticket 中明确允许的新 npm 依赖；若确实需要，必须先在回复中说明理由并等待人工批准。
- **密钥零入库：** 严禁在代码、测试或文档中写入任何真实 API Key、Token 或个人隐私路径；资产文件中一律使用 `secret://<name>` 占位引用。

## 4. Monorepo 单向依赖红线

严格执行自底向上单向依赖，禁止循环依赖或跨层反向引用：

- `@hitch/shared`（`packages/shared`，Layer 0）：仅可依赖 `zod` 与轻量工具库，禁止依赖任何内部包。
- `@hitch/seed`（`packages/seed`，独立逃生核）：仅可依赖 `@hitch/shared` 与 Pi Core 包，**严禁依赖任何 Layer 1~3 业务包**。
- Layer 1（`core-assets` / `core-blackboard` / `core-drivers`）：仅可依赖 `@hitch/shared`。
- Layer 2（`core-orchestrator` / `main-agent`）：仅可依赖 Layer 0~1。
- Layer 3（`daemon` / `node-worker`）：可依赖 Layer 0~2。
- Layer 4（`apps/*`）：仅可依赖 `@hitch/shared` 并通过 HTTP/WS 协议与 `daemon` 通信。

## 5. Protected Paths（只读保护路径）

以下路径属于系统安全核与逃生底座，**除非当前 Ticket 明确点名修改，否则禁止改动**：
- `AGENTS.md`（及指向它的 `CLAUDE.md` 软链）
- `scripts/promote.sh`
- `scripts/rollback.sh`
- `packages/seed/**`（自举阶段进入后锁死为保护区；Phase 0 外部施工期除外）
- 已合并的 SQLite 历史迁移文件（只允许新增编号迁移脚本，禁止修改或 `DROP` 已有迁移）

## 6. 测试与防“套娃污染”铁律

本仓库是构建 Agent Harness 的仓库，测试极易污染当前施工 Agent 的运行环境：
1. **临时目录隔离：** 涉及 Git Worktree、文件写入或生成 `CLAUDE.md` / `AGENTS.md` / `.claude/` / `.hitch/` 的测试，**必须**在 `os.tmpdir()` 动态创建随机临时目录并在 `afterEach` 中彻底删除，绝对禁止在仓库目录内写入测试夹具。
2. **零真实 Token 自动化测试：** `pnpm verify` 必须完全离线可重复执行。ACP 驱动与 Pi 工具测试必须通过本地 Mock 脚本或 Stub 完成，禁止在单测中发起真实外部模型 API 请求。
3. **验证门控：** 每次交付前必须运行并确认以下全部命令退出码为 0：
   ```bash
   pnpm verify
   ```

## 7. 工作流与交付规范

- 涉及代码修改时，默认在独立分支（`hitch-dev/<taskId>`）或独立 `git worktree` 中完成，绝不直接向 `main` 强推。
- 每次 Run 启动前将编译配置快照落盘至 `.runtime/snapshots/<compiled_config_hash>.json`，保证结果可复现、可回溯。
- 完成任务后，输出简明摘要：改动文件列表、新增/修改的测试覆盖点、`pnpm verify` 实测结果，以及任何遗留风险。
