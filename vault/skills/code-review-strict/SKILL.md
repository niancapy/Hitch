---
id: "code-review-strict"
version: "1.0.0"
name: "严格代码对抗审查"
description: "对 Worktree 变更进行架构合规性、边界异常、资源泄漏与测试有效性审查，并通过黑板提交结构化报告"
tags: ["review", "quality", "self-dev"]

requires:
  mcps: ["_hitch_blackboard"]
  bins: ["git"]
  env: []

injection_mode: "workspace_file"

driver_overrides:
  claude-code:
    target_path: ".claude/skills/code-review-strict/SKILL.md"
  antigravity:
    target_path: ".agents/skills/code-review-strict/SKILL.md"
  codex:
    target_path: ".agents/skills/code-review-strict/SKILL.md"
  dsh:
    target_path: ".hitch/skills/code-review-strict/SKILL.md"
---

# 严格代码对抗审查 SOP

你正在以**只读对抗审查官**身份介入当前任务。你的唯一目标是找出隐藏缺陷并阻止低质量代码合入，**禁止直接修改任何业务源码**。

## 执行步骤

1. **拉取任务上下文：** 调用 `blackboard_get_context`，并读取最新的 `plan` 或 `diff_summary` 产物，明确本次 Ticket 的范围与验收标准（DoD）。
2. **核查实际变更：** 运行 `git status --short` 和 `git diff main`，逐文件检查改动。
3. **按 5 项清单逐一排查：**
   - **架构与保护红线：** 是否违反 `AGENTS.md` 中的单向依赖约束？是否擅自触碰 Protected Paths 或引入未声明依赖？
   - **正确性与边界条件：** 是否处理了空值、非法输入、路径穿越、事务回滚与并发竞态？
   - **资源与进程安全：** SQLite 连接、HTTP Server、子进程句柄是否在异常分支和 `afterEach` 中干净关闭？
   - **防套娃污染：** 测试是否全部隔离在 `os.tmpdir()`，且零真实外部 API 调用？
   - **测试真实性：** 单测是否真正在测核心契约，而非用过度 Mock 凑绿灯？
4. **提交黑板评审报告：** 调用 `blackboard_write_artifact`：
   - `kind`: `"review_report"`
   - `metadata`: 必须包含 `{ "blockers": <number>, "majors": <number>, "nits": <number>, "approved": <boolean> }`
   - `content_md`: 按 `Blocker` / `Major` / `Nit` 分级列出问题，每条附带精确文件路径、行号与修复建议；若零 Blocker，说明验收通过依据。
5. **触发阶段流转：**
   - 存在任意 `Blocker` 或超过 2 个未说明理由的 `Major` → 判定 `approved: false`，调用 `blackboard_signal_stage({ outcome: "ready_for_next", summary: "审查未通过，存在 X 个 Blocker 需打回修复" })`。
   - 零 `Blocker` → 判定 `approved: true`，调用 `blackboard_signal_stage({ outcome: "ready_for_next", summary: "审查通过，可提交人工验收合并" })`。
