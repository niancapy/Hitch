---
name: compound-lessons
description: Hitch 主控在每轮修复或阶段合入收口时归并候选错题，将文字规则下沉为自动化检查、收紧验证命令并清理过时规则。
---

# compound-lessons

常规分支和实现 Worker 只提交候选证据，三份共享规范由主控统一维护。

1. 从 PR、方案收尾回执、`worker_done` 和近期 `git log` 的 fix / revert / hotfix 中提取反复返工的系统性根因，略过一次性需求调整。
2. 按 `LESSONS.md` 既有规则执行去重、下沉与清理——更新 `Seen` 次数与最后触发日期、控制容量上限，将达标条目及 `AGENTS.md` 中可自动化的存量规则按优先级下沉为自动化检查（类型、Clippy、静态脚本，须以历史反例先红后绿验证）、回归测试或架构不变量，并列出符合清理条件的过时条目（存疑标 `stale`，禁止为腾位置丢弃仍有效的约束）。
3. 对照 `package.json`、CI 与 `AGENTS.md` 的验证命令。新增正式门禁、补齐测试或清零历史告警后收紧临时宽容项。规则头有变时运行 `node scripts/rule-index.mjs write`，提交前实跑 `pnpm verify`。

汇报新增、合并、下沉并删除原文的条数，附门禁路径、验证结果、命令收紧情况与待清理清单。
