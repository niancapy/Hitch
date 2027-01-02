---
title: M2 网关、工作区与客户端
summary: 事件续订、Git 快照、Diff 批注和桌面通知的实现边界与验收入口。
applies_to:
  - ".github/workflows/release.yml"
  - "crates/hitchd-bin/build.rs"
  - "crates/hitchd-bin/src/gateway/**"
  - "crates/hitchd-bin/src/observability.rs"
  - "crates/hitchd-bin/tests/gateway/**"
  - "crates/hitchd-workspace/**"
  - "packages/desktop/**"
  - "packages/protocol/src/client*"
  - "packages/ui-core/**"
  - "packages/web/**"
  - "scripts/package-desktop-local.mjs"
  - "scripts/package-release.mjs"
---

# M2 网关、工作区与客户端

## 本机网关

- [hitchd-bin](../../../crates/hitchd-bin/src/gateway/mod.rs) 仅监听 `127.0.0.1` 或 `::1`。升级 `/ws` 时要求唯一的 `Host`，主机限 `127.0.0.1`、`localhost` 或 `[::1]`，端口须与实际监听端口一致。没有 `Origin` 时必须提交主人 Bearer 凭证。提供 `Origin` 时须为唯一的 `http://<Host>`、`https://<Host>` 或桌面来源 `http://tauri.localhost`、`https://tauri.localhost`、`tauri://localhost`，否则返回 HTTP 403。
- [WebSocket](../../../crates/hitchd-bin/src/gateway/socket.rs) 每条连接使用两条有界发送队列，控制响应和心跳优先，大响应与线程事件走批量队列。发送或刷新超时为 5 秒。订阅先注册广播接收器，再从 SQLite 按每页 100 条查询 `seq > after_seq`。首批随 RPC 返回，余量与实时事件经 `event.thread_event` 推送。重叠部分按游标去重，广播落后时从已发送的游标重新查库。
- WebSocket 传输上限为 8 MiB。超过 4 MiB 的 JSON-RPC 请求在分发前返回 `-32602`。历史回放和实时推送按完整通知的 UTF-8 字节数判定是否超限。超过 8 MiB 时保留线程和序号，载荷替换为 `{"truncated":true,"original_bytes":原通知字节数}`，超过 128 KiB 的轮次或条目标识也会清空。摘要进入发送队列后继续推进游标。
- 每条连接最多同时订阅 128 个线程。M2 网关扩展 `thread.unsubscribe` 接收 `{"thread_id":"…"}`，停止当前连接上该线程的推送并释放名额。重复退订同样返回 `{"unsubscribed":true}`。
- `node.settings_patch` 的引擎补丁以 `adapter` 定位。省略字段保留原值，路径及默认供应商、模型、档位显式传 `null` 或空白串时清空。Custom ACP 的启动命令必填，清空会拒绝整次更新。旧版完整槽位仍可提交，标签、参数及私有环境变量由本机维护。
- 内置 Pi 的 `models.json` 保留省略的密钥，空串删除密钥。新密钥去除首尾空白后至少 6 个字符且含字母或数字。写入成功和重新载入时登记所有非空密钥，包括旧版短密钥。事件载荷入库前脱敏。线程和轮次的 UUID v4 与密钥局部重合时保留标识，完整命中密钥时拒绝写入。
- 每轮为思考和回答分别维护流式脱敏缓冲。每次增量先重读工作区 `.env*`，对已登记的密钥和各内置凭证模式独立匹配，相接或重叠的区间共用一个掩码。`final_text` 使用同一规则。流式匹配保留可能继续匹配的后缀及左侧一个字符的词边界，首次命中即输出掩码。标准错误和权限事件立即入库，保留文本缓冲。切换文本流、工具调用开始或完成、轮次结束（含取消和失败）前，先提交剩余文本。广播和回放共用 SQLite 已脱敏事件。
- ACP 失败诊断、Worker 结果回传和 Git 回滚前重读执行工作区的 `.env*`。诊断先掩码已登记的密值、内联凭据和词首 `sk-` 令牌，再截断至 512 个字符，避免 stderr、错误响应和事件暴露密值片段。
- [构建脚本](../../../crates/hitchd-bin/build.rs) 以 `packages/web/dist/index.html` 为入口，存在时用 `rust-embed` 嵌入 Web 构建产物，缺失时嵌入占位页。静态路由拒绝路径穿越，前端路由回退到首页。

- [线程权限](../../../crates/hitchd-bin/src/gateway/runtime.rs) 默认为 `ask`，旧值 `read_only` 按 `ask` 处理。`thread.prompt` 指定的权限写入 SQLite，后续轮次沿用。队列中冻结的权限仅覆盖当轮，`turn_started.frozen_config.permission_mode` 记录实际档位。切换档位时重建 ACP 会话，预热池也按档位隔离。`auto` 沿用节点沙箱设置，`full_access` 信任工作区并关闭操作系统沙箱。只读挂载的写入限制仍由挂载层执行。
- `node.local.toml` 的 `bots_enabled` 缺省为 true。设为 false 或以 `HITCH_DISABLE_BOTS=1` 启动时关闭 Bot，环境覆盖不回写配置。关闭时 Bot、群聊、接管及相关提案 RPC 返回 `-32004`（`Bot subsystem is disabled`）。保留 Bot 数据和底层模块，不补拉群消息、不自动唤醒或续跑 Bot 主线程，也不注入 Bot 工具和心智。普通线程的权限审批和中断恢复继续运行。
- 已移除看板 RPC、事件、工具和 `board-mcp`。项目、挂载、独占租约和 Mesh 同步继续运行。[追踪瀑布图](../../../crates/hitchd-bin/src/observability.rs) 仍可按 `trace_id` 或 `issue_id` 聚合线程、Worker 运行和产物，无本地线程时可由产物关联远端追踪。资源仪表盘的 `open_issues` 固定为 0，配额与费用统计保持原口径。

## 本机运行文件与主人连接

- 绑定成功后，[发现模块](../../../crates/hitchd-bin/src/gateway/discovery.rs) 以同目录临时文件写入、同步并替换 `HITCH_HOME/runtime.json`。Unix 权限为 `0600`。读取时拒绝组或其他用户可写的父目录，禁止跟随文件符号链接。对已打开的描述符核对普通文件、当前有效 UID、私有权限和 8192 字节上限。文件记录实际回环地址、PID、节点 ID、版本、启动毫秒数和每次监听重新生成的 `cli_token`。正常停机只清理本次发布的文件。崩溃遗留文件由下一实例覆盖。
- 连接地址按 `--listen`、运行文件、节点配置、`127.0.0.1:9400` 顺序选取。`GET /health` 仅返回公开身份、PID、启动时间和生效的 `bots_enabled` 等状态。CLI 核对服务名、协议、节点、PID 和启动毫秒数后才向同一地址提交凭证。热升级能改变活动槽位版本，版本号不参与实例比对。`/ws` 接受 `Authorization: Bearer <token>` 或 `?token=<token>`，在固定长度上恒定时间比对。重复、混用或无效凭证一律返回 401，即使提供合法 Origin。CLI 使用请求头，桌面端注入时禁止记录带令牌的 URL。
- 浏览器和 Tauri 在未带凭证时沿用同源或桌面来源白名单。阶段 4 桌面端接入令牌注入后再收紧静态 Origin 兜底。默认防护依靠 `0600` 凭证、子进程环境剥离及独立 Tool Broker 作用域。同 UID 的任意代码仍可能读取主人文件、删除环境标记或自行构造 Origin。高敏场景应启用 `enable_os_sandbox` 并配置系统级文件和网络访问限制。
- 本机 WebSocket 对写请求支持可选顶层 `request_id`（UUID）。[重试记录](../../../crates/hitchd-bin/src/gateway/requests.rs) 在 RPC 解析成功后按方法和 UUID 保存最近 256 个步骤，同参数复用结果，冲突、执行中或结果未知返回 409。超过 128 KiB 的结果不回放。重启或淘汰后不保证去重。交接同时透传 `handoff_id`，沿用目标侧持久化校验。门禁自身的 `params.request_id` 独立绑定待答请求。

远端 `thread.set_model` 回复必须匹配原请求的控制端、宿主、Direct 线程 ID 和适配器，防止将后续正文送往其他会话。CLI 交接结果保留 `requires_manual_copy` 和 `brief_path`，便于向不支持自动填入的 TUI 传递摘要。

## 删除普通会话

`thread.delete({ thread_id, target_node_id?, force? })` 由宿主处理，成功返回 `{ thread_id, deleted }`。跨设备挂载会话沿用聊天专用路由，按线程 ID 定位原控制端和宿主。宿主核对当前互信、控制端、挂载路径及写权限。错误目标、离线或越权时拒绝请求。仅允许普通 Direct 线程，BotHome、WorkerRun、关联 Bot 或被 Worker 作为自身或父线程引用的记录均受保护。

- 删除期间拒绝新提示、纠偏、交接、队列变更、续跑和并发删除。活跃轮次或待审批项默认返回 409。确认 `force: true` 后先取消待续跑任务与活跃轮次，限时等候终态持久化和工作区释放。撤回审批、释放工具代理、关闭 ACP 端点。无法确认终态或关闭失败时保留线程数据。
- SQLite 写事务复查保护条件及跨设备控制端互信和挂载写权限，删除该线程的提案和产物元数据，删除线程并级联清理事件、检查点、队列与续跑记录。保留工作区、工作树、Git 引用、索引及用户文件。提交后释放会话、事件流和订阅，向宿主与控制端发布 `event.thread_deleted({ origin_node_id, thread_id })`。
- Bot 转发不能调用 `thread.delete` 或 `pty.remove`。若远端删除通知丢失，已有订阅在补拉时仅将宿主明确返回的 `404` 且 `data.kind = "thread_missing"` 视为删除。离线或超时继续保留订阅。客户端收到删除通知时一并结束未回包的首次回放。

## 挂载目录和文件预览

`workspace.list_dir` 和 `workspace.read_file` 由主人调用，独立于 Bot 开关。指定 `target_node_id` 时按该节点寻址，空字符串返回 404。省略时沿用本机挂载记录的归属。跨机由目标验证认证来源和当前配对，不再次转发。目标从未删除且归属本机的 `mount_id` 解析目录，允许只读挂载。两种方法均复用 [checked_path](../../../crates/hitchd-workspace/src/lib.rs)，只接受挂载内的相对路径，禁止访问 `.git` 内部或沿链接读取。

- [列目录](../../../crates/hitchd-workspace/src/preview.rs) 省略 `relative_path` 时从根开始。只枚举直接子项，目录优先，同组按名称排序。跳过 `.git`，Git 忽略项、`node_modules` 和 `target` 仅在 `include_ignored` 时返回并标记。链接只展示类型。默认 500 项，最多 1000 项，超限返回 `truncated`。
- 文件预览只读普通文件。受保护文件名、目录和不安全路径返回 403，缺失路径返回 404。预览默认 64 KiB，最多 256 KiB。按已打开的文件获取原始字节数，前缀含 NUL 或非法 UTF-8 时返回 `is_binary: true` 和空正文。文本按工作区密钥及凭据规则脱敏，截断时保留完整 UTF-8 字符。文件预览和 Bot 心智读取共用前缀脱敏逻辑。截断时即使尚未读到 URL 用户信息的 `@` 或凭据的结束引号，也会遮盖可疑内容。

## Git 工作区

- [Worktree 制备](../../../crates/hitchd-workspace/src/worktree.rs) 仅复制匹配 `.worktreeinclude` 或自定义模式的已忽略文件。先校验源和目标路径，在公共 Git 目录的 `info/exclude` 加锁追加字面路径，确认目标仍被忽略后再复制。
- [LeaseStore](../../../crates/hitchd-workspace/src/lease.rs) 为每个挂载在 SQLite 事务内授予独占租约。释放保留纪元，接管递增 `lease_epoch`。目标端凭挂载、持有者、纪元和有效期校验 Fencing Token，拒绝旧持有者。
- [Shadow Git](../../../crates/hitchd-workspace/src/checkpoint.rs) 在 Git 工作区每轮执行前用内存索引生成树，以 `refs/hitch/checkpoints/` 固定快照。未变且长度一致的 blob 可直接复用。标有 `assume-unchanged` 或 `skip-worktree` 的文件即使长度相同也按磁盘字节入库。回滚只恢复工作区，保留 HEAD 和用户索引。
- [网关](../../../crates/hitchd-bin/src/gateway/runtime.rs) 在会话锁之外按工作区规范化绝对路径独占执行。提示、批量审阅从启动引擎前直到轮次结束持续占用，覆盖快照、审批和取消处理。回滚在阻塞任务内持锁直至恢复和事件写入结束。跨线程冲突立即返回 409 和占用线程 ID。
- [回滚](../../../crates/hitchd-bin/src/gateway/workspace.rs) 恢复工作区后经 [ThreadEventHub](../../../crates/hitchd-bin/src/gateway/events.rs) 将 `event_kind: "rolled_back"` 追加到 SQLite，再广播同一条事件。载荷包含 `kind: "rolled_back"`、目标轮次 `rolled_back_to_turn_id`、该轮开始前的序号 `seq_before_turn` 和快照树 `git_tree_oid`。原始事件留在库中供重放。
- [git2 Diff](../../../crates/hitchd-workspace/src/diff.rs) 输出文件、Hunk、行类型及两侧行号，保留重命名和二进制标记。当前网关以 HEAD 对比工作区，审阅提交中的 `HEAD` 是符号引用，提交时在锁内重新读取差异。

## Web 与共享 UI

- [@hitch/protocol](../../../packages/protocol/src/client.ts) 断线时拒绝在途请求，按线程最后已应用的序号续订。回放期间缓存推送，合并排序去重后才交给 UI。Web 切换线程时释放旧订阅，最后一个监听者退出时客户端保留游标，在线时发送 `thread.unsubscribe`。
- [时间线投影](../../../packages/ui-core/src/Timeline.tsx) 对实时推送和历史回放使用同一规则。按 `seq` 遇到回滚标记时，从当前视图移除序号大于 `seq_before_turn` 的事件，保留标记和之后到达的新事件。Web 以收到的事件更新视图，订阅游标继续递增。
- [@hitch/ui-core](../../../packages/ui-core/src/index.ts) 提供工作台、Inbox 与 Annotate AI Diff。[双主题 Web PWA](../../../packages/web/src/App.tsx) 按线程保存批注和总评，切换检查器、移动面板或提交失败时保稿。`workspace.submit_review_batch` 将多文件批注送回原线程开启新一轮，成功后清空该线程草稿。
- [Inbox 接线](../../../packages/web/src/useGateway.ts) 按 `request_id` 合并两路推送。页面隐藏或失焦时，默认处理器检测 Tauri 全局桥，通过 `notifyInbox` 调用 `notify_inbox`，系统通知只展示工具名和审批提示。浏览器和 PWA 继续使用页面内 Inbox。

## 桌面宿主

[Tauri v2 宿主](../../../packages/desktop/src-tauri/src/lib.rs) 使用独立 Cargo workspace 和锁文件。[守护进程探测](../../../packages/desktop/src-tauri/src/daemon.rs) 要求 `GET /health` 返回 HTTP 200，JSON 中 `status` 为 `ok`、`service` 为 `hitchd`、`protocol` 为 `hitch-rpc-v2`，且 `node_id` 和 `daemon_version` 均为去除首尾空白后非空的字符串。`display_name` 仅用于展示。

Windows 在用户交互会话内复用通过探测的服务。仅在连接失败且未超时时用共享的 `ManagedChild` 隐藏启动，并按相同条件等待就绪。端口已占用但身份校验失败时直接报错。关闭窗口隐藏到托盘，托盘或 `CmdOrCtrl+Shift+H` 唤醒，退出仅回收自行启动的进程树。本机主窗口（`main`，`local: true`）通过 `initialization_script` 注入 `__HITCH_DESKTOP_CHROME__` 能力标记。Windows 和 Linux 在创建主窗口时就关闭原生装饰，`enable_custom_titlebar` 仅在检测到原生装饰仍开启时关闭它。macOS 保留原生装饰，创建时启用 `TitleBarStyle::Overlay` 与原生菜单栏。主窗口最小 ACL 权限仅包含 `allow-notify-inbox`、`allow-get-daemon-status`、`allow-enable-custom-titlebar`、窗口控制集（`core:window:allow-minimize`、`allow-toggle-maximize`、`allow-internal-toggle-maximize`、`allow-close`、`allow-start-dragging`、`allow-is-maximized`、`allow-is-fullscreen`）以及事件只读监听（`core:event:allow-listen`、`core:event:allow-unlisten`）。

[自动更新](../../../packages/desktop/src-tauri/src/updater.rs) 在注册插件、检查与安装时共用配置判断。仅当 Tauri 更新插件能解析配置、签名公钥非空且至少有一个更新地址时才注册。未配置时检查返回当前版本及 `configured: false`、`available: false`。正式构建由 [发布脚本](../../../scripts/package-release.mjs) 注入更新配置。[本地打包脚本](../../../scripts/package-desktop-local.mjs) 收集 macOS DMG 后删除构建目录中的中间产物 `macos/Hitch.app`，避免 Spotlight 重复索引。

[发布工作流](../../../.github/workflows/release.yml) 仅在同时配置更新公钥和签名私钥时启用自动更新。演练和正式发布都核验 5 个守护进程归档和 5 个桌面安装包。启用更新时还须提供 Windows NSIS、Linux AppImage 和两个 macOS 架构的签名，缺件时停止汇总。macOS 的 DMG 用于手动安装，`latest.json` 指向对应架构的 `.app.tar.gz`。

## hitch 命令行分发

[发布脚本](../../../scripts/package-release.mjs) 在每个 daemon 包只放一份 `hitchd`。macOS 和 Linux 解压后可直接运行 `./hitch --help`，其中 `hitch` 是指向同目录 `hitchd` 的相对软链。也可以用 `sh install-hitch [目录]` 将入口链接到 PATH 目录，缺省为 `$HOME/.local/bin`。桌面包附带同一个辅助脚本，macOS 位于应用包的 `Contents/Resources`，Linux 在应用资源目录。请使用持久安装目录，AppImage 临时挂载点在退出后会失效。原位升级保留链接。迁移目录或卸载前，核对 `readlink` 结果后移除自己创建的链接。

Windows 的 daemon 归档和桌面安装包都提供 `hitch.exe` 与 `hitchd.exe`。将包含这两个文件的目录加入 PATH 后即可运行 `hitch --help`。卸载后清理自行添加的 PATH 项。[原生转发器](../../../crates/hitchd-bin/src/hitch_shim.rs) 从自身所在目录或上一级定位守护程序，检查规范路径以拒绝递归，直接启动进程并传递原始参数、标准流和退出码。仅向子进程设置 `HITCH_CLI_AS_HITCH=1`。转发器收到该标记时拒绝再次转发，避免两个入口互相调用。

打包默认取守护程序同目录的 `hitch.exe`，可用 `--shim <路径>` 指定。转发器须为单独的非空文件，小于守护程序且不超过 2 MiB。Windows 桌面包将两者作为独立的 Tauri sidecar 暂存。

## 验证入口

先执行 `pnpm --filter @hitch/web build`，再执行 `pnpm verify`，使网关测试核对实际嵌入的 HTML 和脚本。另跑 `pnpm test` 和 `cargo test --manifest-path packages/desktop/src-tauri/Cargo.toml` 覆盖前端交互与独立桌面宿主。

## 节点协作技能

[内置资源](../../../crates/hitchd-acp/src/skills.rs) 固定嵌入 [五份技能](../../../runtime-assets/skills) 并计算 SHA-256。离线 `hitch skills get <name>` 和会话工具只按白名单读，保留旧主题和无参目录。`hitch skills get hitch-tickets` 和 `hitch skills get tickets` 离线读取同一份正文。后者的 JSON 还保留工单命令目录。受限 Agent 无权管理外部安装。

`external_skill_sync` 缺省为 `{ enabled: false, targets: ["shared"] }`。省略该项的 `node.settings_patch` 保留旧值，显式更新沿用目标节点的版本锁、同目录同步与原子发布。设置快照只投影配置。开启后守护进程启动时只刷新选中目标中可验证的过期副本。首次安装和卸载均由主人显式发起。

- `hitch skills status [--node <node>] [--json]` 调用 `node.skills_status` 检查全部目标。安装和卸载使用 `skills install`、`skills uninstall` 及对应的 `node.skills_install`、`node.skills_uninstall`。CLI 先读取目标配置版本。可用 `--target shared,codex` 覆盖当前配置的目标列表。跨机调用要求认证配对及目标匹配，禁止 Bot 转发。
- [目标节点](../../../crates/hitchd-acp/src/skills/external.rs) 在设置写锁内核对传入的 `expected_revision`。只接受枚举，shared、codex、claude、omp、antigravity 分别对应 `~/.agents/skills`、`$CODEX_HOME/skills`（缺省 `~/.codex/skills`）、`~/.claude/skills`、`~/.omp/agent/skills`、`~/.gemini/config/skills`。Pi 共用 shared，禁止写入 `~/.pi/agent`。
- 各技能单独报告状态和托管版本。拒绝越界、重定向和非托管同名目录。新文件独占发布，更新经同目录临时文件、fsync 与原子重命名。仅当 `.hitch-skill.json` 的名称及摘要与文件匹配时才允许更新或卸载。用户改动报 `modified`，无有效清单报 `conflict`。若写入中断导致文件与清单不匹配，保留现场。卸载只移除已验证的两个文件及空目录。
