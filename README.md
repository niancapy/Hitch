[English](./README.md) | [简体中文](./README.zh-CN.md)

# Hitch

Hitch runs a personal main agent and coordinates coding agents through playbooks. A local daemon serves the browser console and keeps CLI, terminal and remote workers on the same task and approval history.

## First run

Use Node.js 22+ with `node:sqlite` support, pnpm and Git. Run from the repository root in a POSIX shell. The shell function below invokes the CLI built from this checkout.

```sh
pnpm install && pnpm build && pnpm verify
hitch() { node apps/cli/dist/bin.js "$@"; }
hitch doctor
hitch daemon start
```

Open `http://127.0.0.1:7421`, or run `hitch` in an interactive terminal for the Ink TUI. `hitch doctor --json` reports Node, vault, Web build, CLI presets and local daemon health. A stopped daemon or missing optional agent CLI produces a warning. `hitch --help` lists commands and options.

For production, stop the dev daemon with `hitch daemon stop`, export `HITCH_MODE=prod` and start it again. Open `http://127.0.0.1:7420`. The daemon serves `apps/web/dist` and the API on the same port. If you configure `HITCH_AUTH_TOKEN`, supply the matching bearer token in Web connection settings and to clients. Export settings in the process environment before launch. [Configuration template](./.env.example)

## Windows desktop

On Windows x64, extract the entire `Hitch-win-x64.zip` archive to a writable folder. Keep `resources` alongside `Hitch.exe` and double-click the executable. The app requires Microsoft Edge WebView2 Runtime. Use the top-right engine menu to configure a model or local ACP tool. For coding tasks, install Git and browse to a local Git project. Playbooks with a verification step also require `pnpm verify` to work in that project.

Hitch connects to `127.0.0.1:7421` by default (`7420` in production, configurable with `HITCH_PORT`). If the service is offline, Hitch starts the bundled daemon with data under `%LOCALAPPDATA%\Hitch\runtime` by default. The daemon keeps running when you close the window. To stop the bundled service, run `.\node.exe apps/cli/dist/bin.js daemon stop` in PowerShell from the extracted `resources` folder.

Building from source also requires the .NET 10 SDK. After installing workspace dependencies, run `pnpm desktop:build` from the repository root to produce `dist/Hitch-win-x64.zip`. Run `pnpm desktop` to open the app.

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
    CLI[CLI / Ink TUI] --> D[Daemon]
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

[Architecture](./ARCHITECTURE.md) · [Roadmap](./ROADMAP.md) · [Contributor rules](./AGENTS.md) · [Implementation tickets](./docs/tickets/)
