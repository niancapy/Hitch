---
name: compound-lessons
description: Review recent fix/revert commits, update LESSONS.md Seen counts, and promote repeated patterns (>=3 days) into invariants or automated checks.
---

# Compound Lessons

1. 扫近期 `git log` 中的 fix / revert / hotfix 及重复返工模块。
2. 只提取未来会再犯的系统性根因，忽略一次性需求改动。
3. 更新 `LESSONS.md`：已有条目补证据并递增 `Seen N×`；新模式按模板新增。
4. `Seen ≥ 3×` 或 P0 事故优先固化为 lint/单测，无法静态检查的迁入 `docs/architecture/invariants.md`，随后从 `LESSONS.md` 移除；过时条目清理或标 `stale`。
5. 汇报新增错题、晋升条目与建议补上的门禁。
