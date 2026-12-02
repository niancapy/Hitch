请先阅读根目录的 `AGENTS.md` 和 `ARCHITECTURE.md`（重点核对第 5 节 SQLite DDL 与内置 `_hitch_blackboard` MCP 契约）。

本次任务为 **Ticket 1.1：实现 Layer 1 核心包 `packages/core-blackboard`（`@hitch/core-blackboard`）**。

### 允许创建/修改的文件范围
- `packages/core-blackboard/**`
- （禁止修改 `packages/seed/**`、`packages/shared/**`、`scripts/**` 或根配置文件）

### 依赖约束
- 内部依赖：仅允许依赖 `@hitch/shared`。
- 外部依赖：仅允许安装 `better-sqlite3`、`@types/better-sqlite3`、`@modelcontextprotocol/sdk` 与 `zod`；使用 Node.js 原生 `node:http` 承载 Streamable HTTP MCP。

### 具体实现要求
1. **目录结构：** `src/db.ts`、`src/migrations/001_init.sql`、`src/repositories/{task,run,artifact,approval,event}-repo.ts`、`src/blackboard-mcp.ts`、`src/index.ts`。
2. **SQLite 初始化与迁移（`src/db.ts`）：** 自动创建父目录；强制开启 `WAL`、`foreign_keys = ON`、`busy_timeout = 5000`；维护 `schema_migrations` 实现幂等迁移；严格对齐 `ARCHITECTURE.md` 第 5 节五张表与 4 个索引，确保 `tsup` 打包后 `dist/` 可独立读取迁移 SQL。
3. **五大 Repository DAO：** 所有入参/出参经 `@hitch/shared` Zod 校验与 `generateId()` 生成，UTC 毫秒时间戳：
   - `TaskRepo`：`create`、`getById`、`list`、`updateStatus`
   - `RunRepo`：`start`、`finish`、`listByTask`、`getById`
   - `ArtifactRepo`：`write`（同 `(task_id, kind)` 版本自增 +1、同步双写镜像至 `<worktree>/.hitch/artifacts/${kind}.md` 与 `${kind}-v${version}.md`）、`getById`、`listByTask`、`getLatestByKind`
   - `ApprovalRepo`：`createPending`、`listPending`、`getById`、`decide`（仅允许 `pending` 态决断）
   - `EventRepo`：`append`、`listAfterSeq({ afterSeq, taskId?, limit = 200 })`
   - 导出门面工厂 `createBlackboard(dbPath)`。
4. **内置 `_hitch_blackboard` MCP Server（`src/blackboard-mcp.ts`）：**
   - `startBlackboardMcpServer(blackboard, { host = "127.0.0.1", port = 0 })` 返回 `{ url, port, issueToken, revokeToken, close }`。
   - **作用域隔离鉴权：** `issueToken({ taskId, runId, roleId })` 签发一次性 Bearer Token，所有请求校验 `Authorization: Bearer <token>`（缺失/失效返回 `401`），严禁跨 `taskId` 越权读写。
   - 暴露 4 个工具：`blackboard_get_context`、`blackboard_read_artifact`、`blackboard_write_artifact`、`blackboard_signal_stage`。
5. **离线单元测试（`packages/core-blackboard/test/`）：** 全程在 `os.tmpdir()` 执行并在 `afterEach` 清理，覆盖 `db.test.ts`、`repositories.test.ts`、`blackboard-mcp.test.ts`（含 `401` 拦截、Planner/Coder 同任务跨进程交接、Task B 越权被拒、句柄干净关闭）。

### 验收标准（DoD）
- `pnpm verify` 与 `pnpm build` 全部通过，当前仓库无残留 `.sqlite` 或临时文件。
