---
name: compound-lessons
description: Review recent fix/revert commits and merge handoff notes, update LESSONS.md Seen counts, promote repeated patterns (>=3 days) into invariants or checks, and tighten stale permissive verification commands in AGENTS.md.
---

# Compound Lessons

1. 扫本轮或近期 `git log` 中的 fix / revert / hotfix、重复返工模块，以及并行实现分支汇报的系统性踩坑证据。
2. 只提取未来会再犯的系统性根因，忽略一次性需求改动。
3. 统一在合入收口更新 `LESSONS.md`：已有条目补证据并递增 `Seen N×`；新模式按模板新增。
4. `Seen ≥ 3×` 或 P0 事故优先固化为 lint/单测，无法静态检查的迁入 `docs/architecture/invariants.md`，随后从 `LESSONS.md` 移除；过时条目清理或标 `stale`。
5. 检查 `AGENTS.md`「环境与验证」：若项目已新增正式门禁、补齐测试或清零历史告警，同步收紧旧的宽容/临时验证命令，避免长期残留。
6. 汇报新增错题、晋升条目、建议补上的门禁及验证命令收紧情况。
