# Hitch v2 工程入口

Hitch 是跨设备 Agent 工作台。Rust 守护进程 `hitchd` 管理本机执行与对等网，TypeScript 提供 Web 和桌面交互。先读 [架构概览](ARCHITECTURE.md)。

## 环境与验证

- Rust 1.85+（edition 2024），Node.js ≥26，pnpm 12.30.1。根目录执行 `pnpm install --frozen-lockfile`。测试使用隔离目录和本地替身。
- 提交前实跑 `pnpm verify`，逐项门禁如下。保留首次失败、退出码和未覆盖场景，红灯不得宣称通过。
  - `cargo check --workspace --tests`
  - `cargo test --workspace`
  - `cargo clippy --workspace -- -D warnings`
  - `pnpm -r typecheck`
  - `node scripts/rule-index.mjs check`
- 协议改动定向跑 `cargo test -p hitchd-protocol` 与 `pnpm --filter @hitch/protocol typecheck`。按测试规范更新生成文件，严禁手改。
- `docs/rules` 和 `docs/architecture` 中的路径规则用 YAML 头 `title`、`paths`。改动后执行 `node scripts/rule-index.mjs write` 并复查索引。

## 约束金字塔（从高到低）

1. **0-Token 硬检查优先**。能用类型、lint、脚本或回归测试拦截的错误交给门禁。
2. **核心规范**。本文件和 [架构不变量](docs/architecture/invariants.md) 保留机器难以裁决的目标、护栏与边界。
3. **临时错题**。[LESSONS.md](LESSONS.md) 缓冲重复失误，跨日期 Seen ≥ 3× 或 P0 按 no-prose 下沉后立即删除原文。

## 施工纪律

- 先检查 `git status`，扫 [LESSONS.md](LESSONS.md) 活跃条目和架构不变量，运行 `node scripts/rule-index.mjs for <路径…>` 并查阅命中规则。
- 实证优先。陌生 API、外部依赖或大改动先核对当前源码、官方文档或最小复现。只做当前工单，复用已有机制，优先简化根因。数据、鉴权、并发、外部协议从严。
- 注释只简述外部约束或历史原因（Why），禁止复述代码行为（What）。文件名即规则，`*.test.*` 须遵守[测试规范](docs/rules/test-standards.md)。
- 常规开发分支和实现 Worker 对 `AGENTS.md`、`docs/architecture/invariants.md`、`LESSONS.md` 只读。候选错题附证据随方案或汇报交主控收口。
- 保留未提交改动。未经授权禁止推送、合并、发布或打标签。v2 开发禁止移动 `main`。
- 凭证、私钥、敏感路径和真实个人数据禁止入库或进入日志。禁止跳过测试、弱化断言和特判过关。
- 接口、数据、状态机、边界、兼容性或失败语义变动同提交更新设计与回归测试。
- 公开 API、Schema 或新依赖超出授权，需求有高代价歧义，或连续两轮未定位同一错误时，先向负责人确认。

## 六条架构红线

1. TypeScript 仅投影状态与采集交互，严禁启动子进程、操作 Git、SSH、SQLite、解析 SSH 配置或实现业务状态机。Rust 严禁直连 LLM HTTP 网关，推理统一走 `hitchd-acp::AcpEndpoint`，两种 Pi 使用 `pi --mode rpc`。
2. **双轨物理隔离：控制自治面零 PTY vs 交互终端面独立收敛**：
   - **控制与自治轨道（`crates/hitchd-acp`、`crates/hitchd-orchestrator`）严禁引入任何 PTY 依赖**：所有 Chat 模式会话、主控常驻 Bot、看板自动派单（`worker_spawn`）、结构化权限审批与上下文防火墙必须 100% 保持纯 JSON-RPC 2.0 / JSONL 通信，严禁通过伪终端屏幕抓取（Screen Scraping）解析模型输出。
   - **交互终端与 TUI 轨道（严格限定在 `crates/hitchd-pty` 与 `packages/ui-terminal`）**：人类打开的工程/远程机器原生 Shell 终端，以及用户显式选择以「终端形式（Terminal / TUI 模式）」打开的交互式 Worker，统一且仅允许在 `crates/hitchd-pty`（后端）与 `packages/ui-terminal`（前端 `@xterm/xterm`）内实现。
   - **存储与通道隔离**：PTY 原始字节流仅驻留 `hitchd-pty` 的内存有界环形缓冲区（`PtyRingBuffer`）并通过二进制流帧传输，严禁将高频 ANSI 终端流逐帧写入 SQLite `thread_events` 表。
   - **Windows ConPTY 零黑框铁律**：`hitchd-pty` 在 Windows 下创建伪终端必须保持无可见控制台窗口、绑定独立 `JobObject (KILL_ON_JOB_CLOSE)`，并在 `spawn_blocking` 中按序释放 `PseudoConsole` 句柄以防死锁。
3. 每台设备枚举与实例化引擎前执行 `NodeAgentRegistry::ensure_enabled`，禁用槽位禁止进入 `worker_catalog`。`BuiltinPi` 固定使用 `HITCH_HOME/runtimes/pi/agent-dir`。`SystemPi` 继承本机环境，用 `--no-session` 和 `PI_CODING_AGENT_DIR` 指向 `HITCH_HOME/runtimes/pi/system-mirror/` 下的会话副本，退出清理，严禁写 `~/.pi/agent`。两者仅通过 `--extension hitchd-guard.ts` 注入权限钩子。
4. 本地与远程 `node.local.toml` 更新均由目标节点核对 `expected_revision`，递增版本，同目录临时文件 `fsync + rename` 后热更新注册表。活跃 Worker 继续运行。
5. 所有子进程含 Git、SSH、ACP 统一走 `ManagedChild`。Unix 独立进程组并用 `killpg` 回收。Windows 使用 `CREATE_NO_WINDOW (0x0800_0000)` 与 `JobObject`，仅显式标记的真机 GUI 调试可显示窗口。
6. 拒绝工具并继续当前轮次时选择 `reject_once`，返回 `{ outcome: "selected", optionId }`，禁止返回 `cancelled`。最大编排深度 2，子 Worker 物理剥夺 `worker-mcp` 和 `board-mcp`。

## Orca 协作

1. 主控 Antigravity 实证后裁决（Adopt / Adapt / Reject / Ask），冻结接口、分配互不重叠的文件范围，必要时按[方案模板](docs/plans/TEMPLATE.md)落盘。
2. Codex Worker 在独立 worktree 施工，交付改动前后差异、实跑结果、残余风险与系统性踩坑证据。
3. 跨模块或高风险改动合入前，由独立 Review Worker 在干净上下文按 [REVIEW.md](REVIEW.md) 盲审 P0/P1 并检查 AI Slop。
4. 每轮修复或阶段合入收口由主控执行 [compound-lessons](.agents/skills/compound-lessons/SKILL.md)，统一更新经验并收紧门禁。

## 按需查阅

- [Orca 协作契约](docs/rules/orca-orchestration.md) · [规则索引](docs/rules/INDEX.json) · [测试规范](docs/rules/test-standards.md)
- 阶段复盘或发现构建变慢、测试不稳、代码冗余、性能退化时，主控按 [repo-hygiene](.agents/skills/repo-hygiene/SKILL.md) 选择单一模式。
- [架构不变量](docs/architecture/invariants.md) · [子系统索引](docs/architecture/subsystems/README.md) · [单机配置示例](docs/examples/node.local.example.toml)
- 运行态根目录 `~/.hitch/`，可由 `HITCH_HOME` 覆盖。默认端口 `9400`，配对链接 `hitch://pair?...`。
