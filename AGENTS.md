# Hitch 工程入口

Hitch 是基于 `@earendil-works/pi-agent-core` 的个人 Multiharness，主 Agent 管理日常与长期记忆，ACP 小队跨设备协作，共用角色、技能与 MCP 资产。

技术栈为 TypeScript 5.9 ESM、Node >=26.0.0、`pnpm@12.30.1` Monorepo、tsup、Vitest、SQLite WAL 和 .NET 10 WinForms + WebView2。

## 工作流

1. 外部 Agent 和 Hitch 小队改动前先看 `git status`，通读本文件与 [ARCHITECTURE.md](ARCHITECTURE.md)，扫一遍 `LESSONS.md` 活跃条目。
2. 从仓库根目录运行 `node scripts/rule-index.mjs for <路径…>`，按提示查阅规则。跨模块或高风险改动先对齐方案、影响范围和回归方式。
3. 在独立分支 `hitch-dev/<taskId>` 或独立 Git worktree 中开发，保留未提交改动。未授权禁止推送、合并或发布，严禁强推 `main`。
4. 接口、模块边界、数据结构、状态机、兼容性或失败语义有变时，同提交更新对应设计。
5. 高风险或大改动提交前、跨模块或高风险改动合入 `main` 前，必须由独立的干净上下文按 [REVIEW.md](REVIEW.md) 做 P0/P1 审阅。
6. 交付列出改动文件、行为前后差异、测试覆盖、实跑结果与遗留风险。多分支或多 Worker 并行时，各实现分支在交付汇报中附系统性踩坑证据，不直接修改 `LESSONS.md`。
7. 每轮修复或阶段合入收口时，负责人执行 `compound-lessons`，将本轮系统性踩坑统一记入 `LESSONS.md`（同一问题再犯时收录）。不同日期累计 `Seen ≥ 3×` 或发生 P0 事故时，优先固化为自动检查或单测，无法自动检查的写入 `docs/architecture/invariants.md`。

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

## 环境与验证

从仓库根目录执行，将 `<pkg>` 换成完整包名，`<file>` 换成包内相对路径。含 `&&` 的命令可用 PowerShell 7。门禁成熟后同步收紧临时或宽容的验证命令。

- 交付前实跑全量检查 `pnpm verify`，退出码非零不得宣称完成。保留首次失败和未验证项。
- Windows 按 [CI](.github/workflows/release.yml) 验证 `pnpm typecheck && pnpm --workspace-concurrency=2 -r --if-present test --maxWorkers=1 --testTimeout=30000`。并发抖动时等其他构建结束，将包并发降至 1 复核。
- 改动包的类型检查 `pnpm --filter "<pkg>^..." build && pnpm --filter "<pkg>" typecheck`。
- 定向单测 `pnpm --filter <pkg> test <file>`，例如 `pnpm --filter @hitch/web test test/views.test.tsx`。pnpm 12 会将额外的 `--` 传给 Vitest，导致运行整包。
- 桌面壳构建 `dotnet build apps/desktop/Hitch.csproj -c Release`。
- 规则索引检查 `node scripts/rule-index.mjs check`。更改规则头或 Windows 检出将索引转为 CRLF 时，运行 `node scripts/rule-index.mjs write` 恢复 LF 后再检查。

## 按需查阅

- [规则索引](docs/rules/rule-index.md) · [子系统设计与目录](docs/architecture/subsystems/README.md) · [架构不变量](docs/architecture/invariants.md)
- [测试准入、离线运行与临时目录隔离](docs/rules/test-standards.md) · [审阅标准](REVIEW.md)
- 错题复盘与收紧：.agents/skills/compound-lessons/SKILL.md
