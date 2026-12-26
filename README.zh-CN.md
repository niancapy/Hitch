<p align="center">
  <img src="./assets/hitch_github_readme_banner_light_16x9.jpg" alt="Hitch - 跨设备多 Agent 工程工作台" width="100%" />
</p>

<p align="center">
  <a href="./README.md">English</a> · <strong>简体中文</strong>
</p>

# Hitch

**面向开发者的跨设备多 Agent 工程工作台。** 每台机器只跑一个 Rust 单二进制内核 `hitchd`，统一接管引擎调度、权限审批、Git 快照回滚与加密对等路由；Web PWA 与 Tauri v2 桌面端保持极薄，只投影状态与采集交互，零本地副作用。

> **当前状态：** Hitch v2.0 处于发版冲刺阶段（`2.0.0-alpha.1`），核心内核与前端交互已通过 Windows / macOS / Linux 双轨 **1,176+ 项测试**。旧版 TypeScript 实现已归档至 `legacy/v0.4-ts` 分支。

## 30 秒看懂 Hitch v2.0 架构

```mermaid
flowchart LR
  subgraph Client["极薄客户端（纯 UI 状态投影）"]
    UI["Web PWA & Tauri v2 桌面端"]
  end

  subgraph Local["本机 hitchd（单二进制 Rust 内核 · 127.0.0.1:9400）"]
    GW["本机 WS 网关 · JSON-RPC 2.0 + 二进制终端帧"]
    subgraph Ctrl["控制与自治轨道（零 PTY 抓屏）"]
      ACP["hitchd-acp · Codex / Claude Code / Antigravity / Pi / Custom ACP"]
      ORCH["hitchd-orchestrator · 结构化审批 · 多 Worker · 看板"]
    end
    subgraph Term["交互终端轨道（物理隔离 PTY）"]
      PTY["hitchd-pty · ConPTY/PTY · 2 MiB 内存环缓 · 绝不落库"]
    end
    SAFE["hitchd-workspace · Turn 前 Shadow Git 快照与租约"]
    STORE["hitchd-storage · SQLite WAL · 实时 .env 脱敏"]
    GW --> ACP
    GW --> ORCH
    GW --> PTY
    ACP --> SAFE
    ACP --> STORE
    ORCH --> STORE
  end

  subgraph Mesh["跨设备对等网（hitchd-mesh · Ed25519 + Noise）"]
    NET["直连 WS / SSH stdio-bridge 穿透 / 一跳受信任中继"]
  end

  subgraph Remote["远端 hitchd 节点（Linux / macOS / Windows）"]
    RNODE["远端引擎执行 · 增量同步工作区 · 远程原生终端"]
  end

  UI <--> GW
  GW <--> NET
  NET <--> RNODE
```

- **ACP / PTY 双轨物理隔离**：Chat 对话、权限审批、常驻 Bot 与看板自动派单 100% 走 `hitchd-acp` 纯 JSON-RPC 2.0 / JSONL，绝不靠伪终端抓屏解析输出；人类打开的工程 Shell 与显式选择的 TUI Worker 严格收敛在 `hitchd-pty` + `@hitch/ui-terminal`，原始字节仅留 2 MiB 内存环形缓冲区，绝不写入 SQLite。
- **极薄客户端边界**：TypeScript 层严禁起子进程、碰 Git/SSH/SQLite 或维护业务状态机，全部并发与安全不变量由 Rust 内核兜底。

## 5 分钟上手

### 源码启动（单二进制内嵌 Web 工作台）

环境要求：**Rust 1.85+**（edition 2024）、**Node.js ≥ 26**、**pnpm 12.30.1**。

```sh
git clone https://github.com/niancapy/Hitch.git
cd Hitch
pnpm install --frozen-lockfile
pnpm --filter @hitch/web build          # 编译 Web 产物，由 rust-embed 打进 hitchd
cargo run -p hitchd-bin --release -- daemon
```

浏览器打开 `http://127.0.0.1:9400` 即可使用。想先确认本机哪些 Agent CLI 已被发现及登录态如何：

```sh
cargo run -p hitchd-bin --release -- probe
```

需要后台常驻、开放局域网/Tailscale 对等端口，或重定向运行目录：

```sh
# 可选：通过 HITCH_HOME 或 --home 自定义 ~/.hitch/ 路径
hitchd daemon --listen 127.0.0.1:9400 --mesh-listen 0.0.0.0:9401
hitchd service ensure-running          # 交由 systemd-run / launchctl / Windows 计划任务无黑框常驻
```

### 两分钟连上第二台机器

在工作台打开 **Remote Hosts（远程主机）**，按网络环境任选其一：

1. **一键 SSH 自动发现与自举（无需公网 IP、无需开入站端口）：** 自动解析 `~/.ssh/config`（递归展开 `Include` 并经 `ssh -G` 去重），核验主机密钥后上传并自检切槽 `hitchd`，沿 SSH 交换 Ed25519 公钥并通过 `hitchd mesh stdio-bridge` 建立加密直连。
2. **`hitch://pair?...` 签名链接配对：** 在局域网或 Tailscale 节点（启用 `--mesh-listen`）生成 5 分钟有效、单次 Nonce 防重放的 Ed25519 签名链接，另一端粘贴即完成双向互信与 Noise 加密连通。

单机引擎开关、预算上限与命令白名单参考 [docs/examples/node.local.example.toml](./docs/examples/node.local.example.toml)。

## 零侵入与本机隐私承诺

Hitch 的底线是**增强你现有的开发工具，绝不劫持宿主配置、绝不偷运你的密钥**：

1. **绝不修改或污染 `~/.pi/agent` 等宿主工具配置：** `BuiltinPi` 独立隔离在 `~/.hitch/runtimes/pi/agent-dir`；`SystemPi` 虽继承本机环境，但始终以 `--no-session` 启动并将 `PI_CODING_AGENT_DIR` 指向 `~/.hitch/runtimes/pi/system-mirror/` 下的临时会话镜像，退出即自动清理——**绝不触碰 `~/.pi/agent`**，也不改动 Codex / Claude Code / Antigravity 的原有全局配置。所有运行数据收敛于 `~/.hitch/`（可由 `HITCH_HOME` 重定向）。
2. **密钥仅留本机，实时拦截 `.env` 脱敏不落盘不越网：** API Key、节点私钥（`identity.key`）、`node.local.toml` 与 `state.sqlite` 严格属于所属设备，严禁写入跨机 `mesh_oplog`；读取 Provider 仅回传 `has_api_key` 布尔状态。每轮执行前自动加载工作区 `.env*` 字面值并叠加内置凭证正则（`sk-*`、`AIza*`、`ghp_`/`github_pat_*`、`AKIA*`、`xox*`、PEM 私钥、`Bearer`），在流式增量输出、入库和跨机回传前实时替换为 `[REDACTED]`。
3. **所有 Turn 前自动 Shadow Git 快照，一键无损回滚：** 每次让 Agent 动手前，`hitchd-workspace` 通过独立内存索引把当前工作区保存至 `refs/hitch/checkpoints/`——**绝不移动分支 `HEAD`、不破坏你的暂存区和提交历史**；改歪了随时按 Turn 一键还原。

## 已打穿的核心能力（做深不做宽）

以下能力均已在 v2.0 代码库实装并通过双平台 **1,176+ 项测试** 验证：

- **跨机配对与多节点透明路由：** Ed25519 双向公钥互信 + Noise 加密通道，支持直连 WebSocket、SSH `stdio-bridge` 穿透与一跳受信任中继（端到端逐帧签名 + 60 秒防重放窗口）。按 `target_node_id` 透明路由引擎探测、跨设备设置热更新（`expected_revision` 乐观锁 + 同目录 `fsync + rename`）、远程终端、增量哈希工作区同步（保留 `.git`、`target`、`node_modules` 缓存）及流式脱敏回传。
- **流式断线续传与 0ms 乐观交互：** 线程事件按 `(thread_id, seq)` 严格递增落盘 SQLite WAL，断线重连凭 `after_seq` 无缝补帧去重；内置可编辑消息队列、流式 Markdown / 代码高亮渲染与本地 0ms 乐观响应。
- **Turn 前 Git 快照与行级 Diff 审阅：** 基于 `git2` 精确展示 Hunk 与双侧行号，支持多文件行内批注（`Annotate AI Diff`）打包发回原线程继续修改，不满意随时按 Turn 一键无损回滚。
- **输入框上方统一结构化审批：** 权限请求统一汇聚在输入框上方的 `ThreadApprovalBar` 与跨线程 Inbox（Tauri v2 桌面端接入原生系统通知）。拒绝工具调用时以结构化 `reject_once` 继续当前轮次而不粗暴终止整个会话；按审批 ID 保留选择与驳回草稿，刷新队列或切换屏宽不丢稿。
- **多引擎原生统一调度：** 原生接入 **Codex**、**Claude Code**、**Antigravity**、**Built-in Pi**、**System Pi** 与 **Custom ACP**（如 OpenCode ACP），按节点独立开关（`NodeAgentRegistry::ensure_enabled`）、探针自检、配额冷却与降级链。
- **独立懒加载工程终端与多 Worker 编排：** 按需打开本机或远端原生 Shell 与交互式 TUI Worker（Windows ConPTY 严格零黑框，`JobObject` / `killpg` 整棵进程树彻底回收）；内置多工种 `WorkerProfile`、Arena 方案对比、任务交接、看板 DAG 门禁、最大深度 2 的子 Worker 编排围栏（物理剥夺编排 MCP 防失控）、A/B 双槽看门狗自愈升级（`hitchd promote --self-test --watch`）与跨节点 Trace 瀑布流。

## 全平台安装包与发版现状

仓库已配置全自动跨平台发版流水线（[`.github/workflows/release.yml`](./.github/workflows/release.yml) 与 [`scripts/package-release.mjs`](./scripts/package-release.mjs)），统一校验版本号并产出 `SHA256SUMS.txt`：

| 产物类型 | 规范命名格式 | 覆盖平台与安装包 |
| --- | --- | --- |
| **桌面客户端**（Tauri v2，内置 `hitchd` sidecar） | `hitch-<ver>-<os>-<arch>.<ext>` | Windows x64（`.exe` / `.msi`）· macOS arm64/x64（`.dmg`）· Linux x64（`.AppImage` / `.deb`） |
| **独立守护进程**（`hitchd` + `hitchd-guard.ts` + `LICENSE`） | `hitchd-<ver>-<os>-<arch>.<ext>` | Linux x64/arm64（`.tar.gz`）· macOS arm64/x64（`.tar.gz`）· Windows x64（`.zip`） |

当前正处于 v2.0 正式版冲刺阶段；旧 TypeScript 版本已完整归档至 `legacy/v0.4-ts` 分支。

## 源码验证与文档导航

```sh
pnpm --filter @hitch/web build   # 先构建嵌入 hitchd 的 Web 产物
pnpm verify                      # cargo check + cargo test + clippy -D warnings + typecheck + rule-index
pnpm test                        # 前端与共享 UI 单测
```

[架构概览](./ARCHITECTURE.md) · [架构不变量](./docs/architecture/invariants.md) · [子系统索引](./docs/architecture/subsystems/README.md) · [工程入口](./AGENTS.md) · [单机配置示例](./docs/examples/node.local.example.toml) · [路线图](./ROADMAP.md)

## 许可协议

本项目采用 [MIT + No Capture License (MITNC-1.1)](./LICENSE)（`LicenseRef-MITNC-1.1`）。

个人使用、学习研究与社区自托管完全自由；采用 MITNC-1.1 仅为了防止闭源商业公司拿去直接打包收割。
