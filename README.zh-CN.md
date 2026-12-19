[English](./README.md) | [简体中文](./README.zh-CN.md)

# Hitch

Hitch 用主 Agent 处理日常事务，用 Playbook 编排编码与评审。Daemon 在同一端口提供 Web Console 和任务 API。CLI、终端界面与远程 Worker 共享任务记录和审批结果。

## 首次启动

准备支持 `node:sqlite` 的 Node.js 22+、pnpm 和 Git。在仓库根目录打开 POSIX shell。下面的 `hitch` 函数调用当前仓库构建出的 CLI。

```sh
pnpm install && pnpm build && pnpm verify
hitch() { node apps/cli/dist/bin.js "$@"; }
hitch doctor
hitch daemon start
```

浏览器打开 `http://127.0.0.1:7421`，或在交互式终端运行 `hitch` 进入 Ink TUI。`hitch doctor --json` 可查看 Node、Vault、Web 构建、CLI 预设及本地 Daemon 的检查结果。首次启动前 Daemon 未运行或缺少可选 CLI 时会显示警告。完整命令与参数见 `hitch --help`。

使用生产模式时，先运行 `hitch daemon stop` 停止开发实例，执行 `export HITCH_MODE=prod` 后重新启动，再打开 `http://127.0.0.1:7420`。Daemon 在同一端口托管 `apps/web/dist` 与 API。启用 `HITCH_AUTH_TOKEN` 时，在 Web 连接设置和客户端填写相同的 Bearer Token。各进程启动前按需导出环境变量。[配置模板](./.env.example)

## Windows 桌面端

在 Windows x64 上将 `Hitch-win-x64.zip` 完整解压到可写目录，保留同级的 `resources`，双击 `Hitch.exe`。界面需要 Microsoft Edge WebView2 Runtime。首次使用可在右上角配置模型或本机 ACP 工具。发起编码任务时，安装 Git 并通过「浏览」选择本机 Git 项目。包含验证步骤的工作流还需要在项目中运行 `pnpm verify`。

桌面端默认连接 `127.0.0.1:7421`（生产模式为 `7420`，可用 `HITCH_PORT` 指定）。若本机服务尚未启动，桌面端会启动包内 Daemon，默认将数据写入 `%LOCALAPPDATA%\Hitch\runtime`。关闭窗口后服务继续运行。要停止桌面端启动的服务，在解压后的 `resources` 目录中打开 PowerShell，运行 `.\node.exe apps/cli/dist/bin.js daemon stop`。

从源码构建还需 .NET 10 SDK。在仓库根目录安装依赖后，运行 `pnpm desktop:build` 生成 `dist/Hitch-win-x64.zip`，运行 `pnpm desktop` 打开工作台。

## 终端对话

启动 Daemon 后运行 `hitch tui`。带底色的行是你发送的消息。Agent 回复会逐步渲染为 Markdown，并显示正在执行的工具。如果 Agent 提供思考事件，界面还会显示最近两行思考内容。等待回复时可以继续编辑下一条消息。

| 操作 | 快捷键或命令 |
| --- | --- |
| 发送消息或插入换行 | `Enter` 或 `Ctrl+J` |
| 回看历史输入或返回草稿 | `↑` 或 `↓` |
| 浏览并补全命令 | 输入 `/`，用 `↑` 或 `↓` 选择，按 `Tab` 补全 |
| 中断当前回复 | 在对话输入框按 `Esc` |
| 翻阅消息 | `PgUp` 或 `PgDn` |
| 列出会话并恢复最近 50 条消息 | `/sessions`，再输入 `/use <id>` |
| 查看快捷键或退出 TUI | `/help` 或 `/quit` |

## 工作区验证

在仓库根目录运行 `pnpm typecheck` 或 `pnpm verify`。两者都会按依赖顺序将工作区依赖各构建一次，并构建 `@hitch/seed` 以生成 Windows 测试助手，之后并行检查类型。`verify` 还会执行测试。各包的 `typecheck` 只读不写，不要在其中触发构建，否则并发的 `tsup --clean` 可能删掉其他包正在读取的声明文件。

首次安装或更新依赖后，若只检查单包，先构建其依赖，例如 `pnpm --filter "@hitch/core-drivers^..." build && pnpm --filter @hitch/core-drivers typecheck`。

## 选择主 Agent 引擎

内置主角色使用 Pi。尚未配置模型或选择 ACP 预设时，仍可启动 Daemon 并在控制台配置引擎。使用 ACP 前，先在本机安装对应 CLI 并完成登录。要让 Daemon 启动时选择 ACP，可提前导出 `HITCH_MAIN_DRIVER=acp` 和 `HITCH_MAIN_CLI_PRESET=antigravity`（也可选 `codex`）。

使用 Pi 时，设置 `HITCH_MAIN_DRIVER=pi`，将 `HITCH_PROVIDER_MODEL` 和 `HITCH_PROVIDER_BASE_URL` 指向实际模型与服务端点。`HITCH_PROVIDER_API` 可选 `openai-completions` 或 `anthropic-messages`。设置 `HITCH_PROVIDER_API_KEY=secret://provider_key`，并通过 Daemon 环境中的 `HITCH_SECRET_PROVIDER_KEY` 注入实际密钥。

用 `hitch agent` 查看当前引擎，也可在运行期间切换：

```sh
hitch agent
hitch agent --driver acp --preset antigravity
hitch agent --driver acp --preset codex
hitch agent --driver pi --model example-model --base-url https://provider.example/v1 --api-key secret://provider_key
```

使用 Pi 示例时请替换模型 ID 与端点。在 TUI 聊天框输入 `/agent` 查看引擎，输入 `/agent acp codex` 切换。Web Console 提供主 Agent 引擎选择器。主 Agent 有运行中的回合或待处理审批时，先结束回合、处理审批，再切换。

## 运行默认 Playbook

内置 `coder` 使用 `claude-code`，`reviewer` 使用 `codex`。在执行机器上准备两者的 ACP 命令，默认分别为 `claude-agent-acp` 和 `codex-acp`。`feature-delivery` 先生成方案并等待人工审批，通过后进入实现、验证和评审，驳回则取消任务。`quick-review` 直接从实现开始。两条流程都允许评审将任务退回修改。

```sh
hitch vault check
hitch play feature-delivery "补充使用示例"
hitch approvals
hitch approve <approval-id>
hitch reject <approval-id> -m "请缩小范围"
hitch play quick-review "修正使用示例"
hitch tasks
hitch logs <task-id>
hitch diff <task-id>
```

将占位 ID 换成 `approvals` 和 `tasks` 返回的值，对每条审批选择批准或驳回。`logs` 默认持续跟踪事件，加 `--no-follow` 可只查看已有记录。

## 已实现的模块与数据流

```mermaid
flowchart LR
    CLI[CLI / Ink TUI] --> D[Daemon]
    Web[Web Console] --> D
    Feishu --> Bridge[bot-bridge] --> D
    Worker[node-worker] <--> D
    D --> Agent[Main agent: ACP / Pi]
    D --> P[Playbook orchestrator]
    P --> Drivers[Agent drivers]
    P --> B[SQLite blackboard]
```

| 位置 | 职责 |
| --- | --- |
| `apps/cli`、`apps/web` | 命令行与 Ink TUI，以及支持聊天、任务查看和审批的 Web Console |
| `apps/bot-bridge` | 飞书消息与审批卡片通道 |
| `packages/daemon` | HTTP API、事件流、Web 静态托管与 Worker 注册 |
| `packages/main-agent`、`packages/core-orchestrator` | ACP/Pi 主 Agent、Playbook 阶段流转、审批门与复盘 |
| `packages/core-assets`、`packages/core-drivers` | 编译 Vault 资产，在任务工作树中运行 Agent 进程 |
| `packages/core-blackboard`、`packages/shared` | SQLite 任务与产物记录、黑板 MCP 及共享协议 Schema |
| `packages/node-worker`、`packages/seed` | 远程任务执行器与独立 Pi 逃生核 |
| `vault/` | 可编辑的角色、提示词、技能、MCP 注册表与 Playbook |

## 远程执行、飞书与发布

- **远程 Worker**：在第二台设备上构建仓库并准备角色 CLI。设置 `HITCH_NODE_ID`、`HITCH_DAEMON_URL` 和 Daemon 使用的 Bearer Token。确认 Daemon 监听地址可从该设备访问，在仓库根运行 `node packages/node-worker/dist/cli.js`，在控制端用 `hitch nodes` 查看注册结果。
- **飞书桥接**：按模板配置应用 ID、应用密钥、验证 Token 和审批群 ID，运行 `node apps/bot-bridge/dist/cli.js`。将飞书事件与卡片回调分别转发到桥接服务的 `/feishu/events` 与 `/feishu/card-actions`，默认本地端口为 7425。
- **Reflector 复盘**：向 `POST /api/reflector/run` 提交 `{}`，扫描近期失败、超时和费用信号。用 `GET /api/reflector/reports` 查看报告；若生成 Vault 改进分支，可审阅后再发布。
- **本地发布**：在干净的 `main` 上执行 `hitch promote <branch>`，为当前提交打 `stable/last-good` 标签，再合并、验证与构建。失败会恢复到标签。`hitch rollback` 会切至 `main`，硬重置到该标签并重新构建；请先保存本地工作。

[系统架构](./ARCHITECTURE.md) · [路线图](./ROADMAP.md) · [工程约定](./AGENTS.md) · [施工单](./docs/tickets/)
