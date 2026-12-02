请先阅读 `AGENTS.md` 和 `ARCHITECTURE.md`。

本次任务为 **Ticket 0.5：接入 Pi Core 完成 `Hitch` Stage 0 种子主 Agent 与终端交互闭环**。

### 允许创建/修改的文件范围
- `packages/seed/package.json`
- `packages/seed/src/tools.ts`
- `packages/seed/src/main.ts`
- `packages/seed/test/smoke.test.ts`
- `.env.example`

### 具体实现要求
1. **依赖接入：** 在 `packages/seed/package.json` 中安装 `@earendil-works/pi-agent-core` 与 `@earendil-works/pi-ai`（先核对真实导出 API 再对接，禁止臆造方法名）。
2. **环境变量（`.env.example`）：** 统一 `HITCH_*` 前缀：`HITCH_MODEL_BASE_URL`、`HITCH_MODEL_API_KEY`、`HITCH_MODEL_ID`、`HITCH_DEFAULT_ACP_PRESET`、`HITCH_VAULT_DIR`、`HITCH_RUNTIME_DIR`、`HITCH_PORT`。
3. **`packages/seed/src/tools.ts`：** 实现并导出 5 个最小工具：`memory_read`、`memory_write`、`dispatch_coder`（分支 `hitch-dev/<taskId>`）、`verify_worktree`、`inspect_diff`（自动检测 `AGENTS.md` Protected Paths 并输出 `touchedProtectedPaths` 告警）。
4. **`packages/seed/src/main.ts`：** 顶部加 `#!/usr/bin/env node`，搭建极简终端 REPL（`/exit`、`/reset`、`/preset <name>`、流式打印、终端 `y/n` 权限确认），启动时加载 `<vaultDir>/memory/profile.md`。
5. **`packages/seed/test/smoke.test.ts`：** 离线端到端测试 5 个工具注册、记忆读写与路径穿越拦截，以及注入 `mock-acp-agent.mjs` 跑通 `dispatch_coder` → `inspect_diff` → `verify_worktree` → Protected Paths 告警。

### 严格禁止（Out of Scope）
- 不要实现 SQLite、Web 服务、Playbook 状态机或 IM 机器人；不要修改 `scripts/`。

### 验收标准（DoD）
- `pnpm verify` 与 `pnpm build` 全部通过，`packages/seed/dist/main.js` 可直接运行。
