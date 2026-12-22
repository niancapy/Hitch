# Hitch 架构不变量

> **读取时机**：调整依赖、状态归属、桌面桥接、构建或安装流程前
> **适用路径**：`packages/**`、`apps/**`、`vault/**`、`scripts/**`、`package.json`、`pnpm-workspace.yaml`、`.github/workflows/release.yml`

## 包依赖

下表的层号沿用 [架构蓝图](../../ARCHITECTURE.md) 的目录分层。禁止循环依赖、反向引用和直接导入其他包的内部实现。

| 层 | 包 | 允许依赖 |
| --- | --- | --- |
| L0 | `@hitch/shared` | 仅 Zod 与轻量工具库 |
| 独立逃生核 | `@hitch/seed` | 仅以 `@hitch/shared` 与 Pi Core 为运行底座，严禁引入 L1–L3 |
| L1 | `core-assets`、`core-blackboard`、`core-drivers` | 仓内仅 L0 |
| L2 | `core-orchestrator`、`main-agent` | 仓内仅 L0–L1 |
| L3 | `daemon`、`node-worker` | 仓内仅 L0–L2 |
| L4 | `apps/*` | 仓内仅 `@hitch/shared`，客户端通过 HTTP/SSE 访问 Daemon |

仓库名 `hitch`，包名使用 `@hitch/*`，CLI 为 `hitch`，环境变量以 `HITCH_` 开头。Daemon 默认生产端口 7420、开发端口 7421。

## 数据与状态

- Daemon 以 SQLite 黑板记录任务、Run、审批、会话、看板、事件和产物。`_hitch_blackboard` 按任务隔离访问，工作树中生成的 `.hitch/artifacts/` 仅作双写镜像，`.hitch/` 也存放编译产物。
- [openDatabase](../../packages/core-blackboard/src/db.ts) 用 better-sqlite3 开启 WAL 和外键，在事务中登记 `schema_migrations`。[历史迁移](../../packages/core-blackboard/src/migrations/) 从 `001_init.sql` 到 `004_kanban.sql`，合并后只追加新编号并在入口登记，禁止改写或 `DROP`。
- [KanbanRepo](../../packages/core-blackboard/src/repositories/kanban-repo.ts) 按 ID 和版本更新卡片与 Bot。[Daemon](../../packages/daemon/src/board.ts) 对过期版本返回 HTTP 409，客户端刷新后再决策，禁止覆盖并发修改。
- [vault/](../../vault/) 提供角色、技能、提示词与 MCP 配置。个人资产由独立私有 Git 仓库 `hitch-vault` 管理，挂载到此处。[Config Compiler](../../packages/core-assets/src/compiler.ts) 的 `compileRole` 分离脱敏快照与运行时密钥。每次 Run 启动前用 `writeConfigSnapshot` 写入运行目录（默认 `.runtime/snapshots/<compiled_config_hash>.json`），Run 记录对应哈希。

## 高危改动区

- 源码和安装版要求 Node.js 26+，CI 和 Linux 内置运行时固定为 26.15.1。Windows 使用宿主 Node.js，低于 26 时打包失败，26 系列低于发布补丁时提示。Linux 包在解压运行时前核验 SHA-256。[安装脚本](../../scripts/install-linux.sh) 在检查升级、替换目录或修复 Web 前用目标 Node.js 验证版本和 `node:sqlite`。CLI 复用已有服务，版本过旧时提示先停服升级 Server，缺少 `libatomic.so.1` 时保留加载错误并提示安装依赖。
- [Windows 打包](../../scripts/package.mjs) 并行发布不同项目中的 Desktop 和卸载器，等待两者退出后再归档或清理。三个 Setup 共用安装器项目的 `obj/` 和 `bin/`，逐个压缩载荷并串行发布。
- [入口规则](../../AGENTS.md)、[Claude 入口](../../CLAUDE.md)、`scripts/promote.sh`、`scripts/rollback.sh` 与 `packages/seed/**` 受保护。仅当前 Ticket 明确点名才可改动，Seed 的外部施工例外仅限 [Phase 0](../../ROADMAP.md)。
- [桌面壳](../../apps/desktop/Program.cs) 仅允许本机同源页面调用消息桥。选目录发送裸字符串 `pickFolder`，返回路径字符串。主题发送 JSON 对象，`type` 为 `hitch:theme`，`theme` 为 `light` 或 `dark`。
- SSH 禁用消息桥，导航和资源请求限定隧道同源。仅在预期顶层源间迁移上个隧道的 Token 和根 Studio 草稿，禁止带入本机凭证或重放。[desktop-ssh.test.ts](../../apps/web/test/desktop-ssh.test.ts) 直接提取 C# 原始字符串 `RemoteStartup`、`CaptureRemote`、`RestoreRemote` 执行，修改声明或脚本须联测。
- Windows 的 [驱动](../../packages/core-drivers/windows/build.mjs) 和 [Seed](../../packages/seed/windows/build.mjs) 用 `csc.exe` 编译临时文件再替换 `windows-job.exe`。检查文件占用与清理。同一工作树中串行跑构建和验证，避免并行 `tsup --clean` 清掉其他进程正在读取的 `.d.ts`。
- [Windows 安装器](../../apps/installer/Installer.cs) 的三个包都同步同根 Server、Node.js 和 Web，客户端包另外同步对应客户端。同版本逐文件修复，拒绝共享服务降级（`0.0.0-dev` 除外）。根锁串行化安装与卸载，每次重试使用独立事务，原子替换 `.hitch-installed.json`。清单无效时中止，覆盖卸载器前核验产品信息及清单中已有的 `uninstallerSha256`。仅清理旧清单登记的废弃文件。无清单时先核对组件标记，仅清理旧 Web 入口明确引用且新包已移除的脚本和样式。替换与删除前先备份到同卷暂存区，出错逆序恢复文件、系统登记和原服务。保留未知文件、已有 vault 和用户数据。[打包烟测](../../scripts/package.mjs) 匹配 [Web 入口](../../apps/web/index.html) 的 `<title>Hitch 工作台</title>`。
- [进程管理](../../apps/installer/Service.cs) 仅请求同会话、同根桌面窗口退出。停服前核对本机健康响应、PID 记录、进程映像和 Daemon 脚本参数。[服务助手](../../apps/cli/src/service.ts) 在 `daemon.lock` 内复核安装器传入的 PID、实例 ID 和调度器空闲状态，任一不符或无法确认时中止。替换后用新服务启动器启动并核对健康响应。相同的 Node 跳过替换，允许旧更新助手等待安装包退出。
- [系统集成](../../apps/installer/Registration.cs) 以默认根或现有登记的位置为准，显式 `--dir` 同样生效。每个显式组件独立登记在当前用户 64 位卸载列表。共享服务更新后刷新各项版本与日期。拒绝注册含分号的路径，回滚时仅撤销本次 PATH 段变更。只有最后一个组件卸载时才移除共享文件、安装器添加的 PATH 段和无载荷的 `Uninstall.exe`。注册测试仅在专用构建中打开临时私有 hive、使用临时开始菜单，正式包仅在便携目录做自动化测试。

## 已定决策

- 2026-12-02 · `05aa747` 采用 better-sqlite3，在本地事务内维护黑板与迁移版本。
- 2026-12-02 · `66b3315` 落地 HTTP/SSE。[事件流](../../packages/daemon/src/event-stream.ts) 重连从 `afterSeq` 和 `Last-Event-ID` 中较大的游标续传。
- 2026-12-21 · `d8addc6` 由 Web 统一工作区导航，原生壳保留连接栏，避免双侧栏。
- 2026-12-22 · `05bd38d` 统一桌面与 Web 的浅色中性白灰表面，强调色沿用官方钴蓝 `#1E4FD6`。
