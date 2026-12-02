# ROADMAP.md — Hitch 分阶段实施与自举演进计划

## 1. 总体策略：外部施工队 → 混合过渡 → 正式自举

前期直接用现成成熟的 Coding Agent（Claude Code、Codex 等）作为外部施工队快速铺设地基与测试安全网，达到明确的自举切换门槛后再将开发主权移交给 `Hitch` 自己的小队。

| 阶段 | 主力施工方 | Hitch 负责内容 | 核心目标 |
| :--- | :--- | :--- | :--- |
| **外部施工期** (Phase 0 ~ Phase 1) | 外部现成 CLI | 作为被测对象跑冒烟测试 | 极速搭完 `shared`、`seed`、`core-blackboard` 与离线测试安全网。 |
| **混合过渡期** (Phase 2) | 外部 CLI 写核心，Hitch 写外围与单测 | 接管日常杂事记忆、资产编译器与单测补齐 | 用真实开发压力打磨 ACP 驱动与审批体验，遇阻随时切外部 CLI 修。 |
| **正式自举期** (Phase 3 起) | Hitch 异构小队为主力 | 全权驱动 Playbook 开发 `daemon`、PWA、IM 桥接与远程节点 | 外部 CLI 退居为被 Hitch ACP 调度的底层执行器。 |

### 正式切换自举的 4 条硬门槛
1. **安全网成型：** `pnpm verify` 覆盖所有核心契约，改坏底座必然红灯。
2. **闭环不卡死：** `seed` 能稳定走完“开隔离 Worktree → 拉起 ACP → 拦截权限请求 → 跑 `verify` → 出 Diff”，流式不丢帧、零僵尸进程。
3. **逃生通道演练过：** 实测跑通至少一次 `promote.sh` 升级和一次 `rollback.sh` 3 秒回退。
4. **至少接入 2 个异构 CLI：** 能够跑通“Agent A 编码 + Agent B 对抗 Review”。

---

## 2. 里程碑总览（8~10 周业余推进节奏）

| 阶段 | 周期估算 | 开发方式 | 核心交付物 | 阶段通关标志 |
| :--- | :--- | :--- | :--- | :--- |
| **Phase 0** | 第 1 周 | 外部施工（切片 Ticket 0.1~0.5） | `@hitch/seed`、`@hitch/shared`、`AGENTS.md`、蓝绿脚本 | 主 Agent 能在终端对话，并派单给 1 个 ACP CLI 改完测试且跑绿 `pnpm verify`。 |
| **Phase 1** | 第 2 周 | 首次自举试跑（Ticket 1.1） | `@hitch/core-blackboard`（SQLite 五张表 + `_hitch_blackboard` MCP） | 由小队按 Spec 写出完整业务包并合入；ACP 子 Agent 可通过 MCP 跨进程交接。 |
| **Phase 2** | 第 3~4 周 | 混合过渡 + 双角色互审 | `@hitch/core-assets`（Config Compiler）+ `@hitch/core-drivers` | 修改同一份 `coder.yaml` 的 `cli_preset` 即可无痛切换 Claude Code、Codex 与 `dsh`。 |
| **Phase 3** | 第 5~6 周 | Playbook 自举 | `@hitch/core-orchestrator` + `@hitch/main-agent` + `@hitch/daemon` | 后台常驻运行（端口 `7420`）；跑通 `Plan -> 人工确认 -> Code -> Review` 自动流转与打回。 |
| **Phase 4** | 第 7~8 周 | 多 Worktree 并行自举 | `apps/web` (PWA) + `apps/bot-bridge` + `apps/cli` | 手机 Telegram/飞书能聊杂事、收审批卡；浏览器实时看小队看板与 Diff。 |
| **Phase 5** | 第 9~10 周 | 全闭环自我进化 | `@hitch/node-worker` (Tailscale) + `reflector` | 主控机可将重型任务调度至另一台电脑；每周自动复盘失败任务并提出 Skill/Prompt 优化分支。 |

---

## 3. 自迭代 4 级权限梯度与安全红线

| 迭代层级 | 修改对象 | 自动化权限 | 安全兜底机制 |
| :--- | :--- | :--- | :--- |
| **L1 个人记忆** | `vault/memory/`、偏好笔记 | 全自动写入 | Git 每日自动 Commit，随时可查可回滚 |
| **L2 技能与提示词** | `vault/skills/`、`vault/roles/`、MCP 过滤 | Reflector 自动提分支，人工一键确认 | 每次 Run 记录 `compiled_config_hash` 快照，秒级对比回滚 |
| **L3 业务与外围代码** | 黑板、编译器、Web/IM、新 Driver | 小队并行编码 + 异构互审，人工 Merge | 独立 Worktree + `pnpm verify` 全绿卡点 + 单次预算熔断（3~5 美元） |
| **L4 引导与安全核** | `scripts/`、`packages/seed/`、权限围栏 | 默认只读保护，必须人工逐行审查 | Prod (`7420`) / Dev (`7421`) 蓝绿隔离 + `hitch rollback` 3 秒逃生 |
