<p align="center">
  <img src="./assets/hitch_github_readme_banner_en_light_16x9.jpg" alt="Hitch — Cross-device Agent Workbench" width="100%" />
</p>

<p align="center">
  <strong>English</strong> · <a href="./README.zh-CN.md">简体中文</a>
</p>

# Hitch — Cross-device Agent Workbench

One Rust binary (`hitchd`) owns execution, approvals, Git checkpoints, and encrypted peer routing on every machine; a thin Web PWA / Tauri v2 client projects state with zero local side effects.

> **Status:** Hitch v2.0 is in active pre-release (`2.0.0-alpha.1`), continuously verified by **Windows and Linux GitHub Actions CI** (Rust workspace, Web/UI-Core, Tauri desktop host, and packaging regression tests) with **Windows / macOS / Linux** multi-platform release packaging via `release.yml`. The legacy TypeScript v0.4 codebase is archived on the `legacy/v0.4-ts` branch.

## Architecture at a Glance

```mermaid
flowchart LR
  subgraph Client["Thin Client (Pure UI Projection)"]
    UI["Web PWA & Tauri v2 Desktop"]
  end

  subgraph Local["Local hitchd (Single Rust Binary · 127.0.0.1:9400)"]
    GW["Local WS Gateway · JSON-RPC 2.0 + Binary PTY"]
    subgraph Ctrl["Control & Autonomy Track (Zero PTY)"]
      ACP["hitchd-acp · Codex / Claude Code / Antigravity / Hitch Agent / Pi / Custom ACP"]
      ORCH["hitchd-orchestrator · Approvals · Workers · Board"]
    end
    subgraph Term["Interactive Terminal Track (Isolated PTY)"]
      PTY["hitchd-pty · ConPTY/PTY · 2 MiB Ring Buffer · Never in SQLite"]
    end
    SAFE["hitchd-workspace · Pre-Turn Shadow Git Snapshots & Leases"]
    STORE["hitchd-storage · SQLite WAL · Live .env Secret Redaction"]
    GW --> ACP
    GW --> ORCH
    GW --> PTY
    ACP --> SAFE
    ACP --> STORE
    ORCH --> STORE
  end

  subgraph Mesh["Peer Mesh (hitchd-mesh · Ed25519 + Noise)"]
    NET["Direct WS / SSH -L / stdio-bridge / 1-Hop Trusted Relay / Blind Relay"]
  end

  subgraph Remote["Remote hitchd Node (Linux / macOS / Windows)"]
    RNODE["Remote Engines · Synced Worktree · Remote PTY"]
  end

  UI <--> GW
  GW <--> NET
  NET <--> RNODE
```

- **Strict dual-track isolation**: Chat, approvals, autonomous workers, and board dispatch run exclusively over JSON-RPC 2.0 / JSONL (`hitchd-acp`, zero PTY screen-scraping). Human shells and opt-in TUI workers live strictly inside `hitchd-pty` + `@hitch/ui-terminal`, with raw bytes capped in an in-memory ring buffer and never persisted to SQLite.
- **Thin TypeScript shell**: The Web and Tauri v2 frontends never spawn subprocesses, touch Git/SSH/SQLite, or hold state machines — every invariant is enforced in Rust.

## 5-Minute Quickstart

### Run from source (single binary with embedded Web UI)

Requires **Rust (stable)** (matching CI, edition 2024), **Node.js ≥ 26**, and **pnpm 12.30.1**.

```sh
git clone https://github.com/niancapy/Hitch.git
cd Hitch
pnpm install --frozen-lockfile
pnpm --filter @hitch/web build          # Embedded into hitchd via rust-embed
cargo run -p hitchd-bin --release -- up
```

The `hitchd up` command starts or reuses the local gateway, prints the workbench URL (default `http://127.0.0.1:9400`) and tries to open it in a browser when run interactively. Use `--no-open` on a headless machine or `--background` to start the system service.

Run these commands in another terminal. On Windows, use `.\target\release\hitchd.exe`.

```sh
./target/release/hitchd status        # Gateway health and enabled engines
./target/release/hitchd status --json
./target/release/hitchd probe         # Inspect local agent CLIs
```

### Connect a second machine

Open **Remote Hosts** (网格主机) and choose a connection method.

1. **SSH bootstrap** scans `~/.ssh/config`, verifies the host key, installs and self-tests the remote binary, then exchanges Ed25519 keys. SSH needs non-interactive login (`BatchMode=yes`). For automatic installation or upgrades on Linux or macOS (x64 or arm64), stage `HITCH_HOME/cache/bins/hitchd-<triple>` locally. Choose **SSH -L** to forward a dedicated loopback listener serving only `/mesh`. Use **SSH Stdio** for hosts that require `ProxyCommand`.
2. **Direct pairing** uses a signed, single-use `hitch://pair?...` link valid for five minutes. On a LAN or Tailscale host, start `hitchd daemon --mesh-listen <reachable-IP>:9401` and run `hitchd pair` in another terminal. The local Web endpoint stays on loopback.
3. **Blind relay** connects peers through a self-hosted `hitchd relay`. Configure credentials and TLS with the Docker Compose and Caddy files in [deploy/relay/](./deploy/relay/), then exchange a relay invitation in Remote Hosts.

For per-device engine toggles, budgets, and auto-allow prefixes, see [docs/examples/node.local.example.toml](./docs/examples/node.local.example.toml).

## Zero-Intrusion & Local Privacy Guarantees

Hitch is designed to wrap your existing tools without hijacking them or leaking your secrets:

1. **Isolated agent settings.** Hitch builds its integrated agent on Pi. The engine picker shows **Hitch Agent** for that agent and **Pi** for your local installation. Hitch Agent uses `~/.hitch/runtimes/pi/agent-dir`. Pi runs with `--no-session` and a temporary writable copy of `~/.pi/agent` under `~/.hitch/runtimes/pi/system-mirror/`. Hitch reads the original directory in read-only mode and removes the copy on exit. Set `HITCH_HOME` to relocate Hitch data.
2. **Secrets stay local — live `.env` redaction on thread & worker output:** API keys, `identity.key`, `node.local.toml`, and `state.sqlite` belong strictly to their host node and are never replicated to `mesh_oplog`. Settings queries return `has_api_key` booleans only. Before every turn, Hitch loads literal values from workspace `.env*` files alongside built-in credential patterns (`sk-*`, `AIza*`, `ghp_`/`github_pat_*`, `AKIA*`, `xox*`, PEM private keys, `Bearer`) and replaces matches with `[REDACTED]` in real time across **recognized thread events and worker collaboration outputs** before persistence, broadcast, or remote forwarding *(raw PTY terminal byte streams and Git snapshots of non-ignored workspace files are outside redaction scope)*.
3. **Pre-turn Shadow Git snapshots with per-turn rollback:** Before every turn mutates a Git workspace, `hitchd-workspace` writes a tree snapshot via an in-memory index under `refs/hitch/checkpoints/` — **never moving your branch `HEAD`, never touching your staging index or commit history**. Rolling back to a checkpoint restores the working tree to that snapshot's state and may delete non-ignored files created after the target snapshot (including files added in later turns or manually).

## Core capabilities

- **Startup and diagnostics.** `hitchd up` opens the workbench. `hitchd status` reports gateway availability and enabled engines, with `--json` for scripts.
- **Desktop window controls.** Windows and Linux use the Hitch title bar after the desktop host and Web UI complete their handshake. macOS integrates the workbench header with the native title bar, window controls and menu bar.
- **Cross-device routing.** Route probes, settings, remote terminals, incremental workspace sync and redacted output by `target_node_id`. Transport options include direct WebSocket, SSH `-L` to a dedicated `/mesh` listener, SSH stdio, a trusted one-hop peer and a self-hosted blind relay. With `hitchd relay`, peers authenticate and encrypt traffic end to end. The relay forwards opaque records. [Relay deployment guide](./deploy/relay/README.md)
- **Resumable Streaming & 0ms Optimistic UI:** Thread events are monotonically sequenced by `(thread_id, seq)` in SQLite WAL; reconnecting clients resume from `after_seq` without drops or duplicates. Includes an editable message queue, streaming Markdown with syntax highlighting, and instant optimistic interactions.
- **Pre-Turn Git Snapshots & Inline Diff Review:** Inspect workspace diffs hunk-by-hunk via `git2`, attach multi-file inline comments (`Annotate AI Diff`) to feed structured review batches back into the thread, or roll back to any prior turn's Shadow Git tree (restoring the working tree to that snapshot's state and potentially deleting non-ignored files created after the target snapshot, including files added in later turns or manually).
- **Unified Structured Approvals Above the Composer:** Tool permission prompts converge in `ThreadApprovalBar` and a cross-thread Inbox (with native desktop notifications in Tauri v2). Denying a tool returns structured `reject_once` so the agent can adjust in the same turn instead of aborting the whole session, with per-approval draft preservation across refreshes and breakpoints.
- **Engine scheduling.** Enable Codex, Claude Code, Antigravity, Hitch Agent, Pi and custom ACP adapters per device. Hitch Agent is built on Pi. Both engines have separate configuration, health probes and quota cooldowns. Worker profiles define fallback chains.
- **Lazy Engineering Terminals & Multi-Worker Orchestration:** Open native local or remote shells and opt-in TUI workers on demand (zero console window flash on Windows ConPTY, full process-tree cleanup via `JobObject` / `killpg`). Coordinate specialized `WorkerProfile` runs, task handoffs, board DAG gates, depth-capped sub-workers (max depth 2, physically stripped of orchestration MCPs), A/B dual-slot self-healing upgrades (`hitchd promote --self-test --watch`), and cross-node trace waterfalls.

## Prebuilt Releases & Packaging

The automated release pipeline ([`.github/workflows/release.yml`](./.github/workflows/release.yml) + [`scripts/package-release.mjs`](./scripts/package-release.mjs)) builds version-locked installers and headless daemons with unified `SHA256SUMS.txt` verification:

| Deliverable | Naming Pattern | Platforms & Formats |
| --- | --- | --- |
| **Desktop App** (Tauri v2 + embedded `hitchd` sidecar) | `hitch-<ver>-<os>-<arch>.<ext>` | Windows x64 (`.exe`, `.msi`) · macOS arm64/x64 (`.dmg`) · Linux x64 (`.AppImage`, `.deb`) |
| **Headless Daemon** (`hitchd` + `hitchd-guard.ts` + `LICENSE`) | `hitchd-<ver>-<os>-<arch>.<ext>` | Linux x64/arm64 (`.tar.gz`) · macOS arm64/x64 (`.tar.gz`) · Windows x64 (`.zip`) |

Checksums are validated with `sha256sum -c SHA256SUMS.txt` on every release.

## Development & Verification

```sh
pnpm --filter @hitch/web build   # Build embedded Web assets first
pnpm verify                      # cargo check + cargo test + clippy -D warnings + tsc + rule-index
pnpm test                        # Frontend & UI unit tests
```

## Documentation

[Architecture](./ARCHITECTURE.md) · [Architecture Invariants](./docs/architecture/invariants.md) · [Subsystem Index](./docs/architecture/subsystems/README.md) · [Engineering Guide](./AGENTS.md) · [Node Config Example](./docs/examples/node.local.example.toml) · [Roadmap](./ROADMAP.md)

## License

Licensed under the [MIT + No Capture License (MITNC-1.1)](./LICENSE) (`LicenseRef-MITNC-1.1`, Source-Available License, not OSI Open Source).

Any non-Excluded Party receives full MIT rights under [`LICENSE`](./LICENSE) — including the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell the Work — subject to the license conditions. The exclusion scope (covering entities, their Controlled Groups, and related parties imposing asymmetric restrictions on general-purpose or frontier AI capabilities) is governed strictly by the verbatim definitions in Section 2 of [`LICENSE`](./LICENSE).
