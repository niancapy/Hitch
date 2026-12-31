# Hitch v2 工程入口
<!-- keel-template: v2.0 -->

Hitch 是跨设备 Agent 工作台，见[架构概览](ARCHITECTURE.md)。

## 环境与验证

- Rust 1.85+（edition 2024），Node.js ≥26，pnpm 12.30.1。根目录执行 `pnpm install --frozen-lockfile`。测试使用隔离目录和本地替身。
- 纯前端本地跑 `pnpm verify:web`，不编译 Rust。Rust 改动对受影响的 crate 跑 `cargo check -p <crate>` 和 `cargo test -p <crate>`。
- 全仓 `pnpm verify` 各项（含 Clippy）与 Linux、Windows、macOS 校验优先交给 GitHub Actions PR CI。合入 `main` 前须由负责人确认。
- 保留首次失败、退出码和未覆盖场景，红灯不得宣称通过。
- 协议改动定向跑 `cargo test -p hitchd-protocol` 与 `pnpm --filter @hitch/protocol typecheck`。按测试规范更新生成文件，严禁手改。
- `docs/rules` 和 `docs/architecture/subsystems` 中的路径规则用 YAML 头 `title`、`paths` 或 `applies_to`。改动后执行 `node scripts/rule-index.mjs write` 并复查索引。

## 约束优先级

1. 优先用类型、lint、脚本或回归测试拦截。
2. 其余遵守本文件和[架构不变量](docs/architecture/invariants.md)。
3. **临时错题**。[LESSONS.md](LESSONS.md) 缓冲重复失误，跨日期 Seen ≥ 3× 或 P0 按 no-prose 下沉后立即删除原文。

## 施工纪律

- 先检查 `git status`，扫 [LESSONS.md](LESSONS.md) 活跃条目和架构不变量，运行 `node scripts/rule-index.mjs for <路径…>` 并查阅命中规则。复查变更用 `node scripts/rule-index.mjs for --diff`。
- 实证优先。陌生 API、外部依赖或大改动先核对当前源码、官方文档或最小复现。只做当前工单，复用已有机制，优先简化根因。数据、鉴权、并发、外部协议从严。
- 注释只简述外部约束或历史原因（Why），禁止复述代码行为（What）。文件名即规则，`*.test.*` 须遵守[测试规范](docs/rules/test-standards.md)。
- 常规开发分支和实现 Worker 对 `AGENTS.md`、`docs/architecture/invariants.md`、`LESSONS.md` 只读。候选错题附证据随方案或汇报交主控收口。
- 保留未提交改动。未经授权禁止推送、合并、发布或打标签。v2 开发禁止移动 `main`。
- 凭证、私钥、敏感路径和真实个人数据禁止入库或进入日志。禁止跳过测试、弱化断言和特判过关。
- 接口、数据、状态机、边界、兼容性或失败语义变动同提交更新设计与回归测试。
- 公开 API、Schema 或新依赖超出授权，需求有高代价歧义，或连续两轮未定位同一错误时，先向负责人确认。

## 六条架构红线

详见[架构不变量](docs/architecture/invariants.md)，适用于全部子系统。

1. TS 只投影与交互，Rust 推理只经 AcpEndpoint。
2. 控制与自治面零 PTY，人工终端仅限 hitchd-pty 与 ui-terminal。
3. 引擎枚举与实例化先 ensure_enabled，隔离两种 Pi 目录与权限钩子。
4. 节点配置由目标节点校验版本、原子落盘后热更新。
5. 托管进程统一 ManagedChild，整树回收，Windows 默认无窗口。
6. 拒绝并继续用 reject_once，编排深度 ≤ 2，子 Worker 禁用编排 MCP。

## Orca 协作

- 先按 [task-dispatch](.agents/skills/task-dispatch/SKILL.md) 分级，遵守 [Orca 协作契约](docs/rules/orca-orchestration.md)。主控 Antigravity 实证裁决、冻结接口、划分文件，必要时写[方案](docs/plans/TEMPLATE.md)。
- Codex Worker 在独立 worktree 交付差异、验证、风险与踩坑证据。跨模块或高风险合入前由独立 Worker 按 [REVIEW.md](REVIEW.md) 盲审 P0/P1 与 AI Slop。
- 每轮修复或阶段收口由主控执行 [compound-lessons](.agents/skills/compound-lessons/SKILL.md)。

## 按需查阅

- 阶段复盘或发现构建变慢、测试不稳、代码冗余、性能退化时，主控按 [repo-hygiene](.agents/skills/repo-hygiene/SKILL.md) 选择单一模式。
- [架构不变量](docs/architecture/invariants.md) · [子系统索引](docs/architecture/subsystems/README.md) · [单机配置示例](docs/examples/node.local.example.toml)
- 运行态根目录 `~/.hitch/`，可由 `HITCH_HOME` 覆盖。默认端口 `9400`，配对链接 `hitch://pair?...`。
