---
id: "tdd-self-dev"
version: "1.0.0"
name: "测试驱动自开发"
description: "在独立 Worktree 内按已确认的 Ticket 编写失败用例、实现功能并提交验证证据"
tags: ["engineering", "self-dev"]
requires:
  mcps: ["_hitch_blackboard"]
  bins: ["git", "pnpm"]
  env: []
injection_mode: "workspace_file"
driver_overrides:
  claude-code:
    target_path: ".claude/skills/tdd-self-dev/SKILL.md"
  antigravity:
    target_path: ".agents/skills/tdd-self-dev/SKILL.md"
  codex:
    target_path: ".agents/skills/tdd-self-dev/SKILL.md"
  dsh:
    target_path: ".hitch/skills/tdd-self-dev/SKILL.md"
---

# 测试驱动自开发

1. 调用 `blackboard_get_context` 并读取已确认的计划，核对 Ticket 白名单与验收条件。
2. 为目标行为编写 Vitest 用例，先运行并确认失败原因。文件写入放在随机临时目录，测试结束清理；外部服务使用离线替身。
3. 在允许范围内实现使断言通过的最小改动。运行目标用例、`pnpm verify` 与 Ticket 指定的构建命令。
4. 检查实际 Diff，将文件范围、命令结果及未测项写入黑板的 `diff_summary`。完成时上报 `ready_for_next`，遇到阻塞时记录原因并上报 `blocked`。
