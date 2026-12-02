请先阅读 `AGENTS.md` 和 `ARCHITECTURE.md`。

本次任务为 **Ticket 0.3：初始化 `packages/seed`（`@hitch/seed`）并实现 Git Worktree 隔离管理器**。

### 允许创建/修改的文件范围
- `packages/seed/package.json`
- `packages/seed/tsconfig.json`
- `packages/seed/src/worktree.ts`
- `packages/seed/test/worktree.test.ts`

### 具体实现要求
1. 初始化 `@hitch/seed`（ESM，依赖 `@hitch/shared`，配置 `typecheck`、`build`、`test` 脚本，并配置 `"bin": { "hitch": "./dist/main.js" }`）。
2. 在 `packages/seed/src/worktree.ts` 中实现并导出 `WorktreeManager`，所有 Git/命令执行必须使用 `execFile`（禁止拼接 shell 字符串）：
   - `createWorktree({ repoRoot, taskId, baseBranch = "main" })`：校验 `taskId` 仅含 `[a-zA-Z0-9_-]`，创建分支 `hitch-dev/${taskId}` 与隔离目录 `<repoRoot>/.runtime/worktrees/${taskId}`，返回 `{ taskId, branch, worktreePath }`。
   - `getWorktreeDiff(worktreePath, { baseBranch = "main", maxChars = 12000 })`：返回 `{ statusShort, diff, truncated, changedFiles }`（含未跟踪新文件）。
   - `runVerify(worktreePath, { command = "pnpm", args = ["verify"], timeoutMs = 180000 })`：统一返回 `{ ok, exitCode, durationMs, output }`（保留最后 4000 字符）。
   - `removeWorktree(repoRoot, taskId, { deleteBranch = false })`：安全卸载 Worktree 及可选删除分支。
3. **`packages/seed/test/worktree.test.ts`：** 必须在 `os.tmpdir()` 初始化真实临时 Git 仓库并在 `afterEach` 清理，覆盖非法 `taskId` 拦截、双 Worktree 并发隔离、Diff 截断与未跟踪文件、`runVerify` 成败与清理。

### 严格禁止（Out of Scope）
- 本次不要写 ACP 驱动、不要引入 Pi 包、不要写 `main.ts`。

### 验收标准（DoD）
- `pnpm verify` 与 `pnpm build` 全部通过，当前仓库不残留任何测试垃圾。
