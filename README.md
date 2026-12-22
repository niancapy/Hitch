<p align="center">
  <img src="./assets/hitch_github_readme_banner_light_16x9.jpg" alt="Hitch - Multi-Agent Workbench" width="100%" />
</p>

<p align="center">
  <strong>English</strong> · <a href="./README.zh-CN.md">简体中文</a>
</p>

# Hitch

Hitch runs a personal main agent and coordinates coding agents through playbooks. A local daemon serves the browser console and keeps CLI, terminal and remote workers on the same task and approval history.

## Install the desktop, CLI or server

| Component | Windows x64 | Linux x64 (glibc) |
| --- | --- | --- |
| Desktop | [Hitch-Desktop-Setup-win-x64.exe](https://github.com/niancapy/Hitch/releases/latest/download/Hitch-Desktop-Setup-win-x64.exe) | Connect from Windows over SSH |
| CLI and terminal UI | `Hitch-CLI-Setup-win-x64.exe` | `Hitch-CLI-linux-x64.tar.gz` |
| Standalone server and Web console | `Hitch-Server-Setup-win-x64.exe` | `Hitch-Server-linux-x64.tar.gz` |

Choose any one package. Both client installers include the server and Node.js. They install and start the server on first use. Clients share one process, database and vault. The server continues running after the desktop closes.

- **Windows** Run the installer. The default location is `%LOCALAPPDATA%\Programs\Hitch`. Open the desktop from Start after installing it. It requires Microsoft Edge WebView2 Runtime. After installing the CLI, run `hitch tasks` in a new terminal. All three packages provide `hitch-server`. Use `--silent` for unattended setup. With `--dir <path>`, launch `desktop\Hitch.exe`, `bin\hitch.cmd` or `bin\hitch-server.cmd` directly from that directory.
- **Linux** The bundled Node.js 26 runtime requires `libatomic.so.1`. Install `libatomic1` on Debian/Ubuntu or `libatomic` on Rocky/RHEL. Extract the chosen archive into its own empty directory, then run `sh install.sh` there. The script uses `flock` and installs to `~/.local/lib/hitch` with commands in `~/.local/bin`. If the shell cannot find the commands, run `export PATH="$HOME/.local/bin:$PATH"`. With `sh install.sh --dir <path>`, commands live in the specified directory's `bin/` folder.

Use `hitch-server status` to check the service, `hitch-server stop` to stop it, and `hitch-server ensure` to start or reuse it. Opening the local desktop or running a local task command also starts it on demand. Open `http://127.0.0.1:7421` in a browser. Production mode (`HITCH_MODE=prod`) uses 7420. Set `HITCH_PORT` to choose another port.

In Windows Desktop, select **检查更新** (Check for updates) at the bottom of the sidebar. After you confirm the version, Hitch downloads and verifies the package, installs it, and reopens Desktop. For the first upgrade from an older build, run the Desktop installer above.

Run `hitch update --check` to check the CLI version, `hitch update` to confirm an upgrade, or `hitch update --yes --restart` to upgrade and restart the CLI. For the server, use `hitch-server update --check` and `hitch-server update --yes`. Each component checks its own version and verifies the package SHA-256 before installation. To access private releases, install GitHub CLI and run `gh auth login` with an account that can read the repository.

Installed components keep the database and logs in `runtime/` and personal assets in `vault/` under `%LOCALAPPDATA%\Hitch` on Windows or `$XDG_DATA_HOME/hitch` (default `~/.local/share/hitch`) on Linux. To override the data directory, set the same `HITCH_DATA_DIR` before installing or launching each component. You can also set `HITCH_RUNTIME_DIR` and `HITCH_VAULT_DIR` individually.

Installed servers use `runtime/workspace/` for chats opened without a project. Local `hitch run` and `hitch play` default to the caller's current directory. Use `--cwd` to select the absolute project path for Git worktree tasks.

**Upgrading the workbench.** Let tasks finish and use the same directory and data settings. Every Windows package updates the shared Server, Node.js and Web UI. Desktop and CLI packages also update their respective clients. Setup closes local Hitch windows for that installation and restarts its idle service when needed. Run the same version again to repair files. Release installers block downgrades of the shared service. On Linux, run `hitch-server stop` and install the new Server package on the server host. The CLI reuses the installed Server runtime. If it is older than Node.js 26, upgrade Server first. For SSH connections, upgrade the remote server.

**Uninstalling on Windows.** Open Installed apps or Programs and Features and select Hitch Desktop, Hitch CLI or Hitch Server. The default directory gets these entries even with `--silent --dir`. A new custom directory is portable. In any installation directory, open `Uninstall.exe` to choose a component or run `.\Uninstall.exe --uninstall desktop --silent` (also accepts `cli` or `server`). The shared service stays until you remove the last component. Your database, personal vault and other user data are preserved.

For the portable Windows v0.1.0 build, close the desktop and run `.\node.exe apps/cli/dist/bin.js daemon stop` from its `resources` directory. Keep the existing runtime directory. If you customized `resources\vault`, copy it to your data directory as `vault` before first launch or set `HITCH_VAULT_DIR` to its absolute path.

## Work on a remote host over SSH

1. Install the server on the remote host and check the port with `hitch-server status`. The built-in playbooks require a Git checkout with a local `main` branch, the relevant ACP tools, and a working `pnpm verify` on that host.
2. Use the system OpenSSH client. Verify the host key with `ssh user@host` or `ssh -p 2222 user@host` for SSH on port 2222. Configure a key or ssh-agent for noninteractive access. SSH config aliases work too. Use `--ssh-port` for SSH and `--remote-port` for the Hitch service on the remote loopback address.
3. In the desktop toolbar choose “连接 SSH…”, enter the target and remote service port, then select the project by its absolute path on that host. Choose “断开并返回本机” to return to your computer or “重新连接” to reconnect. Reconnecting to the same server instance in the same window restores your sign-in and unsent drafts.

```sh
hitch --ssh user@host daemon status
hitch --ssh user@host tasks
hitch --ssh user@host play quick-review "Add a usage example" --cwd /srv/project
hitch --ssh staging --ssh-port 2222 --remote-port 7420 --identity ~/.ssh/id_ed25519 tui
```

Launch the desktop directly with `Hitch.exe --ssh user@host --remote-port 7421`. The CLI accepts `HITCH_SSH` for the target. Both clients accept `HITCH_SSH_CONFIG` for a custom SSH configuration file. The SSH port defaults to your OpenSSH configuration. For a server requiring authentication, supply `HITCH_AUTH_TOKEN` to the CLI or edit the current connection's token under Settings → Runtimes in the desktop. Remote windows use isolated private browsing sessions. Run `hitch-server` on the server host to manage the process.

## Assign board cards to bots

1. In **任务看板 → Bot 管理**, create a bot, select a specialist that uses a Git worktree and bind one or more repositories on the server. The bundled `coder` needs `claude-agent-acp` on that machine. Each repository needs a local `main` branch.
2. Choose **新建卡片** and enter a goal and acceptance criteria. Cards start in **待排期**. Move one to **待办** to start work. An enabled bot bound to that project claims it when capacity is available. You can assign a particular bot. Each bot works on one card at a time across its projects.
3. Successful work moves to **待审核**. Open the card to inspect changes and logs, approve it, request changes with a reason, or ask the main agent to review it. Enable automatic review per bot if desired. A failed review stays available for manual review or retry. Rescheduling a returned card reuses its worktree and passes along the feedback. Acceptance marks the card done and leaves merging to you.

```sh
hitch bot add Worker coder /srv/web /srv/api
hitch bots
hitch board add "Keyboard navigation" "Support arrow keys and test focus" --cwd /srv/web --ready
hitch board --json
hitch board review CARD_ID
hitch --ssh user@host board
```

Use `--auto-review` with `bot add`, or `--bot BOT_ID` with `board add`. Use `hitch board todo CARD_ID` to schedule work, `hitch board backlog CARD_ID` to withdraw a waiting card, and `hitch board approve CARD_ID` or `hitch board reject CARD_ID -m "reason"` for manual review. Pause or resume claims with `hitch bot pause BOT_ID` and `hitch bot resume BOT_ID`. All board and bot commands accept `--ssh` and use paths on the server.

## Run from source

Use Node.js 26+ with `node:sqlite` support, pnpm 12.30.1 and Git. Run from the repository root in a POSIX shell. The shell function below invokes the CLI built from this checkout.

```sh
pnpm install && pnpm build && pnpm verify
hitch() { node apps/cli/dist/bin.js "$@"; }
hitch doctor
hitch daemon start
```

Open `http://127.0.0.1:7421`, or run `hitch` in an interactive terminal for the Ink TUI. `hitch doctor --json` reports Node, vault, Web build, CLI presets and local daemon health. A stopped daemon or missing optional agent CLI produces a warning. `hitch --help` lists commands and options.

For production, stop the dev daemon with `hitch daemon stop`, export `HITCH_MODE=prod` and start it again. Open `http://127.0.0.1:7420`. The daemon serves `apps/web/dist` and the API on the same port. If you configure `HITCH_AUTH_TOKEN`, supply the matching bearer token in Web connection settings and to clients. Export settings in the process environment before launch. [Configuration template](./.env.example)

On Windows x64 with the .NET 10 SDK, run `pnpm package:win` (or `pnpm desktop:build`) to build all three installers. Run `pnpm desktop` to start the desktop. Run `pnpm package:linux` to build the Linux archives. Windows packages bundle the build host’s Node.js. CI uses 26.15.1. Linux packaging downloads Node.js 26.15.1 with curl, verifies its SHA-256 checksum and extracts it with xz-capable tar. Outputs are in `dist/`.

## Terminal chat

Run `hitch tui` with the daemon running. Your prompts appear on a shaded line. Replies stream as Markdown, with tool activity and a short preview of thought updates when the agent supplies them. You can draft the next message while a reply is streaming.

| Action | Keys or command |
| --- | --- |
| Send a message or insert a new line | `Enter` or `Ctrl+J` |
| Recall a prompt or return to your draft | `↑` or `↓` |
| Browse and complete commands | `/`, then `↑` or `↓` and `Tab` |
| Interrupt the current reply | `Esc` in the chat input |
| Scroll through messages | `PgUp` or `PgDn` |
| List sessions and restore the latest 50 messages | `/sessions`, then `/use <id>` |
| Show shortcuts or exit the TUI | `/help` or `/quit` |

## Workspace checks

Run `pnpm typecheck` or `pnpm verify` from the root. Both build the workspace dependencies once in dependency order, plus `@hitch/seed` for its Windows test helper, before running parallel type checks. `verify` also runs the tests. Keep package-level `typecheck` scripts read-only: concurrent `tsup --clean` builds can remove declarations another package is reading.

For a single package after a fresh install or a dependency change, build its dependencies first: `pnpm --filter "@hitch/core-drivers^..." build && pnpm --filter @hitch/core-drivers typecheck`.

## Choose the main agent

The shipped main role selects Pi. Until a provider is configured or an ACP preset is selected, the daemon can serve the console with the main agent unconfigured. For ACP, install and authenticate the target CLI locally. To select it at startup, export `HITCH_MAIN_DRIVER=acp` and `HITCH_MAIN_CLI_PRESET=antigravity` (or `codex`) before starting the daemon.

For Pi, set `HITCH_MAIN_DRIVER=pi`, `HITCH_PROVIDER_MODEL` and `HITCH_PROVIDER_BASE_URL` to your provider's model ID and endpoint. Choose `openai-completions` or `anthropic-messages` with `HITCH_PROVIDER_API`. Set `HITCH_PROVIDER_API_KEY=secret://provider_key` and inject the actual key through `HITCH_SECRET_PROVIDER_KEY` in the daemon environment.

Inspect or switch the running engine with `hitch agent`:

```sh
hitch agent
hitch agent --driver acp --preset antigravity
hitch agent --driver acp --preset codex
hitch agent --driver pi --model example-model --base-url https://provider.example/v1 --api-key secret://provider_key
```

Replace the Pi example model and endpoint before use. In TUI chat, `/agent` shows the engine and `/agent acp codex` switches it. In the Web Console, open the main-agent engine selector. Finish the current turn and resolve pending agent approvals before switching.

## Run a playbook

The bundled `coder` uses `claude-code` and `reviewer` uses `codex`. Set up their ACP commands on the execution host (`claude-agent-acp` and `codex-acp` by default). `feature-delivery` creates a plan and waits for approval. Approval starts implementation, verification and review. Rejection cancels the task. `quick-review` starts at implementation. Either reviewer can send work back for changes.

```sh
hitch vault check
hitch play feature-delivery "Add a usage example"
hitch approvals
hitch approve <approval-id>
hitch reject <approval-id> -m "Revise the scope"
hitch play quick-review "Correct the usage example"
hitch tasks
hitch logs <task-id>
hitch diff <task-id>
```

Substitute the IDs returned by `approvals` and `tasks`. Choose one decision per approval. `logs` follows events by default, and `--no-follow` prints the available history.

## Packages and data flow

```mermaid
flowchart LR
    CLI[CLI / Ink TUI] -->|Local or SSH| D[Daemon]
    Desktop[Windows desktop] -->|Local or SSH| D
    Web[Web Console] --> D
    Feishu --> Bridge[bot-bridge] --> D
    Worker[node-worker] <--> D
    D --> Agent[Main agent: ACP / Pi]
    D --> P[Playbook orchestrator]
    P --> Drivers[Agent drivers]
    P --> B[SQLite blackboard]
```

| Location | Implemented responsibility |
| --- | --- |
| `apps/cli`, `apps/web` | Command line and Ink TUI, browser console for chat, task inspection and approvals |
| `apps/desktop`, `apps/installer` | Windows desktop, local and SSH connections, offline component installers |
| `apps/bot-bridge` | Feishu channel adapter for messages and approval cards |
| `packages/daemon` | HTTP API, event stream, Web hosting and worker registration |
| `packages/main-agent`, `packages/core-orchestrator` | ACP/Pi main agent, playbook stages, approval gates and reflector |
| `packages/core-assets`, `packages/core-drivers` | Compile vault assets and launch agent processes in task worktrees |
| `packages/core-blackboard`, `packages/shared` | SQLite task and artifact records, blackboard MCP and shared protocol schemas |
| `packages/node-worker`, `packages/seed` | Remote job executor and standalone Pi recovery agent |
| `vault/` | Editable roles, prompts, skills, MCP registry and playbooks |

## Other entry points

- **Remote worker.** On another device with a built checkout and the role CLIs, set `HITCH_NODE_ID`, `HITCH_DAEMON_URL` and the daemon's bearer token. Ensure the daemon listens on a reachable address. Run `node packages/node-worker/dist/cli.js` from the checkout. Inspect registration with `hitch nodes`.
- **Feishu.** Set the app ID, app secret, verification token and approval chat ID from the template. Run `node apps/bot-bridge/dist/cli.js`. Route the Feishu event and card-action callbacks to `/feishu/events` and `/feishu/card-actions` on the bridge (default local port 7425).
- **Reflector.** `POST /api/reflector/run` with `{}` to scan recent run history for failures, timeouts and cost signals. `GET /api/reflector/reports` lists reports. Review proposed vault changes on their branch before promotion.
- **Local release.** From clean `main`, `hitch promote <branch>` tags `stable/last-good`, merges, verifies and builds. Failure restores the tag. `hitch rollback` checks out `main`, hard-resets it to that tag and rebuilds. Save local work before rollback.

[Architecture](./ARCHITECTURE.md) · [Roadmap](./ROADMAP.md) · [Contributor rules](./AGENTS.md) · [Implementation tickets](./docs/tickets/) · [Brand guidelines (Chinese)](./docs/brand/BRAND_GUIDELINES.md)
