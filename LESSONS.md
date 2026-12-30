# LESSONS.md

## 运作规则

- 同一坑第 2 次出现时由主控归并证据，按不同日期累计 Seen，最多 20 条，满额先清理。常规分支和实现 Worker 只在方案回执或汇报中提供候选错题。
- **no-prose 铁律**。跨日期 `Seen >= 3x` 或 P0 事故优先下沉为 0-Token 硬检查（类型、lint、静态脚本），验证能拦住历史错误后立即删除本文件对应原文。无法静态检查时，绑定具体回归测试，先红后绿验证后将测试路径或名称归档到 PR 或方案单，并移出活跃池。仅当机器无法检查时，精简为一句写入[架构不变量](docs/architecture/invariants.md)并移除原条目。
- 60 天未触发或主力模型换代时主动复核，清理失效、重复或已有完整门禁覆盖的提醒。证据不足时标 `stale` 并说明待核实项。

## 模板
### <一句话规则>
- **证据**：<commit/PR + 根因>
- **做法**：<可执行规避或验证方式>
- **计数**：Seen 1× (YYYY-MM-DD，最后触发日期，Seen 累加时更新) | 状态：active

---

## 活跃条目

### 用默认网关验证真实终端挂载

- **证据**：`9b664d8` 的网关测试注入了终端替身。与 `b06e157` 合入后，真实 Shell 回归首次运行在 `pty.spawn` 收到 `-32001`，默认构造仍将服务设为空。
- **做法**：通过守护进程共用的 `GatewayState::open` 启动回环服务，实测二进制写入、按已消费偏移重连、Git Hunk 和进程退出。见 [端到端测试](crates/hitchd-bin/tests/gateway/pty_shell.rs)。
- **计数**：Seen 1× (2026-12-23) | 状态：active

### 在释放 ConPTY 前完成光标握手并持续排空输出

- **证据**：`b06e157` 中 `INHERIT_CURSOR` 会等待光标位置回复，启动失败也可能停在握手。输出管道塞满时，先停读线程再调用 `ClosePseudoConsole` 会阻塞释放。
- **做法**：启动后立即应答光标查询。回收时终止 Job、关闭输入，在 `spawn_blocking` 内释放主句柄后再等待读线程退出。用 [启动失败和洪泛回归](crates/hitchd-pty/tests/kernel.rs) 验证。
- **计数**：Seen 1× (2026-12-23) | 状态：active

### 用入口文件判断 Web 产物是否可嵌入

- **证据**：`4230cd0`、`df1d344`。空的 `dist` 目录缺少首页，恢复旧产物又可能保留原时间戳。只看目录存在或只监听产物内部文件会漏掉占位页与真实首页的切换。
- **做法**：`build.rs` 检查 `dist/index.html`。缺失时监听 Web 父目录和占位资源，存在时监听产物目录与首页。移出再原样放回 `dist`，两次运行 `cargo test -p hitchd-bin --test gateway embedded_html_health_spa_and_traversal` 核对响应内容。
- **计数**：Seen 1× (2026-12-23) | 状态：active

### 区分回环端口拒绝连接与已占用但健康检查失败

- **证据**：`2f1122e` 的 `reuse_only_healthy_http_200_without_redirects` 和 `hidden_daemon_starts_with_listen_args_and_job_reaps_both_processes`。Windows 回环连接被拒时可能重试约两秒，超时、重定向或错误响应也可能来自已占用端口。
- **做法**：探测禁用代理与重定向，给连接重试留足时间。仅在连接失败且未超时时用 `ManagedChild` 拉起服务。等待 HTTP 200 且 JSON 的 `status` 为 `ok`，退出时验证自启动的父子进程一起回收。
- **计数**：Seen 1× (2026-12-23) | 状态：active

### 按工具实际解析的路径授权

- **证据**：`adfddd7`、`89c6657`。目录链接和 Pi 解码的 `file://` URL 都可能让看似位于工作树内的路径指向树外。
- **做法**：自动放行前排除 URL 和展开前缀，再核对真实路径。用 `guard_blocks_url_and_expanded_reads_and_reviews_writes` 同时验证只读拒绝与写入转审。
- **计数**：Seen 1× (2026-12-23) | 状态：active

### 在 Rust 收发边界验证 TS 契约

- **证据**：`2668f75`、`c09b2d7`。生成类型可通过编译，但 64 位数字可能超出 JS 精度，响应也可能同时携带结果和错误。`21228e0` 从原始 JSON 单独读取同步目标，`d0913c2` 的客户端只能构造本机请求，`RpcCall` 往返丢失 `target_node_id`。
- **做法**：新增数字字段复用 `safe_int`，响应保持互斥联合。运行 `cargo test -p hitchd-protocol`，同时覆盖安全整数上下界、双向越界和两种非法响应组合。路由字段从共享参数读取，在 [wire 回归](crates/hitchd-protocol/tests/wire.rs) 和 [客户端测试](packages/protocol/tests/client.test.ts) 同时核对本机省略与远程显式传值。
- **计数**：Seen 2× (2026-12-23, 2026-12-24) | 状态：active

### 对已有配置做原子替换，落盘成功后发布版本

- **证据**：`0a83943` 的 `conflict_replacement_and_failed_persist_preserve_consistency` 和 `competing_patches_publish_one_revision`。只测试首次创建会漏掉覆盖失败和并发旧版本写入。
- **做法**：在写锁内校验版本，同目录临时文件 `sync_all` 后用 `persist` 替换，再更新注册表。Windows 复测连续覆盖、失败后读回和同版本竞争。
- **计数**：Seen 1× (2026-12-23) | 状态：active

### 分开等待 Pi 命令响应与轮次结束

- **证据**：`0be3778` 的 `live_commands_match_responses_and_do_not_steal_turn_events` 覆盖结束事件先到和重试。M1 的 `pi_factory_controls_and_cancellation_during_approval` 复现审批阻塞时取消超时。
- **做法**：按 ID 匹配命令，保留最后一次 `agent_end`。按 `disposition` 区分直接处理和等待 `agent_settled` 的轮次。取消时先关闭审批入口并解除待决审批，再等待 `abort` 回复，覆盖取消期间迟到的请求。
- **计数**：Seen 1× (2026-12-23) | 状态：active

### 按审批 ID 保留选择和驳回草稿

- **证据**：`a5f16c1`、`82c7674`。队列刷新覆盖选择，跨屏宽重新挂载丢失草稿。
- **做法**：仅补齐新审批的初值，按请求 ID 在布局外保存选择和草稿，覆盖队列刷新和跨断点切换。
- **计数**：Seen 2× (2026-12-19, 2026-12-21) | 状态：active

### Linux 产物读取复用已核验的描述符

- **证据**：`77209b5`、`cdee443`。路径校验和读取之间可发生目录或链接替换。
- **做法**：相对已打开目录读写产物，打开后核对文件身份并复用同一描述符，回归测试覆盖目录替换。
- **计数**：Seen 2× (2026-12-02, 2026-12-04) | 状态：active

### 自动放行边界按归一化键值与拆段参数校验

- **证据**：`992fbda2`、`8d96b1e`。首轮实现因键名大小写敏感、短选项含 `=` 时跳过粘连路径拦截、未剥离 `.exe`/`.cmd`/`.bat` 后缀、非布尔沙箱提权字段与空 `kind` 未知键放行导致绕过；前端亦漏同步排队轮次 `turn_started.frozen_config.permission_mode`。
- **做法**：键名统一小写去分隔符；沙箱/提权键实行安全值白名单并拒绝 `env` 注入；短选项校验 `=` 前选项段禁用路径字符，程序名统一小写去后缀并按 `/`/`\\` 切分；前端运行态优先取活跃轮次 `turn_started.frozen_config.permission_mode`。用 `cargo test -p hitchd-acp` 与 `pnpm --filter @hitch/web test` 验证正反双向回归。
- **计数**：Seen 1× (2026-12-28) | 状态：active

### 按命令来源识别可执行文件的绝对路径

- **证据**：`5c52925`。Windows 上 `Path::is_absolute()` 对 `/bin/zsh` 返回 `false`，误把 POSIX 程序路径当成工作区相对路径。
- **做法**：先拒绝 UNC 前缀（`//`、`\\` 及混合双分隔符），再识别单斜杠开头的 POSIX 路径和带盘符的绝对路径。两类正反例在各平台跑同一组测试。
- **计数**：Seen 1× (2026-12-29) | 状态：active

### 逐个实测 ACP 适配器的 YOLO 入口

- **证据**：`5c52925`。本机 `agy acp` 使用 `--dangerously-skip-permissions`，`codex-acp` 2.x 读取 `INITIAL_AGENT_MODE=agent-full-access`，不能照搬 Codex CLI 参数。
- **做法**：升级时实测启动参数和会话能力。创建会话后按返回的模式选项调用 `session/set_config_option` 或 `session/set_mode`，核对实际生效的权限。
- **计数**：Seen 1× (2026-12-29) | 状态：active

### 在首帧前统一 Tauri 窗口装饰和自定义顶栏

- **证据**：`a886349`、`c6d458c`。Windows 窗口显示后再关原生装饰，或前端异步探测桌面环境，都会让首帧闪现双标题栏。
- **做法**：构造窗口时直接 `.decorations(false)`（本仓库在 `from_config` 前设置 `window.decorations = false`），用初始化脚本注入 `__HITCH_DESKTOP_CHROME__`，前端首次渲染同步读取。冷启动和重载都要验证。
- **计数**：Seen 1× (2026-12-29) | 状态：active

### 被取代的刷新必须向调用方返回未确认

- **证据**：`a0a1929`、`8055af4`。挂载前的 `refreshHosts` 被并发请求取代时，仅丢弃响应仍会让调用方沿用旧的在线快照。
- **做法**：被取代的请求显式返回 `null`。调用方只用本次确认的结果放行写入，未确认时中止挂载并保留草稿。用延迟 RPC 验证乱序返回时不会提交。
- **计数**：Seen 1× (2026-12-29) | 状态：active

### 同时检查 macOS Dock 图标的帧表和透明留白

- **证据**：`8449370`。满幅不透明方图在 Big Sur 及以上系统的 Dock 中显得过大，缺帧还会影响 Retina 显示。
- **做法**：在 1024 画布中央绘制宽 824 的连续超椭圆，四周留透明安全区。同步生成 PNG 和含完整 `icp4`–`ic14` 帧表的 `icon.icns`，用 `node scripts/generate-desktop-icons.mjs --check` 校验。
- **计数**：Seen 1× (2026-12-29) | 状态：active

### 在事务内解析挂载标签并复制完整状态

- **证据**：`8873ba6`。省略 `label` 会让各节点按本地旧值补全同一条 LWW 写入，重建挂载还可能复活墓碑中的标签。
- **做法**：写事务内只从 `deleted = 0` 的当前挂载继承 `project_mounts.label`。OpLog 始终带上解析后的 `label` 键，清空时显式写 `null`。
- **计数**：Seen 1× (2026-12-29) | 状态：active

### 远端聊天审批逐次验权，订阅丢帧立即重同步

- **证据**：`51788e9`、`a68e28a`。旧订阅不能证明当前仍有写权限，共享 Mesh 帧通道被 PTY 流量挤满也会漏掉审批更新。
- **做法**：审批前重验信任和挂载可写态。远端断连或超时（404/408）保留控制端 WebSocket。聊天通知或共享帧通道收到 `RecvError::Lagged` 立即触发 `Resync`，空审批快照也要下发以清除旧项。
- **计数**：Seen 1× (2026-12-29) | 状态：active

### 标签页持久化只保留恢复所需的安全字段

- **证据**：`7bbdb87`、`d59de95`。聊天标题可能含原始 prompt，嵌套的草稿键也能命中对象原型。
- **做法**：原始 prompt 和派生标题不写入 `localStorage`，读旧缓存时清除。逐字段检查所有用作索引的键，包括工作区、标签、线程和草稿 ID，拒绝 `constructor`、`__proto__` 等原型链键。
- **计数**：Seen 1× (2026-12-29) | 状态：active

### 用标签实例和节点变更序号核对异步结果

- **证据**：`faa1ec8`、`5dbc9be`、`ba6d608`。重连时摘要可能暂缺，批量关闭和列表回包也可能晚于标签重开或会话变更。
- **做法**：冷订阅、重连缺摘要或切换引擎时，确认目标线程与引擎后才允许发送或建聊。批量关闭按实例 ID 匹配，仅清理关闭前后实际删除的草稿。按节点变更序号拒绝覆盖并发 `pty.spawn`、`pty_exit`、`thread.create` 的旧列表。
- **计数**：Seen 1× (2026-12-29) | 状态：active
