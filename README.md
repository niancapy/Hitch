[English](./README.md) | [简体中文](./README.zh-CN.md)

# Hitch

Hitch is a personal Multiharness designed around `@earendil-works/pi-agent-core`. The planned main agent will remember preferences across conversations and delegate coding tasks to different command-line agents through the Agent Client Protocol (ACP). Roles, skills, prompts and MCP configuration live in a Git-backed asset vault. The design extends execution to multiple devices and pairs an independent seed agent with a blue-green promotion and rollback workflow.

**Phase 0 · Ticket 0.1 complete.** This checkout contains the workspace foundation, example assets and local release scripts. The agent runtime and user-facing commands are planned.

## Planned hub-and-spoke architecture

| Layer | Responsibility |
| --- | --- |
| 1 · Clients | The CLI, web app and chat bridges connect to the daemon over HTTP or WebSocket. |
| 2 · Control plane | The orchestrator runs the playbook state machine and enforces approval gates. The daemon handles cursor-based WebSocket synchronization and node registration. |
| 3 · Assets | A compiler turns vault roles, skills and prompts into configuration for each agent. |
| 4 · Execution | ACP drivers launch agents in isolated Git worktrees. Node workers run tasks on other devices. |
| 5 · State and models | A SQLite blackboard records tasks and handoffs. Magpie handles model routing. |

## Repository layout

- `docs/tickets/` contains implementation specifications.
- `vault/` contains example roles, prompts, skills and an MCP registry.
- `scripts/` contains the promotion and rollback scripts.
- The root contains pnpm workspace, TypeScript and Vitest configuration. The roadmap reserves `packages/` for runtime components and `apps/` for clients.

## Local development

Use Node.js 22 or later and pnpm. From the repository root, run:

```sh
pnpm install
pnpm verify
pnpm build
```

`verify` runs workspace packages’ typecheck and test scripts where present. `build` runs their build scripts. Ticket 0.1 has no application packages to check or build.

For a local release, `pnpm promote <branch>` requires a clean checkout of `main`. It tags the current commit as `stable/last-good`, merges the branch, verifies and builds. A failed merge, check or build restores the tag. `pnpm rollback` checks out `main`, hard-resets it to that tag and rebuilds, discarding tracked working changes.

## Roadmap

| Phase | Deliverable |
| --- | --- |
| 0 · Foundation | Ticket 0.1 complete. Shared schemas, worktree management, an ACP driver and the Pi seed agent are next. |
| 1 · Planned | SQLite blackboard and MCP tools for cross-agent handoffs. |
| 2 · Planned | Asset compiler and interchangeable CLI drivers for coding and review. |
| 3 · Planned | Main agent, daemon and playbooks with human approval stages. |
| 4 · Planned | CLI, web dashboard and messaging bridges. |
| 5 · Planned | Remote node scheduling and review of failed tasks to improve skills and prompts. |

## Documentation

- [Architecture, schemas and CLI design](./ARCHITECTURE.md)
- [Milestones and self-hosting criteria](./ROADMAP.md)
- [Repository rules for contributors and agents](./AGENTS.md)
- [Implementation tickets](./docs/tickets/)
