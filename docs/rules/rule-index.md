# 规则索引

> 由 `node scripts/rule-index.mjs write` 生成，勿手改。改动前运行 `node scripts/rule-index.mjs for <路径…>`。

| 规则 | 读取时机 | 适用路径 |
| --- | --- | --- |
| [Hitch 架构不变量](../architecture/invariants.md) | 修改模块依赖、协议、状态归属、跨平台执行或高风险边界前 | `crates/**`<br>`packages/**`<br>`runtime-assets/**`<br>`Cargo.toml`<br>`Cargo.lock`<br>`package.json`<br>`pnpm-*`<br>`docs/examples/**`<br>`scripts/**` |
| [Hitch 子系统索引](../architecture/subsystems/README.md) | 定位职责、调整模块边界或派发跨包任务前 | `crates/**`<br>`packages/**`<br>`runtime-assets/**`<br>`ARCHITECTURE.md` |
| [Hitch 的 Orca 多 Worker 协作契约](orca-orchestration.md) | 拆分并行任务、派发实现与独立审阅、阶段合入收口前 | `AGENTS.md`<br>`LESSONS.md`<br>`REVIEW.md`<br>`docs/plans/**`<br>`.agents/skills/**`<br>`docs/rules/orca-orchestration.md` |
| [Hitch 测试规范](test-standards.md) | 新增或修改测试、协议类型、生成文件及验证命令前 | `crates/**/*.rs`<br>`packages/protocol/**`<br>`**/tests/**`<br>`**/*.test.*`<br>`**/*.spec.*`<br>`**/Cargo.toml`<br>`**/package.json`<br>`**/tsconfig*.json` |
