# Hitch 的 Orca 多 Worker 协作契约

> **读取时机**：拆分并行任务、派发实现与独立审阅、阶段合入收口前
> **适用路径**：`AGENTS.md`、`LESSONS.md`、`REVIEW.md`、`docs/plans/**`、`.agents/skills/**`、`docs/rules/orca-orchestration.md`

## 分工与交接

1. 主控 Antigravity 对齐需求与验收条件，读 [经验](../../LESSONS.md) 和 [不变量](../architecture/invariants.md)，冻结协议与各任务基线。按文件划分互斥写入范围，跟踪 Orca Items。大方案放 `docs/plans/YYYY-MM-DD-<topic>.md`，结束后清理或归档。
2. 用 `orca orchestration worker-start --worktree new-child --agent codex` 派发实现。每个 Codex Worker 核实分支和范围，只在分配的工作树内修改。协议源、TS 导出目录、锁文件与规则索引各指定一个写入者。共享契约变更先回主控协调。
3. 实现 Worker 在 `worker_done` 交付提交、改动前后行为、定向与全量验证、风险和系统性踩坑证据。并行分支不直接编辑 `LESSONS.md`。主控复用同一任务线可用 `orchestration send --to dispatch:<id>`，并控制并发总量。
4. 跨模块或高风险变更合入前另开独立 Review Worker。只给目标、基线、候选提交和验收条件，按 [REVIEW.md](../../REVIEW.md) 盲审 P0/P1。实现者修复后在新提交复核。接入 v2 时核实目标分支，保留 `main` 原位。

## 合入与反馈

主控按依赖顺序集成获授权的提交，复跑 `pnpm verify`，汇报验证证据与未覆盖平台。每轮修复或阶段收口执行 [compound-lessons](../../.agents/skills/compound-lessons/SKILL.md)，归并证据、复核门禁。跨日期 Seen ≥ 3× 或 P0 固化为自动检查或单测，无法自动化的写入架构不变量。

脚手架问题由主控汇总到「脚手架使用」反馈给 Miya，优先在工具包的 `orca` 分支验证，再提炼通用改进。
