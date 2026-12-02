请先阅读 `AGENTS.md` 和 `ARCHITECTURE.md`。

本次任务为 **Ticket 0.4：在 `@hitch/seed` 中实现通用 ACP (JSON-RPC 2.0) Stdio 驱动**。

### 允许创建/修改的文件范围
- `packages/seed/package.json`（仅当确实需要微调依赖时）
- `packages/seed/src/acp-driver.ts`
- `packages/seed/test/acp-driver.test.ts`
- `packages/seed/test/fixtures/mock-acp-agent.mjs`

### 具体实现要求
1. 在 `packages/seed/src/acp-driver.ts` 实现轻量通用 ACP Stdio 客户端 `AcpSessionDriver`（换行分隔 JSON-RPC 2.0 over stdin/stdout）：
   - 导出默认 `ACP_PRESETS`（至少含 `claude-code`、`codex`、`dsh`（`dsh --profile acp`）三个预设，支持外部传入自定义 `AcpPreset`）。
   - 完整实现 `start()`、`createSession({ cwd, mcpServers = [] })`、`prompt(text, handlers)`（流式 `session/update` 回调 + 反向 `session/request_permission` 拦截回调并按 JSON-RPC `id` 回包）、`close()`（优雅关闭 + 超时强杀防僵尸进程）。
   - 支持单轮 `timeoutMs` 超时保护与 `AbortSignal` 取消。
2. **零真实 Token 自动化测试：** 编写约 60 行 `mock-acp-agent.mjs` 模拟合规 ACP 服务端，在 `acp-driver.test.ts` 覆盖流式+权限允许、权限拒绝分支、异常退出与超时保护。

### 严格禁止（Out of Scope）
- 禁止在测试中调用真实外部模型或本地 CLI；本次不要写 `main.ts` 或 `tools.ts`。

### 验收标准（DoD）
- `pnpm verify` 与 `pnpm build` 全部通过，测试进程无挂起句柄。
