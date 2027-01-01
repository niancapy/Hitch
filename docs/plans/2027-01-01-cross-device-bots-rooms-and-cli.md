# 跨设备 Bot、群组（Room）与 hitch CLI（2027-01-01）

> 负责人于 2027-01-01 拍板产品决策。下列接口与验收条件供四期施工。基线 `main @ f359274`（`2.0.0-alpha.2`），四期统一交付 `2.0.0-alpha.3`。本次仅提交方案。

## 前置实证与裁决（复杂需求、新依赖或大重构必填）

- **实证核对**　以下为基线源码与调用方的静态核对，未测运行时性能。
- **目标与护栏**　主人在任一已授权设备通过极简 IM 或 CLI 操作异机 Bot、Room 与任务。目标宿主裁决权限和写入，断线重试不重复执行，查询状态不触发推理。
- **四选一**　`Adapt`（调整后采用）。取 Alma 的持久化 SOUL/MEMORY、预算、Goal Blackboard 与 IM 操作，取 Orca 的独立席位、联邦成员、人类直发、Bot 显式动作和 Agent-First CLI。沿用 Hitch 的 RPC、Mesh、BotMind 与调度器。

| 基线证据 | 实况与缺口 |
| --- | --- |
| [方法表](../../crates/hitchd-protocol/src/rpc.rs) · [入口](../../crates/hitchd-bin/src/main.rs) | 106 个 RPC，含 7 个 `group.*`，已有成员、消息与补拉，缺详情、改名与删除。`hitchd` 有运维命令和内部 MCP 参数，尚无统一控制 CLI。 |
| [网关](../../crates/hitchd-bin/src/gateway/mod.rs) · [开关](../../crates/hitchd-bin/src/gateway/rpc.rs) · [分发](../../crates/hitchd-bin/src/gateway/m5.rs) | 默认 `bots_enabled: false`，测试可开启。WS 的 Host/Origin 校验不能证明主人身份。`receive_bot_dispatch` 验令牌并排除部分方法后仍回落到 `incoming`。 |
| [工厂](../../crates/hitchd-bin/src/gateway/bot_factory.rs) · [BotMind](../../crates/hitchd-orchestrator/src/bot_mind.rs) · [令牌](../../crates/hitchd-mesh/src/bot_token.rs) | 已能从审批草案创建本机 BotHome 与设备绑定，已有分层心智和 Ed25519 能力令牌。绑定远端目录不会把 Bot 部署到远端。 |
| [0011](../../crates/hitchd-storage/migrations/0011_bot_groups.sql) · [群复制](../../crates/hitchd-bin/src/gateway/groups.rs) · [WS](../../crates/hitchd-bin/src/gateway/socket.rs) | 已有群、成员、消息与来源扇出。群唤醒仍取 `home_thread_id`，补拉游标只在内存，Bot/群订阅忽略 `Lagged`。 |
| [共享实例](../../crates/hitchd-bin/src/gateway/orchestration.rs) · [v14](../../crates/hitchd-storage/migrations/0014_orchestration.sql) · [v15](../../crates/hitchd-storage/migrations/0015_worker_gates_delivery.sql) | alpha.2 已共享 `WorkerOrchestrator`，持久化 DAG、派发、反馈、门禁、投递与作用域。Goal 只关联这些记录，禁止另建执行队列。 |

### 开启前必须通过的安全门禁

- **P0-1 身份隔离**　主人 CLI 走 Unix UDS `0600` 或本机随机会话令牌 `runtime-auth`。Web/Desktop 经可信启动端换取主人会话。WS、CLI、MCP、Mesh 逐入口验权，回环地址、配对关系、进程名均不授予主人权。Agent 只能用宿主签发、短命可撤销的会话 Token，服务端绑定主体、目标、允许动作、父线程与深度。拒绝以 `--bot-id`、`--depth`、`--parent-thread` 或请求体自报提权，失效不回退主人。隔离 Agent 及后代对主人套接字、凭据和继承句柄的访问，同 UID 仅靠文件权限不足，无法隔离时拒绝启动受权会话。密钥不进参数、日志、同步流或上下文。
- **P0-2 正向白名单**　目标机先验来源、令牌签名/时效、Bot 身份、`visible_nodes`、Profile 与挂载范围。`bot_dispatch` 首版仅放行既有受限 `node.agents_probe`、只读心智的 `thread.prompt`（限定可见 BotHome）及独立 `bot_dm` 帧，三者互斥、专用处理。保留[探针正例](../../crates/hitchd-bin/tests/gateway/m5.rs)并删除通用 `incoming` 回落，未列及新增方法默认 403，显式拒绝主人管理、配置、升级、配对、审批、交接、所有 PTY（含 `pty.export_excerpt`）。普通主人 RPC 与 Agent 会话不得互换凭据。

### [六条架构不变量](../architecture/invariants.md)

1. TS 只投影与交互，Rust 持有状态与授权，推理只经 `AcpEndpoint`。
2. 控制与自治面零 PTY。`hitch pty` 仅供人工，复用 `hitchd-pty` 与 `ui-terminal` 的二进制链路，禁止抓屏驱动 Agent。
3. 枚举、实例化前均 `ensure_enabled`。BuiltinPi 专目录与 SystemPi 临时镜像隔离，后者 `--no-session` 并清理镜像，两者只经 [Pi 守卫](../../runtime-assets/pi-extensions/hitchd-guard.ts) 注入权限钩子。
4. `target_node_id` 所指节点持锁校验 `expected_revision`，同目录 `fsync + rename` 成功后才发布新版本并热更新，冲突或失败保留旧态。
5. 托管进程统一 `ManagedChild`，Unix 进程组、Windows 无窗口 JobObject，超时或取消整树回收。
6. 拒绝并继续选 `reject_once`，编排深度 ≤ 2，子 Worker 禁用 `worker-mcp` 与 `board-mcp`。Direct 验主人委托，Bot 验能力范围，独立入口通过后才共享 `WorkerOrchestrator`。

## 边界与验收

- **目标与验收标准**　按下表逐期验收本机、直连与中继，使用隔离目录和本地替身。安全负例必须在写入、唤醒、派单之前拒绝。必跑命令见下文。
- **写入范围（In-scope / Out-of-scope）**　本单唯一文件为本方案，不改业务代码、生成物、锁文件或版本，不推送、不建 PR、不合入。后续按期串行，先冻结接口再分轨，每行一个独占写入者，同行跨期交接，测试与对应设计随实现同提交。禁止跨轨代改、手改生成物、重写既有迁移或提前升版。
- **当前状态**　从干净 `main @ f359274` 新建独立 worktree `docs-bots-rooms-cli-plan`，分支 `docs/cross-device-bots-rooms-cli-plan`，起始无未提交改动。四期实现均未开始。

| 写入者 | 后续独占范围与交接 |
| --- | --- |
| 契约 | 已授权增量扩展 [hitchd-protocol](../../crates/hitchd-protocol)，独占 [TS 自动导出](../../packages/protocol/src/generated) 与 [客户端](../../packages/protocol/src/client.ts)。保留旧方法，新增字段兼容缺省，64 位数双向过 `safe_int`，结果与错误互斥。对端缺能力明确报不支持，禁止降级绕权。 |
| 存储 | 独占 [hitchd-storage](../../crates/hitchd-storage) 与[迁移清单](../../crates/hitchd-storage/migrations/mod.rs)。已授权 SQLite v16+ 按期追加请求回执、席位与游标、目标与例程，结构与 `user_version` 同事务，重开可重入。 |
| 网关与执行 | 独占 [gateway](../../crates/hitchd-bin/src/gateway)、[集成测试](../../crates/hitchd-bin/tests/gateway)、[ACP](../../crates/hitchd-acp)、[Mesh](../../crates/hitchd-mesh)、[编排](../../crates/hitchd-orchestrator)。按期交付鉴权/配置、Bot、Room、调度。 |
| CLI | 独占 [main.rs](../../crates/hitchd-bin/src/main.rs) 与 [cli.rs 测试](../../crates/hitchd-bin/tests/cli.rs)，逐期增加命令，只调用已冻结契约。 |
| 界面 | 独占 [ui-core](../../packages/ui-core)、[web](../../packages/web) 与 [Desktop 启动端](../../packages/desktop/src-tauri/src)，按期接入会话与开关、DM、群聊、目标与例程。 |
| 发布主控 | 仅第 4 期接手[打包](../../scripts/package-release.mjs)、[打包测试](../../scripts/package-release.test.mjs)、[安装配置](../../packages/desktop/src-tauri/tauri.conf.json)、[发布流程](../../.github/workflows/release.yml)、版本与锁文件。公共规范只读，新增依赖另议。 |

## 进度

- [ ] 阶段 1 · 安全底座与跨设备 `hitch` CLI 骨架
- [ ] 阶段 2 · 跨设备 Bot、`hitch bot` 与极简私聊
- [ ] 阶段 3 · 联邦 Room、`hitch room/group` 与群聊
- [ ] 阶段 4 · Goal Blackboard、Routines、三端分发与 `2.0.0-alpha.3` 发布

### 阶段 1 · 冻结身份、开关和命令行协议

- P0-1、P0-2 通过后才默认开启。新装和缺省配置 `bots_enabled = true`，设置与节点配置可关闭。关闭保留历史，Bot、群、接管与相关提案返回 `-32004`，停止新唤醒、补拉、例程及工具注入，保留普通线程、审批和 Direct。重新启用时先恢复状态，禁止重放已完成动作。
- 单二进制 `hitch → hitchd`。Unix 软链，Windows 轻转发器保留调用名、参数、标准流和退出码，按 `argv[0]` 分流帮助与命令，保留 `hitchd` 运维入口。只读发现本机 daemon 并校验身份和版本，缺失给启动指引，不自启、不写配置。远端经本机 Mesh 定位目标。
- Agent-First 输出协议规定 stdout 仅结果，`--json` 单个机器可读结果或错误，stderr 承载诊断、进度和长操作每 15s 一次的 `_keepalive`。失败非零退出，含 `code/message/retryable/nextSteps`。`--full` 展开脱敏详情，`--file -` 读 stdin。内置 `skills get <name> [--full]` 与 `agent-context --json`，按当前权限列出命令、目标、限制与下一步，离线可读内置技能。
- 写操作接收 `--request-id`，缺省生成并回显。目标持久化主体、目标、方法、请求 ID 与规范参数摘要，先验权再查重。同键同参返回在途状态或原回执，异参冲突。写入与回执同事务，外部派发先记意图，断线查证后续接，结果未知不双发。
- `hitch hosts list/show/ping/pair`、`send --node`、`thread create/list/show/send/steer/cancel/delete`、`pty list/spawn/attach/resize/detach/kill/remove/export-excerpt`、`handoff thread/workspace`、`worker list/show/hold/resume/cancel/approve/reject`、`workspace inspect/diff/sync`、`project list/show/upsert/delete`、`mount list/upsert/delete/lease`、`status`、`doctor`。跨机发送按目标节点与线程路由，目标离线不回落本机。状态只读快照，诊断脱敏，人工动作逐次鉴权。

### 阶段 2 · 冻结 Bot 生命周期与 DM

- `bot.create` 在所选 `--node` 宿主复用工厂，一键校验引擎、挂载、预算和可见性，自动建 BotHome、SOUL、MEMORY 与主绑定。心智原子落盘，失败补偿并清理半成品，返回可运行 Bot 与主线程 ID。Agent/Bot 只能 `--offer`，进目标 Inbox，主人批准时复验草案与权限，拒绝、过期、重放均不得另建。
- 主人经授权的跨机 `bot.send` 投递并取回执，`bot.ask` 等指定轮答案，`bot.consult` 只读咨询且不写入 Home DM。Bot 对外仅显式调用 `msg_send` 或受权咨询。宿主追加并校验 `delegation_chain` 的节点与 Bot 身份，拒绝自发、重复的 `(node_id, bot_id)`、截链和越界，跨机私信再验双向可见。超时按请求 ID 查询。
- 新增 `bot.memory_search`、`bot.memory_get`、`bot.memory_put`、`bot.memory_delete`，复用 `bot.mind_get`、`bot.mind_put`、`bot.mind_history`、`bot.mind_rollback`。宿主限制主题路径、版本与权限，防链接越界，写前脱敏，远端唤醒默认只读。L0 + L1 冷启 ≤ 10,200 UTF-8 字节，Tier-0 保持七工具，L2 按需检索。预算先预留、结算去重，超限停止新轮。
- `hitch bot list/show/create/deploy/update/delete/wake/sleep/status/send/ask/consult`，另含 `binding list/upsert/delete`、`mind get/put/history/rollback`、`memory search/get/put/delete`、`budget show/set`、`takeover/release`、`offer list/approve/reject`。发丝线侧栏只列头像、名称与状态，点开即 DM，SOUL、记忆与预算放抽屉，审批复用 Inbox。

### 阶段 3 · 冻结 Room 路由、席位与恢复

- `hitch room` 主入口，`hitch group` 共用解析、帮助与回执。`list/show/create/update/delete`、`member list/add/remove/mute/unmute`、`send/history/watch/status/hold/resume/stop` 映射 `group.*`。补 `group.get/update/delete` 与状态控制，更新校验版本，删除留墓碑并停席位。成员绑定 Bot 与宿主，已认证个人设备无本地 Bot 也可参与。
- Rust 解析 `@slug`、`@all`，跳过围栏与行内代码，未知或重名返回候选，不投递。按当前成员解析为去重 Bot ID 或 `all`，跨机复验。沿用[唤醒规则](../../crates/hitchd-orchestrator/src/group_chat.rs)，主人直发无提及时通知活跃未静音 Bot，Bot 仅通过显式发送动作发言，普通模型输出不自动转发，未提及不接力，不自唤。整条 `NO_REPLY` 不发，`status` 仅读快照，零发帖、零唤醒、零扣费。
- 每个 `(group_id, bot_id, host_node_id)` 在所属宿主独占持久席位、会话、队列与上下文，不复用 Home DM。内部 Lane 在事件产生端隔离，只有显式公开消息进入群流。远程轮只读，`record_mistake` 仅限本机主人对当前群轮通过 DecisionGate。
- 人类新消息建立 `root_id`，转发、咨询与回复继承。根协调节点按席位和触发消息幂等预留总轮次，分叉共享上限，失联不擅自放行。群与 DM 共用链深，深度 4 只投递。Hold 暂停新轮，恢复前重验成员和预算，超限熔断。Stop 持久化取消意图直至逐席确认，重启走 Room 恢复。
- 沿用来源扇出和 `group.sync_since`。按 `(peer, group_id)` 持久化 `(created_at_ms, message_id)`，仅补拉对端自产消息。消息与游标按序同事务提交，实时消息不得推进补拉游标。按群与消息 ID 去重，首次落库才可唤醒。已退成员来自原宿主的旧消息只归档，单条拒收告警后推进，错源、错群、乱序或落盘失败停页。WS `Lagged` 或重连先续订缓冲，再取快照、补缺并去重合流。
- IM 复用侧栏与输入框，群头显示成员、预算和 Hold，正文仅公开消息、回复与提及，成员抽屉标宿主，历史分页向前加载。

### 阶段 4 · 冻结目标、例程和发布顺序

- v16+ 追加 Room Shared Goal、Tasks 与版本，`hitch room goal show/set/clear`、`task list/add/assign/update/cancel` 共用群目标面板。群创建节点负责校验成员与版本，任务按依赖和稳定任务 ID 关联 [alpha.2 调度器](../../crates/hitchd-bin/src/gateway/orchestration/direct/scheduler.rs)。经相应授权入口派发，向群内投影脱敏进度、产物引用、门禁与终态，重复反馈不重复推进。
- `hitch bot routine list/show/create/update/pause/resume/run/delete` 与设置共用宿主持久记录，保存时区、周期、下次触发与漏跑策略。以 `(routine_id, scheduled_at_utc)` 唯一认领，重启默认跳过漏跑，可选合并补最近一次。手动触发走请求幂等，执行前复查启用、权限、Hold 和预算，失败留回执，不无限追补。
- `package-release.mjs` 同步覆盖 macOS、Linux、Windows 桌面安装包与 daemon 归档。三端验安装、PATH、升级、卸载、帮助和退出码，禁止复制第二份大型 exe。四期完工后由独立异构 Worker 按 [REVIEW.md](../../REVIEW.md) 盲审 P0/P1 与 AI Slop，修复后复审。Grok Build 云环境 `niancapy/Hitch` 的 macOS 全量验证通过后才统一升版，复验版本与产物，经负责人确认合入并推送。最后退出旧应用、备份并替换 `/Applications/Hitch.app`，核验应用、daemon、CLI 版本与跨机收发，失败恢复备份，禁止旧程序直接打开不兼容的新库。

### 验收矩阵

| 阶段 | 必测场景 | 放行断言 |
| --- | --- | --- |
| 1 | 伪造父链、过期 Token、同 UID 子进程、跨通道重放、遍历方法表含 PTY | 非白名单零副作用，合法探针与受限提示通过，主人与 Agent 不可互换，子 Worker 无编排能力 |
| 1 | 缺省开启、[显式关闭](../../crates/hitchd-bin/tests/gateway/group_chat.rs)、热切换、落盘失败、离线与 CLI 管道重试 | 开关两态有回归，关闭返回 `-32004` 且历史不丢，Direct 可用，stdout 可解析，保活不污染结果，同键只执行一次 |
| 2 | A 建 B 机 Bot，首问、拒批、重复批准、写盘失败、A→B→A、预算耗尽 | 首问可答，拒批零创建，批准仅一套 Home 与绑定，无半成品、越权写或递归，DM 与咨询隔离 |
| 3 | 同 Bot 两群一 DM、代码提及、重名、`@all` 分叉、Hold、Stop、断网重启与 WS 丢帧 | 席位不串线，状态查询零推理，根总轮次不超限，补拉无漏项、无重复唤醒，终止席位不复活 |
| 4 | v15 升级、事务中断重开、并发改目标、重复反馈、漏跑与重复时刻、三端安装升级 | 历史完整、版本一致，冲突不覆盖，一任务一次派发、一时隙至多一次执行，三端命令同契约 |

## 已排除的死路 / 关键发现

Alma 事故回归按以下四项设防，验收时注入对应故障。

| 事故 | 禁止路径与回归 |
| --- | --- |
| PM-415 | SQLite 禁止持活跃游标嵌套查询。先收集键并释放游标，再批量读取，验证并发收发与列表刷新无阻塞。 |
| PM-450 | 禁止靠 UI 过滤内部 Lane。生产端隔离，断言历史、搜索、通知、WS 和 Mesh 均无内部事件。 |
| PM-494 | 禁止把停止请求发出视为完成。按同一停止 ID 幂等重试，丢确认后重启只走 Room 恢复，已停席位不得经 Home 续跑。 |
| PM-708 | 禁止列表随数据无限撑高。侧栏、会话与抽屉列表硬限高、独立滚动、分页懒加载，大列表窄屏验证输入框始终可达。 |

## 下一步与验证命令

- 下一步：主控从阶段 1 的身份隔离与方法表拒绝测试开工，再接默认开启和 CLI。后续 Worker 独立回执，保留首次失败、退出码、修复与未覆盖场景。
- 本单验证：`node scripts/rule-index.mjs for --diff`、`node scripts/rule-index.mjs check`、`git diff --check main...HEAD`、`git status --short`、`git diff --name-status main...HEAD`。
- 实现期按[测试规范](../rules/test-standards.md)执行。协议变更运行 `HITCH_UPDATE_BINDINGS=1 cargo test -p hitchd-protocol --test export`，再以默认环境运行 `cargo test -p hitchd-protocol` 和 `pnpm --filter @hitch/protocol typecheck`。逐个受影响 crate 跑 `cargo check -p <crate>` 与 `cargo test -p <crate>`。前端跑 `pnpm verify:web`，分发跑 `node --test scripts/package-release.test.mjs`，Grok macOS 跑 `pnpm install --frozen-lockfile` 与 `pnpm verify`（含 Clippy）。

## 4. 收尾回执（主控与 Worker 通用）

- 分支与提交：`docs/cross-device-bots-rooms-cli-plan` 仅新增本方案，运行行为和调用方不变。提交 SHA 与提交后差异见 Worker 回执。
- 实跑结果：基线方法表静态计数 106，规则索引预检通过（0.023 s，退出 0）。提交后命令、耗时及结果随回执交主控。
- 范围与风险：本单未编译 Rust，未运行实现期测试、盲审或发布。跨平台身份隔离、迁移恢复与安装仍须按矩阵实测。
- 候选错题：无。
