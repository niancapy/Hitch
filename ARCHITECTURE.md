# ARCHITECTURE.md — Hitch 系统架构、数据模型与 CLI 规范

## 1. 总体拓扑：Hub-and-Spoke 五层架构

`Hitch` 以单中心控制面（Daemon）为唯一事实源，外部模型路由直接复用 `Magpie`，异构编码 CLI 统一通过 ACP（JSON-RPC 2.0）挂载为无状态执行器。

| 架构层 | 包含包 / 应用 | 核心职责 |
| :--- | :--- | :--- |
| **L1. 交互与多端接入层** | `apps/cli`, `apps/web`, `apps/bot-bridge` | 纯无状态客户端（TUI、PWA 看板、Telegram/飞书 Bot），仅通过 HTTP/WS 与中心通信。 |
| **L2. 控制面与智能中枢** | `packages/daemon`, `packages/main-agent`, `packages/core-orchestrator` | **Main Agent**（基于 `@earendil-works/pi-agent-core`）负责日常杂事、长期记忆与任务派发；**Orchestrator** 负责确定性 Playbook 状态机与审批门控；**Daemon** 提供 WS 游标同步与节点注册（默认端口 `7420` Prod / `7421` Dev）。 |
| **L3. 资产与配置编译层** | `packages/core-assets`, `vault/` (`hitch-vault`) | 借鉴 `Magpie` 管理 Role / Skill / MCP / Prompt；启动会话前由 **Config Compiler** 编译为目标 CLI 原生格式与脱敏环境变量。 |
| **L4. 执行驱动与节点层** | `packages/core-drivers`, `packages/node-worker` | 通用 **ACP Driver** 接入 Claude Code / Codex / Gemini CLI / `dsh --profile acp`；**Worktree Manager** 隔离并发编码目录；**Node Worker** 经 Tailscale 调度多台电脑。 |
| **L5. 状态存储与模型网关** | `packages/core-blackboard`, 外部 `Magpie` | **SQLite (WAL)** 存储任务板、运行记录、产物、审批队列与事件流，并内置 **Blackboard MCP**（`_hitch_blackboard`）注入给小队；**Magpie** 统一处理模型配额与故障转移。 |

> **安全模式逃生核 (`packages/seed`)：** 独立于上层业务包的极简 Pi + ACP 终端壳（约 600 行）。配合 `scripts/promote.sh` 与 `scripts/rollback.sh` 的蓝绿标签机制（`stable/last-good`），确保自举迭代期间绝不会把系统改砖。

---

## 2. 完整 Monorepo 目录结构

```text
hitch/
├── AGENTS.md                        # 小队自开发宪法（CLAUDE.md 软链至此）
├── ARCHITECTURE.md                  # 五层架构、Schema 与 CLI 蓝图
├── ROADMAP.md                       # 分阶段实施与自举切换计划
├── pnpm-workspace.yaml
├── package.json                     # 根脚本：verify / build / start:prod / promote / rollback
├── tsconfig.base.json
├── .env.example                     # HITCH_* 环境变量模板
├── scripts/                         # [Protected] 运维与蓝绿发布脚本
│   ├── promote.sh                   # 打 stable/last-good 标签 -> merge -> verify -> build
│   └── rollback.sh                  # 3 秒回退至 stable/last-good -> build
├── docs/
│   └── tickets/                     # 切片施工任务单（未来供 Planner 作为拆单范本）
├── packages/
│   ├── shared/                      # Layer 0 (@hitch/shared): Zod Schema、协议类型、ULID/Hash 工具
│   ├── seed/                        # [Protected] Stage 0 独立逃生核（@hitch/seed）
│   ├── core-assets/                 # Layer 1 (@hitch/core-assets): Vault 加载器、密钥解析、Config Compiler
│   ├── core-blackboard/             # Layer 1 (@hitch/core-blackboard): SQLite WAL 迁移、DAO、内置 Blackboard MCP
│   ├── core-drivers/                # Layer 1 (@hitch/core-drivers): 生产级 ACP Driver、PtyFallback、WorktreeManager
│   ├── core-orchestrator/           # Layer 2 (@hitch/core-orchestrator): Playbook 状态机、Approval Gate、Reflector
│   ├── main-agent/                  # Layer 2 (@hitch/main-agent): 个人管家主 Agent（Pi Core + 记忆检索）
│   ├── daemon/                      # Layer 3 (@hitch/daemon): HTTP/WS Gateway、Node Registry、Scheduler
│   └── node-worker/                 # Layer 3 (@hitch/node-worker): Tailscale 远程电脑执行节点
├── apps/
│   ├── cli/                         # hitch CLI 工具与本地 TUI
│   ├── web/                         # 轻量 React PWA（对话 + 小队看板 + Diff 审批）
│   └── bot-bridge/                  # Telegram / 飞书伴侣桥接
├── vault/                           # 个人资产仓库（hitch-vault，独立私有 Git 管理）
│   ├── mcps.yaml
│   ├── prompts/
│   ├── roles/
│   ├── skills/
│   ├── playbooks/
│   └── memory/
└── .runtime/                        # [.gitignore] blackboard.sqlite / snapshots/ / worktrees/
```

---

## 3. 核心运行链路

1. **日常杂事流：** 客户端 / IM 发消息 → Daemon 落盘事件 → Main Agent (Pi) 读写 `vault/memory/` 并调日常 MCP → 经 Magpie 推理 → 流式回传。
2. **小队协作流：** Main Agent 派单 → Orchestrator 在 SQLite 创建 `task` 并分配独立 `git worktree` → Config Compiler 编译目标 Role（自动附带内置 `_hitch_blackboard` MCP）→ ACP Driver 通过 `session/new` 拉起子 CLI → 子 Agent 通过黑板读写产物并调用阶段完成信号 → 高危操作经 Approval Gate 推手机确认（支持驳回附带指导意见 `decision_note`）→ 阶段流转（如 `Plan -> Gate -> Code -> Review`）。

---

## 4. 静态资产 Schema（Git Vault：`hitch-vault`）

### 4.1 Skill (`vault/skills/{skill_id}/SKILL.md`)

```yaml
---
id: "code-review-strict"
version: "1.0.0"
name: "严格代码对抗审查"
description: "检查 Diff 的边界条件、并发安全、错误处理和架构耦合"
tags: ["review", "engineering"]
requires:
  mcps: ["_hitch_blackboard"]
  bins: ["git"]
  env: []
injection_mode: "workspace_file"   # inline_system | workspace_file | on_demand
driver_overrides:
  claude-code:
    target_path: ".claude/skills/code-review-strict/SKILL.md"
  codex:
    target_path: ".agents/skills/code-review-strict/SKILL.md"
  dsh:
    target_path: ".hitch/skills/code-review-strict/SKILL.md"
---
# 正文 Markdown 操作规则与输出契约
```

### 4.2 MCP Registry (`vault/mcps.yaml`)

```yaml
version: "1"
servers:
  github:
    transport: "stdio"             # stdio | streamable_http
    command: "npx"
    args: ["-y", "@modelcontextprotocol/server-github"]
    env:
      GITHUB_PERSONAL_ACCESS_TOKEN: "secret://github_pat"
    scope: ["main", "squad"]
    acp_passthrough: true
    tool_filter:
      allow: ["get_issue", "create_pull_request", "get_pull_request_diff"]
      deny: ["delete_repository"]
  _hitch_blackboard:
    builtin: true
    transport: "streamable_http"
    scope: ["squad"]
    acp_passthrough: true
```

### 4.3 Role (`vault/roles/{role_id}.yaml`)

```yaml
id: "coder"
name: "核心编码实现专家"
kind: "specialist"                 # main | specialist
description: "在独立 Worktree 中按确认方案完成编码与单测"
runtime:
  driver: "acp"                    # pi | acp | pty_fallback
  cli_preset: "claude-code"        # claude-code | codex | gemini-cli | dsh
  model_profile: "magpie/coding-strong"
  node_selector:
    preferred_tags: ["mac-local"]
    fallback_any: true
prompt:
  system_file: "prompts/coder.md"
  inherit_repo_rules: true
skills: ["tdd-self-dev"]
mcps:
  - id: "_hitch_blackboard"
    required: true
  - id: "github"
    tool_filter_override:
      allow: ["get_issue"]
workspace:
  isolation: "git_worktree"        # git_worktree | shared | readonly | ephemeral_tmp
  auto_cleanup_on_pass: false
permissions:
  sandbox_mode: "workspace_write"
  auto_approve: ["read_file:*", "shell:pnpm verify*"]
  require_approval: ["shell:git push*", "shell:rm -rf*"]
  limits:
    max_turns: 45
    timeout_sec: 1200
    max_cost_usd: 4.0
```

---

## 5. 动态状态 Schema（SQLite Blackboard WAL）

```sql
CREATE TABLE tasks (
  id                TEXT PRIMARY KEY,
  parent_task_id    TEXT REFERENCES tasks(id),
  title             TEXT NOT NULL,
  goal_md           TEXT NOT NULL,
  playbook_id       TEXT,
  current_stage     TEXT NOT NULL DEFAULT 'init',
  status            TEXT NOT NULL CHECK (status IN (
                      'queued', 'running', 'awaiting_approval',
                      'blocked', 'completed', 'failed', 'cancelled'
                    )),
  assigned_role_id  TEXT,
  repo_path         TEXT,
  worktree_path     TEXT,
  branch_name       TEXT,
  created_by        TEXT NOT NULL,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL
);

CREATE TABLE runs (
  id                   TEXT PRIMARY KEY,
  task_id              TEXT NOT NULL REFERENCES tasks(id),
  role_id              TEXT NOT NULL,
  node_id              TEXT NOT NULL,
  driver_type          TEXT NOT NULL,
  cli_preset           TEXT,
  external_session_id  TEXT,
  compiled_config_hash TEXT NOT NULL,
  status               TEXT NOT NULL CHECK (status IN (
                         'starting', 'running', 'paused', 'succeeded', 'failed', 'aborted'
                       )),
  usage_json           TEXT,
  cost_usd             REAL DEFAULT 0,
  error_summary        TEXT,
  started_at           INTEGER NOT NULL,
  ended_at             INTEGER
);

CREATE TABLE artifacts (
  id               TEXT PRIMARY KEY,
  task_id          TEXT NOT NULL REFERENCES tasks(id),
  run_id           TEXT REFERENCES runs(id),
  kind             TEXT NOT NULL CHECK (kind IN (
                     'plan', 'diff_summary', 'review_report',
                     'handoff_note', 'test_log', 'file_ref'
                   )),
  title            TEXT NOT NULL,
  content_md       TEXT NOT NULL,
  metadata_json    TEXT,
  version          INTEGER NOT NULL DEFAULT 1,
  created_by_role  TEXT NOT NULL,
  created_at       INTEGER NOT NULL
);

CREATE TABLE approvals (
  id               TEXT PRIMARY KEY,
  task_id          TEXT NOT NULL REFERENCES tasks(id),
  run_id           TEXT REFERENCES runs(id),
  source           TEXT NOT NULL CHECK (source IN (
                     'acp_permission', 'playbook_gate', 'main_agent_tool'
                   )),
  action_summary   TEXT NOT NULL,
  payload_json     TEXT NOT NULL,
  status           TEXT NOT NULL CHECK (status IN (
                     'pending', 'approved', 'rejected', 'expired'
                   )),
  decision_note    TEXT,
  decided_via      TEXT,
  created_at       INTEGER NOT NULL,
  decided_at       INTEGER
);

CREATE TABLE events (
  seq              INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id          TEXT,
  run_id           TEXT,
  event_type       TEXT NOT NULL,
  payload_json     TEXT NOT NULL,
  created_at       INTEGER NOT NULL
);

CREATE INDEX idx_tasks_status ON tasks(status, updated_at);
CREATE INDEX idx_artifacts_task ON artifacts(task_id, kind, version);
CREATE INDEX idx_approvals_pending ON approvals(status) WHERE status = 'pending';
CREATE INDEX idx_events_task_seq ON events(task_id, seq);
```

### 内置 Blackboard MCP 契约（`_hitch_blackboard`）

- `blackboard_get_context()`：读取当前 `task_id` 目标、阶段与最新产物索引。
- `blackboard_read_artifact({ artifact_id })`：读取上游完整 Markdown 产物（强制同 `task_id` 作用域校验）。
- `blackboard_write_artifact({ kind, title, content_md, metadata? })`：写入 SQLite 并同步镜像到 Worktree 的 `.hitch/artifacts/{kind}.md` 及 `.hitch/artifacts/{kind}-v{version}.md`。
- `blackboard_signal_stage({ outcome, summary })`：上报 `ready_for_next` / `needs_human_input` / `blocked`，驱动状态机流转。

---

## 6. `hitch` CLI 子命令规范

标有 `*` 的命令在 Phase 0 优先落地，其余随阶段逐步补齐：

| 场景 | 命令 | 作用 |
| :--- | :--- | :--- |
| **日常主 Agent** | `hitch` * | 进入与主 Agent（Pi）的交互式终端会话（等同 `hitch chat`） |
| | `hitch ask "内容"` | 单次问答或快派杂事，不进 REPL |
| **小队与任务板** | `hitch run <role> "目标"` | 跳过主 Agent，直接按指定 Role 在隔离 Worktree 拉起单兵任务 |
| | `hitch play <playbook> "目标"` | 按预设 Playbook 启动多角色协作流 |
| | `hitch tasks` | 查看进行中、待审批和近期完成的任务列表 |
| | `hitch logs <taskId>` | 实时跟踪指定任务的流式事件与黑板产物更新 |
| | `hitch diff <taskId>` * | 查看任务 Worktree 相对 `main` 的文件改动与 Diff 摘要 |
| **审批门控** | `hitch approvals` | 列出所有挂起的权限请求与 Playbook 人工确认门 |
| | `hitch approve <id>` | 批准挂起操作；拒绝使用 `hitch reject <id> -m "修改意见"` 注入 `decision_note` |
| **资产管理** | `hitch vault check` | 用 Zod 校验 `vault/` 下的 Role、Skill、MCP 和 Playbook 语法及依赖 |
| | `hitch vault compile <role>` | 干跑 Config Compiler，预览编译给目标 CLI 的提示词、MCP 与脱敏环境 |
| **常驻与多设备** | `hitch daemon start / stop / status` | 管理中心 Daemon 常驻进程 |
| | `hitch nodes` | 查看通过 Tailscale 接入的所有远程 Node Worker 状态与标签 |
| **自举与逃生** | `hitch promote <branch>` * | 备份 `stable/last-good` 标签 → 合并自开发分支 → 跑 `pnpm verify` 与构建 |
| | `hitch rollback` * | 3 秒硬回退至上一个 `stable/last-good` 稳定版本并重建 |
