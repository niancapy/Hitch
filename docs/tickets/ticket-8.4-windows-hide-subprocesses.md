# Ticket 8.4：修复 Windows 后台子进程漏传 `windowsHide: true` 导致弹出空白控制台窗口

请先阅读根目录的 `AGENTS.md`、`ARCHITECTURE.md` 以及 `docs/tickets/ticket-8.1-acp-autodetect-contract.md`。

本次任务为 **Ticket 8.4：修复 Windows 后台子进程漏传 `windowsHide: true` 导致弹出 `windows-job.exe` 空白控制台窗口**。

### 允许创建/修改的文件范围
- `docs/tickets/ticket-8.4-windows-hide-subprocesses.md`
- `packages/core-drivers/src/acp-driver.ts`
- `packages/core-drivers/src/pty-fallback-driver.ts`
- `packages/core-drivers/test/**`
- `apps/cli/src/service.ts`
- `apps/cli/test/**`（若需补充 CLI 服务启动参数单测）

### 依赖与保护区约束
- 严禁安装任何新增 npm 依赖。
- 严禁修改 `packages/seed/**`、`packages/core-drivers/windows/Job.cs` 或任何 Protected Paths。
- 保持 `apps/cli`（Layer 4）与 `@hitch/core-drivers`（Layer 1）零跨层反向引用。

### 具体实现要求
1. **`AcpSessionDriver` 隐藏控制台窗口（`packages/core-drivers/src/acp-driver.ts`）：**
   - 在 `start()` 调用 `spawn(group.command, group.args, ...)` 的配置对象中显式补齐 `windowsHide: true`，保留现有的 `shell: false`、`detached: process.platform !== 'win32'`、`stdio: 'pipe'`、`argv0` 与 `windowsVerbatimArguments` 传递逻辑不变。
2. **`PtyFallbackDriver` 隐藏控制台窗口（`packages/core-drivers/src/pty-fallback-driver.ts`）：**
   - 在 `run()` 调用 `spawn(group.command, group.args, ...)` 的配置对象中显式补齐 `windowsHide: true`，保留现有参数与进程组清理逻辑不变。
3. **后台常驻 Daemon 启动隐藏窗口（`apps/cli/src/service.ts`）：**
   - 在 `lockedService()` 拉起后台 Daemon `spawn(process.execPath, [join(root, 'packages/daemon/dist/cli.js')], ...)` 的选项中显式补齐 `windowsHide: true`，避免 Windows 下 `detached: true` 为后台 `node.exe` 分配独立控制台窗口。
4. **跨平台离线防回归单测：**
   - 在 `packages/core-drivers/test/` 新增或扩展 Vitest 用例（如通过 `vi.mock('node:child_process', ...)` 包装真实 `spawn`），在任意宿主平台（Linux/macOS/Windows）下断言 `AcpSessionDriver.start()` 与 `PtyFallbackDriver.run()` 调用 `spawn` 时均传入了 `windowsHide: true`。
   - 若新增 `apps/cli` 单测，断言 `service('start', ...)` 调用 `spawn` 时包含 `detached: true` 与 `windowsHide: true`，测试目录必须在 `os.tmpdir()` 创建并在 `afterEach` 彻底清理。

### 严格禁止（Out of Scope）
- 本次不修改 `Job.cs`、不改变 `processGroup` 的命令行拼接契约、不触碰 ACP JSON-RPC 协议帧逻辑。

### 验收标准（DoD）
- `NODE_USE_ENV_PROXY=0 pnpm verify && pnpm build` 全部通过，测试结束后零残留子进程与未关闭句柄。