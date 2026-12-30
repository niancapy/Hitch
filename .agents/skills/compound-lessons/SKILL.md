---
name: compound-lessons
description: Hitch 主控在每轮修复或阶段合入收口时归并候选错题，按 no-prose 下沉硬检查、收紧验证命令并清理过时规则。
---

# Compound Lessons

常规分支和实现 Worker 只提交候选证据，三份共享规范由主控统一维护。

1. 从 PR、方案收尾回执、`worker_done` 和近期 `git log` 的 fix / revert / hotfix 中提取反复返工的系统性根因，略过一次性需求调整。
2. 按根因归并 `LESSONS.md`，同日重复证据只计一次 Seen。第 2 次出现时按模板收录，最多 20 条，满额先清理。
3. **no-prose**。跨日期 `Seen >= 3x` 或 P0 优先下沉为 0-Token 硬检查。复核 `AGENTS.md` 中可自动化的存量规则，选类型、Clippy、静态脚本，用历史反例证明旧行为失败、修复后通过，立即删除对应冗余文字。无法静态检查时，绑定具体回归测试，先红后绿验证后将测试路径或名称归档到 PR 或方案单，并移出活跃池。仅机器无法检查的原则才精简写入 `docs/architecture/invariants.md` 并移除错题原文。
4. 60 天未触发或主力模型换代时复核旧提醒，清理失效、重复或已被门禁覆盖的规则，存疑标 `stale`。记录证据，禁止为腾位置丢弃仍有效的约束。
5. 对照 `package.json`、CI 与 `AGENTS.md` 的验证命令。新增正式门禁、补齐测试或清零历史告警后收紧临时宽容项。规则头有变时运行 `node scripts/rule-index.mjs write`，提交前实跑 `pnpm verify`。

汇报新增、合并、下沉并删除原文的条数，附门禁路径、验证结果、命令收紧情况与待清理清单。
