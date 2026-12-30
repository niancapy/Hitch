---
title: Hitch 的 Orca 多 Worker 协作契约
paths:
  - "AGENTS.md"
  - "LESSONS.md"
  - "REVIEW.md"
  - "docs/plans/**"
  - ".agents/skills/**"
  - "docs/rules/orca-orchestration.md"
  - "docs/architecture/invariants.md"
  - ".github/PULL_REQUEST_TEMPLATE.md"
---

# Hitch 的 Orca 多 Worker 协作契约

> **读取时机**：拆分并行任务、派发实现与独立审阅、阶段合入收口前

## 分工与交接

1. 主控 Antigravity 对齐需求与验收条件，读[经验](../../LESSONS.md)和[不变量](../architecture/invariants.md)，核实源码、文档或最小复现后按[方案模板](../plans/TEMPLATE.md)四选一裁决（Adopt / Adapt / Reject / Ask），冻结协议与各任务基线。按文件划分互斥写入范围，跟踪 Orca Items。大方案放 `docs/plans/YYYY-MM-DD-<topic>.md`，结束后清理或归档。
2. 用 `orca orchestration worker-start --worktree new-child --agent codex` 派发实现。每个 Codex Worker 核实分支和范围，只在分配的工作树内修改。协议源、TS 导出目录、锁文件与规则索引各指定一个写入者。共享契约变更先回主控协调。
3. 常规开发分支和实现 Worker 对 `AGENTS.md`、`docs/architecture/invariants.md`、`LESSONS.md` 只读。候选错题及系统性踩坑证据写入方案收尾回执或 `worker_done`，随提交、改动前后行为、定向与全量验证和残余风险一起交付。主控复用同一任务线可用 `orchestration send --to dispatch:<id>`，并控制并发总量。
4. 跨模块或高风险变更合入前另开独立 Review Worker。只给目标、基线、候选提交和验收条件，在干净上下文按 [REVIEW.md](../../REVIEW.md) 盲审 P0/P1 并检查 AI Slop。实现者修复后在新提交复核。接入 v2 时核实目标分支，保留 `main` 原位。

## 合入与反馈

主控按依赖顺序集成获授权的提交，复跑 `pnpm verify`，汇报验证证据与未覆盖平台。每轮修复或阶段收口执行 [compound-lessons](../../.agents/skills/compound-lessons/SKILL.md)，归并证据、收紧门禁。跨日期 Seen ≥ 3× 或 P0 按 no-prose 优先下沉为 0-Token 硬检查，验证后立即删除原文。无法自动化的精简写入架构不变量。60 天未触发或主力模型换代时清理过时条目。

周期复盘或发现退化时，主控按 [repo-hygiene](../../.agents/skills/repo-hygiene/SKILL.md) 单选 `tool-speed`、`test-purge`、`slop-audit` 或 `deep-perf`。授权范围内可直接处理低风险项，中高风险项先交证据与方案待确认。

脚手架问题由主控汇总到「脚手架使用」反馈给 Miya，优先在工具包的 `orca` 分支验证，再提炼通用改进。
