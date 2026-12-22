# Hitch 工程入口

Hitch 是基于 `@earendil-works/pi-agent-core` 的个人 Multiharness，主 Agent 管理日常与长期记忆，ACP 小队跨设备协作，共用角色、技能与 MCP 资产。

技术栈为 TypeScript 5.9 ESM、Node >=22、pnpm Monorepo、tsup、Vitest、SQLite WAL 和 .NET 10 WinForms + WebView2。

## 工作流

1. 外部 Agent 和 Hitch 小队改动前先看 `git status`，通读本文件与 [ARCHITECTURE.md](ARCHITECTURE.md)，扫一遍 `LESSONS.md` 活跃条目。
2. 从仓库根目录运行 `node scripts/rule-index.mjs for <路径…>`，按提示查阅规则。跨模块或高风险改动先对齐方案、影响范围和回归方式。
3. 在独立分支 `hitch-dev/<taskId>` 或独立 Git worktree 中开发，保留未提交改动。未授权禁止推送、合并或发布，严禁强推 `main`。
4. 接口、模块边界、数据结构、状态机、兼容性或失败语义有变时，同提交更新对应设计。高风险或大改动提交前另起干净上下文按 [REVIEW.md](REVIEW.md) 独立审阅。
5. 交付列出改动文件、行为前后差异、测试覆盖、实跑结果与遗留风险。同一问题再犯记入 `LESSONS.md`，不同日期累计 3 次或 P0 事故优先转为自动检查或架构不变量。

## 工程克制

- 只实现当前 Ticket。复杂度过高时先说明更简单的方案与取舍，优先复用已有机制，简化根因，避免预建工厂、容器和未来模块。
- 单次改动聚焦一个职责，原则上限 1–2 个相邻包、500 行以内。数据、鉴权、并发和外部协议从严。
- 公开接口、数据结构、状态流转先写 Vitest 单测。禁止跳过用例、弱化断言或用特判制造通过。
- Git、ACP 子进程和文件 I/O 显式处理超时、失败与资源清理，检查进程退出码，保留错误根因。

## 硬红线

- 遵守[单向依赖和状态归属](docs/architecture/invariants.md)。每次 Run 启动前落盘脱敏配置快照并记录哈希。
- 当前 Ticket 未点名时，`AGENTS.md`、`CLAUDE.md`、`scripts/promote.sh`、`scripts/rollback.sh` 和 `packages/seed/**` 只读。已合并 SQLite 迁移禁止修改或 `DROP`，只追加编号迁移。
- 引入重型框架或 Ticket 未明确允许的新 npm 依赖，须先说明理由并等待人工批准。
- 真实密钥、Token、私钥、个人隐私路径和敏感数据严禁写入代码、测试、文档或日志。资产只用 `secret://<name>` 引用凭证。

## 验证命令

从仓库根目录执行，将 `<pkg>` 换成完整包名，`<file>` 换成包内相对路径。含 `&&` 的命令可用 PowerShell 7。

- 交付前实跑全量检查 `pnpm verify`，退出码非零不得宣称完成。保留首次失败和未验证项。
- Windows 并发抖动时用 [CI](.github/workflows/release.yml) 串行复核 `pnpm typecheck && pnpm --workspace-concurrency=1 -r --if-present test -- --maxWorkers=1 --testTimeout=30000`。
- 改动包的类型检查 `pnpm --filter "<pkg>^..." build && pnpm --filter "<pkg>" typecheck`。
- 定向单测 `pnpm --filter <pkg> test -- <file>`。本机 pnpm 12 会将 `--` 传给 Vitest，导致运行整包。要精确选文件，使用 `pnpm --filter @hitch/web test test/views.test.tsx`。
- 桌面壳构建 `dotnet build apps/desktop/Hitch.csproj -c Release`。
- 规则索引检查 `node scripts/rule-index.mjs check`。更改规则头或 Windows 检出将索引转为 CRLF 时，运行 `node scripts/rule-index.mjs write` 恢复 LF 后再检查。

## 按需查阅

- [规则索引](docs/rules/rule-index.md) · [子系统设计与目录](docs/architecture/subsystems/README.md) · [架构不变量](docs/architecture/invariants.md)
- [测试准入、离线运行与临时目录隔离](docs/rules/test-standards.md) · [审阅标准](REVIEW.md)
