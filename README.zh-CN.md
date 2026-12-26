<p align="center">
  <img src="./assets/hitch_github_readme_banner_light_16x9.jpg" alt="Hitch — 跨设备 Agent 工作台" width="100%" />
</p>

<p align="center">
  <a href="./README.md">English</a> · <strong>简体中文</strong>
</p>

# Hitch — 跨设备 Agent 工作台

每台机器只跑一个 Rust 单二进制内核 `hitchd`，统一接管引擎调度、权限审批、Git 快照回滚与加密对等路由；Web PWA 与 Tauri v2 桌面端保持极薄，只投影状态与采集交互，零本地副作用。

> **当前状态：** Hitch v2.0 处于发版冲刺阶段（`2.0.0-alpha.1`），由 **Windows / Linux GitHub Actions CI** 持续验证（覆盖 Rust workspace、Web/UI-Core、Tauri 桌面宿主与打包回归测试），并通过 `release.yml` 提供 **Windows / macOS / Linux** 多平台发行打包。旧版 TypeScript 实现已归档至 `legacy/v0.4-ts` 分支。

## 30 秒看懂 Hitch v2.0 架构

```mermaid
flowchart LR
  subgraph Client["极薄客户端（纯 UI 状态投影）"]
    UI["Web PWA & Tauri v2 桌面端"]
  end

  subgraph Local["本机 hitchd（单二进制 Rust 内核 · 127.0.0.1:9400）"]
    GW["本机 WS 网关 · JSON-RPC 2.0 + 二进制终端帧"]
    subgraph Ctrl["控制与自治轨道（零 PTY 抓屏）"]
      ACP["hitchd-acp · Codex / Claude Code / Antigravity / Hitch Agent / Pi / Custom ACP"]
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
    NET["直连 WS / SSH -L / stdio-bridge / 受信任节点中继 / 盲中继"]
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

环境要求：**Rust 稳定版（stable，与 CI 一致，edition 2024）**、**Node.js ≥ 26**、**pnpm 12.30.1**。

```sh
git clone https://github.com/niancapy/Hitch.git
cd Hitch
pnpm install --frozen-lockfile
pnpm --filter @hitch/web build          # 编译 Web 产物，由 rust-embed 打进 hitchd
cargo run -p hitchd-bin --release -- up
```

运行 `hitchd up` 会启动或复用本机网关，打印工作台地址（默认 `http://127.0.0.1:9400`），在交互式终端中还会尝试打开浏览器。无桌面的机器可加 `--no-open`，需要后台常驻时可用 `--background` 启动系统服务。

另开终端查看运行状态。Windows 下使用 `.\target\release\hitchd.exe`。

```sh
./target/release/hitchd status        # 查看网关在线状态和已启用引擎
./target/release/hitchd status --json
./target/release/hitchd probe         # 探测本机 Agent CLI
```

### 连接第二台机器

在工作台的**网格主机**中选择连接方式。

1. **SSH 自举**会扫描 `~/.ssh/config`、核验主机密钥、安装并自检远端程序，再交换 Ed25519 公钥。目标机须支持免交互登录（`BatchMode=yes`）。在 Linux 或 macOS（x64、arm64）上自动安装或升级前，请在本机预置 `HITCH_HOME/cache/bins/hitchd-<triple>`。选择 **SSH 隧道 (-L)** 时，仅转发远端独立回环端口上的 `/mesh`。依赖 `ProxyCommand` 的主机可选 **SSH Stdio**。
2. **直连配对**使用有效期五分钟的单次签名链接 `hitch://pair?...`。在局域网或 Tailscale 节点上运行 `hitchd daemon --mesh-listen <可达的IP>:9401`，另开终端运行 `hitchd pair`。Web 管理入口仍绑定本机回环地址。
3. **盲中继**由独立的 `hitchd relay` 服务转发。按 [deploy/relay/](./deploy/relay/) 中的 Docker Compose 和 Caddy 示例配置凭据与 TLS，再在网格主机页交换中继邀请。

单机引擎开关、预算上限与命令白名单参考 [docs/examples/node.local.example.toml](./docs/examples/node.local.example.toml)。

## 零侵入与本机隐私承诺

Hitch 的底线是**增强你现有的开发工具，绝不劫持宿主配置、绝不偷运你的密钥**：

1. **隔离引擎配置。** Hitch 基于 Pi 构建内置 Agent。引擎列表中，**Hitch Agent** 对应内置 Agent，**Pi** 对应本机安装的 Pi。Hitch Agent 使用 `~/.hitch/runtimes/pi/agent-dir`。Pi 以 `--no-session` 运行，只读访问 `~/.pi/agent`，在 `~/.hitch/runtimes/pi/system-mirror/` 下使用独立可写副本，退出时清理副本。可通过 `HITCH_HOME` 更改 Hitch 数据目录。
2. **密钥仅留本机，线程与协作输出实时 `.env` 脱敏：** API Key、节点私钥（`identity.key`）、`node.local.toml` 与 `state.sqlite` 严格属于所属设备，严禁写入跨机 `mesh_oplog`；读取 Provider 仅回传 `has_api_key` 布尔状态。每轮执行前自动加载工作区 `.env*` 字面值并叠加内置凭证正则（`sk-*`、`AIza*`、`ghp_`/`github_pat_*`、`AKIA*`、`xox*`、PEM 私钥、`Bearer`），在入库、广播和跨机回传前对**识别出的线程事件与 Worker 协作输出**实时替换为 `[REDACTED]`（**原始 PTY 终端字节流与未被 `.gitignore` 忽略文件的 Git 快照不在脱敏范围内**）。
3. **Turn 前自动 Shadow Git 快照与按轮回滚：** 每次让 Agent 动手前，`hitchd-workspace` 通过独立内存索引把当前工作区保存至 `refs/hitch/checkpoints/`——**绝不移动分支 `HEAD`、不改动你的暂存区和提交历史**；触发 Turn 前 Git 快照回滚时，会还原工作区至目标快照状态，并可能删除目标快照之后新增的未忽略文件（包括后续轮次或人工新增的文件）。

## 核心能力

- **启动与诊断。** `hitchd up` 打开工作台，`hitchd status` 显示网关在线状态与已启用引擎，支持用 `--json` 输出供脚本读取。
- **桌面标题栏。** Windows 和 Linux 在桌面宿主与 Web 界面握手成功后启用 Hitch 品牌标题栏。macOS 将工作台顶栏与原生标题栏融为一体，保留原生窗口按钮与菜单栏。
- **跨设备路由。** 探针、设置、远程终端、增量工作区同步与脱敏输出按 `target_node_id` 路由。支持 WebSocket 直连、SSH `-L` 独立 `/mesh` 隧道、SSH stdio、受信任节点一跳中继和自建盲中继。使用 `hitchd relay` 时，通信双方执行身份校验与端到端加密，中继转发密文。[中继部署指南](./deploy/relay/README.md)
- **流式断线续传与 0ms 乐观交互：** 线程事件按 `(thread_id, seq)` 严格递增落盘 SQLite WAL，断线重连凭 `after_seq` 无缝补帧去重；内置可编辑消息队列、流式 Markdown / 代码高亮渲染与本地 0ms 乐观响应。
- **Turn 前 Git 快照与行级 Diff 审阅：** 基于 `git2` 精确展示 Hunk 与双侧行号，支持多文件行内批注（`Annotate AI Diff`）打包发回原线程继续修改，也可随时按 Turn 触发快照回滚（会还原工作区至目标快照状态，并可能删除目标快照之后新增的未忽略文件，包括后续轮次或人工新增的文件）。
- **输入框上方统一结构化审批：** 权限请求统一汇聚在输入框上方的 `ThreadApprovalBar` 与跨线程 Inbox（Tauri v2 桌面端接入原生系统通知）。拒绝工具调用时以结构化 `reject_once` 继续当前轮次而不粗暴终止整个会话；按审批 ID 保留选择与驳回草稿，刷新队列或切换屏宽不丢稿。
- **引擎调度。** 可按设备启用 Codex、Claude Code、Antigravity、Hitch Agent、Pi 和自定义 ACP。基于 Pi 构建的 Hitch Agent 与 Pi 各自管理配置、健康探测与配额冷却，工种配置可指定降级链。
- **独立懒加载工程终端与多 Worker 编排：** 按需打开本机或远端原生 Shell 与交互式 TUI Worker（Windows ConPTY 严格零黑框，`JobObject` / `killpg` 整棵进程树彻底回收）；内置多工种 `WorkerProfile`、任务交接、看板 DAG 门禁、最大深度 2 的子 Worker 编排围栏（物理剥夺编排 MCP 防失控）、A/B 双槽看门狗自愈升级（`hitchd promote --self-test --watch`）与跨节点 Trace 瀑布流。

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

本项目采用 [MIT + No Capture License (MITNC-1.1)](./LICENSE)（`LicenseRef-MITNC-1.1`，源码可用协议，非 OSI 开源）。

在遵守 [`LICENSE`](./LICENSE) 条款的前提下，所有非排除方均享有完整 MIT 权利（包括使用、复制、修改、合并、发布、分发、再许可及商用/销售）；排除范围（针对在通用或前沿 AI 能力上实行不对等限制的实体及其受控集团等相关方）以 [`LICENSE`](./LICENSE) 第 2 节（Section 2）原文定义为准。
