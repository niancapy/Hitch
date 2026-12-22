<p align="center">
  <img src="./assets/hitch_github_readme_banner_light_16x9.jpg" alt="Hitch - 多 Agent 协作工具" width="100%" />
</p>

<p align="center">
  <a href="./README.md">English</a> · <strong>简体中文</strong>
</p>

# Hitch

Hitch 用主 Agent 处理日常事务，用 Playbook 编排编码与评审。Daemon 在同一端口提供 Web Console 和任务 API。CLI、终端界面与远程 Worker 共享任务记录和审批结果。

## 安装桌面端、CLI 或服务端

| 组件 | Windows x64 | Linux x64（glibc） |
| --- | --- | --- |
| 桌面端 | [Hitch-Desktop-Setup-win-x64.exe](https://github.com/niancapy/Hitch/releases/latest/download/Hitch-Desktop-Setup-win-x64.exe) | 可从 Windows 通过 SSH 连接 |
| 命令行与终端界面 | `Hitch-CLI-Setup-win-x64.exe` | `Hitch-CLI-linux-x64.tar.gz` |
| 独立服务与 Web 工作台 | `Hitch-Server-Setup-win-x64.exe` | `Hitch-Server-linux-x64.tar.gz` |

任选一个包即可开始。客户端安装包内置服务和 Node.js。首次安装会自动安装并启动服务。多个客户端共享这一进程、任务数据库和配置。关闭窗口后，服务继续运行。

- **Windows** 双击安装包，默认安装到 `%LOCALAPPDATA%\Programs\Hitch`。安装桌面端后从开始菜单打开 Hitch，需要 Microsoft Edge WebView2 Runtime。安装 CLI 后新开终端运行 `hitch tasks`。三个包都提供 `hitch-server`。静默安装可加 `--silent`。用 `--dir <目录>` 指定位置时，直接运行该目录下的 `desktop\Hitch.exe`、`bin\hitch.cmd` 或 `bin\hitch-server.cmd`。
- **Linux** 内置的 Node.js 26 需要 `libatomic.so.1`，Debian/Ubuntu 请安装 `libatomic1`，Rocky/RHEL 请安装 `libatomic`。将所选包解压到独立空目录，进入该目录执行 `sh install.sh`。安装脚本使用 `flock`，默认安装到 `~/.local/lib/hitch`，命令位于 `~/.local/bin`。若终端找不到命令，运行 `export PATH="$HOME/.local/bin:$PATH"`。使用 `sh install.sh --dir <目录>` 时命令位于该目录下的 `bin/`。

用 `hitch-server status` 查看服务，`hitch-server stop` 停止，`hitch-server ensure` 启动或复用。打开本机工作台或执行本机任务命令也会按需启动服务。浏览器可访问 `http://127.0.0.1:7421`。生产模式 `HITCH_MODE=prod` 使用 7420，`HITCH_PORT` 可指定其他端口。

在 Windows 桌面端左下角点击**检查更新**。确认版本后，Hitch 会下载并校验安装包，自动安装并重新打开桌面端。首次从旧版升级需先安装上表中的桌面端安装包。

运行 `hitch update --check` 查看 CLI 更新，运行 `hitch update` 交互确认升级，或运行 `hitch update --yes --restart` 自动升级并重启 CLI。服务端使用 `hitch-server update --check` 和 `hitch-server update --yes`。各组件独立检查版本，安装前均校验 SHA-256。访问私有 Release 时，请先安装 GitHub CLI 并用有仓库读取权限的账号执行 `gh auth login`。

安装版将数据库和日志存放在数据目录的 `runtime/`，个人资产存放在 `vault/`。数据目录默认为 Windows 的 `%LOCALAPPDATA%\Hitch` 或 Linux 的 `$XDG_DATA_HOME/hitch`（默认 `~/.local/share/hitch`）。使用自定义目录时，在各组件安装和启动前设置相同的 `HITCH_DATA_DIR`。也可分别指定 `HITCH_RUNTIME_DIR` 和 `HITCH_VAULT_DIR`。

安装版普通对话留空项目目录时使用 `runtime/workspace/`。执行本机 `hitch run` 或 `hitch play` 时默认使用当前目录。需要 Git 工作树的任务可通过 `--cwd` 指定项目绝对路径。

**升级工作台**时，先等任务结束，沿用原安装目录和数据设置。三个 Windows 包都会更新共享服务、Node.js 和 Web 界面。桌面端和 CLI 包还会更新对应客户端。安装器会关闭该目录的桌面窗口，按需重启已空闲的服务。同版本可重新安装修复文件，正式版会阻止共享服务降级。Linux 请在服务所在机器上运行 `hitch-server stop` 后安装新版服务端。CLI 会复用已安装服务端的 Node.js，低于 26 时须先升级服务端。通过 SSH 连接时，在远端升级服务。

**Windows 卸载**可在「已安装的应用」或「程序和功能」选择 Hitch Desktop、Hitch CLI 或 Hitch Server。显式使用 `--silent --dir` 指向默认目录仍会登记，新建的自定义目录采用便携模式。在任一安装目录双击 `Uninstall.exe` 可选择组件，也可运行 `.\Uninstall.exe --uninstall desktop --silent` 静默卸载，组件名也可填 `cli` 或 `server`。卸载最后一个组件时才会移除共享服务。数据库、个人资产和其他用户数据始终保留。

从 Windows v0.1.0 便携版升级时，先退出桌面端，在旧版 `resources` 目录运行 `.\node.exe apps/cli/dist/bin.js daemon stop`。保留原运行数据目录。如定制过 `resources\vault`，首次启动前将它复制为数据目录下的 `vault`，或将 `HITCH_VAULT_DIR` 设为它的绝对路径。

## 通过 SSH 操作远程机器

1. 在远端安装服务端，执行 `hitch-server status` 核对服务端口。内置 Playbook 需要远端 Git 仓库有本地 `main` 分支，执行机器上已配置所需的 ACP 工具并能在项目中运行 `pnpm verify`。
2. 客户端使用系统 OpenSSH。先用 `ssh user@host` 核对主机指纹，若 SSH 端口为 2222 则用 `ssh -p 2222 user@host`。配置密钥或 ssh-agent 以便非交互登录。支持 SSH 配置别名。`--ssh-port` 指定 SSH 端口，`--remote-port` 指定远端回环地址上的 Hitch 服务端口。
3. 桌面端点「连接 SSH…」，填入目标和远端服务端口。项目目录填写远端绝对路径。用「断开并返回本机」切回本机，或用「重新连接」恢复断开的隧道。在同一窗口重连同一个服务实例时，桌面端会恢复登录状态和未发送的草稿。

```sh
hitch --ssh user@host daemon status
hitch --ssh user@host tasks
hitch --ssh user@host play quick-review "补充使用示例" --cwd /srv/project
hitch --ssh staging --ssh-port 2222 --remote-port 7420 --identity ~/.ssh/id_ed25519 tui
```

可用 `Hitch.exe --ssh user@host --remote-port 7421` 直接打开远端。CLI 支持用 `HITCH_SSH` 指定目标，两个客户端都可用 `HITCH_SSH_CONFIG` 选择 SSH 配置文件。SSH 端口默认读取系统 SSH 配置。若服务开启认证，CLI 通过 `HITCH_AUTH_TOKEN` 提供服务令牌，桌面端在「设置 → 运行时」中编辑当前连接的令牌。远端窗口使用独立的临时浏览会话。管理服务进程请在服务所在机器上运行 `hitch-server`。

## 用 Bot 领取看板任务

1. 打开「任务看板 → Bot 管理」，创建 Bot，选择使用独立 Git 工作树的施工角色，绑定服务端的一个或多个 Git 项目。内置 `coder` 需要在服务所在机器上配置 `claude-agent-acp`，每个项目都需要本地 `main` 分支。
2. 点「新建卡片」填写目标和验收要求。卡片默认进入「待排期」，移入「待办」后，有空位时由已绑定该项目的启用 Bot 自动领取。也可指定 Bot。每个 Bot 跨项目同时施工一张卡片。
3. 施工成功后卡片进入「待审核」。打开卡片查看差异和日志，可人工通过、填写理由退回或交给主 Agent 审核。每个 Bot 可单独开启自动送审。审核执行失败时仍可重试或人工验收。退回后重新排期会沿用原工作树并带上反馈。验收通过后卡片标记为完成，分支由你决定何时合并。

```sh
hitch bot add 开发助手 coder /srv/web /srv/api
hitch bots
hitch board add "键盘导航" "支持方向键切换并测试焦点恢复" --cwd /srv/web --ready
hitch board --json
hitch board review CARD_ID
hitch --ssh user@host board
```

`bot add` 可加 `--auto-review` 开启自动送审，`board add` 可加 `--bot BOT_ID` 指定 Bot。用 `hitch board todo CARD_ID` 排期，`hitch board backlog CARD_ID` 撤回等待中的卡片。人工审核用 `hitch board approve CARD_ID` 或 `hitch board reject CARD_ID -m "退回原因"`。用 `hitch bot pause BOT_ID` 和 `hitch bot resume BOT_ID` 暂停或恢复领卡。看板和 Bot 命令均支持 `--ssh`，项目路径使用服务端绝对路径。

## 从源码启动

准备支持 `node:sqlite` 的 Node.js 26+、pnpm 12.30.1 和 Git。在仓库根目录打开 POSIX shell。下面的 `hitch` 函数调用当前仓库构建出的 CLI。

```sh
pnpm install && pnpm build && pnpm verify
hitch() { node apps/cli/dist/bin.js "$@"; }
hitch doctor
hitch daemon start
```

浏览器打开 `http://127.0.0.1:7421`，或在交互式终端运行 `hitch` 进入 Ink TUI。`hitch doctor --json` 可查看 Node、Vault、Web 构建、CLI 预设及本地 Daemon 的检查结果。首次启动前 Daemon 未运行或缺少可选 CLI 时会显示警告。完整命令与参数见 `hitch --help`。

使用生产模式时，先运行 `hitch daemon stop` 停止开发实例，执行 `export HITCH_MODE=prod` 后重新启动，再打开 `http://127.0.0.1:7420`。Daemon 在同一端口托管 `apps/web/dist` 与 API。启用 `HITCH_AUTH_TOKEN` 时，在 Web 连接设置和客户端填写相同的 Bearer Token。各进程启动前按需导出环境变量。[配置模板](./.env.example)

在装有 .NET 10 SDK 的 Windows x64 上运行 `pnpm package:win`（或 `pnpm desktop:build`）生成三个安装包，运行 `pnpm desktop` 启动桌面端。运行 `pnpm package:linux` 生成两种 Linux 安装包。Windows 包使用构建机上的 Node.js，CI 固定为 26.15.1。Linux 打包时用 curl 下载 Node.js 26.15.1，校验 SHA-256 后用支持 xz 的 tar 解包。产物均在 `dist/`。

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
    CLI[CLI / Ink TUI] -->|本机或 SSH| D[Daemon]
    Desktop[Windows 桌面端] -->|本机或 SSH| D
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
| `apps/desktop`、`apps/installer` | Windows 工作台、本机及 SSH 连接、离线组件安装 |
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

[系统架构](./ARCHITECTURE.md) · [路线图](./ROADMAP.md) · [工程约定](./AGENTS.md) · [施工单](./docs/tickets/) · [品牌视觉规范](./docs/brand/BRAND_GUIDELINES.md)
