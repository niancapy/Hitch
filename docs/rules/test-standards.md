# Hitch 测试规范

> **读取时机**：新增或修改测试、夹具、测试配置或验证流程前
> **适用路径**：`**/test/**`、`**/*.test.*`、`vitest.config.ts`、`apps/installer/test.mjs`、`apps/installer/test-linux.sh`、`.github/workflows/release.yml`

## 准入

公开接口、数据结构与状态流转先写 Vitest 单测。在能证明行为的最低成本层验证，**仅撤回业务改动时，新增用例必须立即因目标断言失败**。记录失败原因与修复后结果，保留其他人的工作区改动。

- 用固定输入和独立写明的预期值，禁止调用生产逻辑反推预期。
- 断言具体结果或错误原因。仅判非空、`toBeDefined()`、无条件 `toThrow()` 或只检查 Mock 调用均不足以证明行为。
- Mock 只替代外部边界，禁止重写被测逻辑、给生产代码开后门或绕过分支。
- 性能回归统计确定性操作次数，时间行为用假时钟，禁止以墙钟耗时作断言。

## 防止污染施工环境

- 涉及 Git worktree、写文件或生成 `AGENTS.md`、`CLAUDE.md`、`.claude/`、`.hitch/` 的测试，必须在 `os.tmpdir()` 下动态创建随机目录。禁止在仓库中写入测试夹具。
- 在 `afterEach` 中关闭进程、服务和数据库，移除临时工作树并彻底删除临时目录。失败路径也要清理。
- `pnpm verify` 必须完全离线、可重复、零真实 Token。ACP 驱动与 Pi 工具只用本地 Mock 脚本或 Stub，单测禁止请求外部模型 API。

## 验证

先从仓库根目录定向跑用例，例如 `pnpm --filter @hitch/web test test/views.test.tsx`。核对输出中的文件名和数量。交付前跑 `pnpm verify`，记录退出码、失败和跳过项。禁止新增跳过、弱化断言或用特判绕过失败。

[发布 CI](../../.github/workflows/release.yml) 使用 Node.js 26.15.1、pnpm 12.30.1 和冻结锁文件。pnpm 12 直接传递 Vitest 参数，多一个 `--` 会导致限流与超时选项失效。Windows 在 PowerShell 7 中运行以下命令，Linux 将超时改为 15000。并发抖动时待其他构建结束后将包并发降至 1 复核，保留首次失败记录。

```powershell
pnpm typecheck && pnpm --workspace-concurrency=2 -r --if-present test --maxWorkers=1 --testTimeout=30000
```

同一任务完成工作区验证后，CI 复用依赖构建，只补建 Daemon 和 Web，再运行 `node scripts/package.mjs win32` 或 `node scripts/package.mjs linux`。本地独立打包使用 `pnpm package:win` 或 `pnpm package:linux`。Linux 打包后执行 `sh apps/installer/test-linux.sh`，覆盖缺库、旧版 Node.js 拒绝复用、服务保留与回滚。
