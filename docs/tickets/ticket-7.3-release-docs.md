# Ticket 7.3 · Release documentation

Baseline `79e7e01` includes the bundled playbooks and daemon Web hosting. The English and Chinese READMEs now walk through building the checkout, checking it with `doctor`, opening the Web Console or TUI, configuring a main agent and following a playbook through review.

| Checked surface | Source and result |
| --- | --- |
| Configuration template | `apps/*/src` and `packages/*/src` read 39 literal environment names. The template also shows all 14 named driver overrides and examples of `HITCH_SECRET_<NAME>` resolution. The executor supplies `HITCH_MCP_SERVERS` to children internally. |
| Main agent | Checked daemon startup, Pi provider parsing and `core-drivers/src/presets.ts`. Five presets support ACP. Antigravity and Codex also have PTY fallback. |
| User commands | Checked the built CLI's `--help`, the TUI chat parser and Web engine selector. The implemented TUI command is `/agent`. |
| Playbooks | Checked `vault/playbooks/*.yaml` and both specialist roles for command prerequisites, approval IDs, rejection, verification and the review loop. |
| Other entry points | Checked `node-worker` options, the Feishu bridge (`apps/bot-bridge`) config and callbacks, reflector HTTP routes and both release scripts. |

Local smoke check in a dedicated worktree: `hitch doctor --json` completed, `hitch daemon start` launched the built daemon on a spare loopback port, the Web root returned HTTP 200, `hitch vault check` returned `ok: true`, and `hitch daemon stop` stopped the test instance. The external model, remote device and Feishu tenant were outside this offline check.
