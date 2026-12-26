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
      ACP["hitchd-acp · Codex / Claude Code / Antigravity / Pi / Custom ACP"]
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
    NET["Direct WS / SSH stdio-bridge / 1-Hop Trusted Relay"]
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
cargo run -p hitchd-bin --release -- daemon
```

Open `http://127.0.0.1:9400` in your browser. To check which local agent CLIs `hitchd` detected before starting a session:

```sh
cargo run -p hitchd-bin --release -- probe
```

To run the release binary directly (`./target/release/hitchd`; on Windows use `.\target\release\hitchd.exe`) after `cargo build -p hitchd-bin --release`, choose **either** foreground `daemon` **or** background `service ensure-running` (mutually exclusive for the same data directory):

```sh
# Option A — Foreground daemon (supports --listen / --mesh-listen / --home, or override ~/.hitch/ via HITCH_HOME)
./target/release/hitchd daemon --listen 127.0.0.1:9400 --mesh-listen 0.0.0.0:9401

# Option B — Background OS service (hands off to launchctl / systemd-run / Windows Task Scheduler;
# starts `daemon --home <dir>` using listen_addr from node.local.toml and does NOT inherit --mesh-listen)
./target/release/hitchd service ensure-running
```

### Connect a second machine

Once `hitchd` is running, open **Remote Hosts** in the workbench and pick either path:

1. **One-click SSH bootstrap (no public IP, no open inbound port):** Hitch scans `~/.ssh/config` (expanding `Include` via `ssh -G`), verifies the host key, uploads and self-tests `hitchd`, exchanges Ed25519 keys, and tunnels over `hitchd mesh stdio-bridge`. **Prerequisites:** reachable, non-interactive SSH login (public key / SSH agent; `BatchMode=yes`), a **Linux or macOS (x64 / arm64)** remote target for auto-install, and—for first-time install or version upgrade—a pre-staged local binary at `HITCH_HOME/cache/bins/hitchd-<triple>` (otherwise the gateway returns `404`).
2. **Signed `hitch://pair?...` link:** Generate a 5-minute, single-use Ed25519-signed pairing URL on a LAN/Tailscale host (`--mesh-listen`) and paste it on another device to establish mutual Noise-encrypted peering.

For per-device engine toggles, budgets, and auto-allow prefixes, see [docs/examples/node.local.example.toml](./docs/examples/node.local.example.toml).

## Zero-Intrusion & Local Privacy Guarantees

Hitch is designed to wrap your existing tools without hijacking them or leaking your secrets:

1. **Zero pollution of host agent configs:** `BuiltinPi` runs strictly inside `~/.hitch/runtimes/pi/agent-dir`. `SystemPi` inherits your existing environment using `--no-session` by **reading `~/.pi/agent` read-only** and running against an **isolated writable ephemeral mirror/copy** under `~/.hitch/runtimes/pi/system-mirror/` that is cleaned up on exit — **never modifying the original `~/.pi/agent` directory** or your existing Codex / Claude Code / Antigravity configs. All runtime state stays inside `~/.hitch/` (overridable via `HITCH_HOME`).
2. **Secrets stay local — live `.env` redaction on thread & worker output:** API keys, `identity.key`, `node.local.toml`, and `state.sqlite` belong strictly to their host node and are never replicated to `mesh_oplog`. Settings queries return `has_api_key` booleans only. Before every turn, Hitch loads literal values from workspace `.env*` files alongside built-in credential patterns (`sk-*`, `AIza*`, `ghp_`/`github_pat_*`, `AKIA*`, `xox*`, PEM private keys, `Bearer`) and replaces matches with `[REDACTED]` in real time across **recognized thread events and worker collaboration outputs** before persistence, broadcast, or remote forwarding *(raw PTY terminal byte streams and Git snapshots of non-ignored workspace files are outside redaction scope)*.
3. **Pre-turn Shadow Git snapshots with per-turn rollback:** Before every turn mutates a Git workspace, `hitchd-workspace` writes a tree snapshot via an in-memory index under `refs/hitch/checkpoints/` — **never moving your branch `HEAD`, never touching your staging index or commit history**. Rolling back to a checkpoint restores the working tree to that snapshot's state and may delete non-ignored files created after the target snapshot (including files added in later turns or manually).

## What Works Today (Deep, Verified Core)

Everything below is implemented in the current v2.0 codebase and covered by the workspace test suite (Rust workspace, Web/UI-Core, Tauri desktop host, and packaging regression tests continuously verified on **Windows / Linux GitHub Actions CI**):

- **Cross-Device Pairing & Multi-Node Routing:** Ed25519 mutual trust + Noise-encrypted transport over direct WebSocket, SSH `stdio-bridge`, or a 1-hop trusted relay (with per-frame Ed25519 origin signatures and a 60s replay window). Route probes, remote settings (`expected_revision` optimistic locking + atomic `fsync + rename`), remote terminals, content-hashed workspace sync (preserving `.git`, `target`, `node_modules`), and redacted output streams transparently by `target_node_id`.
- **Resumable Streaming & 0ms Optimistic UI:** Thread events are monotonically sequenced by `(thread_id, seq)` in SQLite WAL; reconnecting clients resume from `after_seq` without drops or duplicates. Includes an editable message queue, streaming Markdown with syntax highlighting, and instant optimistic interactions.
- **Pre-Turn Git Snapshots & Inline Diff Review:** Inspect workspace diffs hunk-by-hunk via `git2`, attach multi-file inline comments (`Annotate AI Diff`) to feed structured review batches back into the thread, or roll back to any prior turn's Shadow Git tree (restoring the working tree to that snapshot's state and potentially deleting non-ignored files created after the target snapshot, including files added in later turns or manually).
- **Unified Structured Approvals Above the Composer:** Tool permission prompts converge in `ThreadApprovalBar` and a cross-thread Inbox (with native desktop notifications in Tauri v2). Denying a tool returns structured `reject_once` so the agent can adjust in the same turn instead of aborting the whole session, with per-approval draft preservation across refreshes and breakpoints.
- **Native Multi-Engine Scheduling:** First-class adapters for **Codex**, **Claude Code**, **Antigravity**, **Built-in Pi**, **System Pi**, and **Custom ACP** (e.g. OpenCode ACP) — each independently toggled per node via `NodeAgentRegistry::ensure_enabled`, with CLI probe health checks, quota cooldowns, and fallback chains.
- **Lazy Engineering Terminals & Multi-Worker Orchestration:** Open native local or remote shells and opt-in TUI workers on demand (zero console window flash on Windows ConPTY, full process-tree cleanup via `JobObject` / `killpg`). Coordinate specialized `WorkerProfile` runs, Arena comparisons, task handoffs, board DAG gates, depth-capped sub-workers (max depth 2, physically stripped of orchestration MCPs), A/B dual-slot self-healing upgrades (`hitchd promote --self-test --watch`), and cross-node trace waterfalls.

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
