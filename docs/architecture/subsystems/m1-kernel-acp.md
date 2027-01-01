---
title: M1 内核与引擎接入
summary: 协议、存储、七类引擎与 CLI 的实现边界和验收入口。
applies_to:
  - "crates/hitchd-acp/**"
  - "crates/hitchd-bin/src/main.rs"
  - "crates/hitchd-bin/tests/cli.rs"
  - "crates/hitchd-protocol/**"
  - "crates/hitchd-storage/**"
  - "packages/protocol/**"
  - "runtime-assets/pi-extensions/**"
---

# M1 内核与引擎接入

## 协议与存储

- [hitchd-protocol](../../../crates/hitchd-protocol/src/rpc.rs) 的 Rust 方法表同时生成请求、方法名和 TS 参数与结果映射。[导出测试](../../../crates/hitchd-protocol/tests/export.rs) 逐文件核对生成目录。JSON-RPC 响应在 `result` 与 `error` 中二选一，64 位数字在收发两端限制为 JS 安全整数。
- [hitchd-storage](../../../crates/hitchd-storage/src/lib.rs) 的 `Storage::open` 先独占 `state.sqlite.lock`，再检查 WAL 模式并运行迁移。
- [线程事件](../../../crates/hitchd-storage/src/threads.rs)在事务内分配递增序号，写入前由 `SecretRedactor` 脱敏。创建线程和追加事件时都重读工作区根目录的 `.env*` 常规文件，跳过示例和模板。即使文件长度与修改时间相同，也会登记新密值并保留已见密值。敏感键按完整词段匹配（如 `API_PIN`），纯数字至少 4 位，其他非空、非占位值沿用短密钥规则。与密值完全匹配的 JSON 数字也替换为掩码。广播使用已提交的事件，回放只取 `seq > after_seq`。

## 进程、注册表与会话

托管进程在应用槽位环境后统一移除 `HITCH_CLI_TOKEN`。Stdio ACP、Pi RPC、引擎探测和模型目录进程还会清掉独立 MCP 票据并设置 `HITCH_AGENT_CONTEXT=1`。Agent TUI 启动器过滤 `HITCH_*` 槽位变量，在最终命令上清除主人令牌、MCP 票据和继承的 Broker 等会话凭证，并设置同一 Agent 标记。人工 Shell 沿用原有环境规则。持有 Agent 标记或会话令牌的进程只能读命令指南、查看版本与帮助，或以专用工具令牌运行 `tool-proxy`。主人命令在打开运行文件、数据库和读取正文前拒绝这些会话。

- [ManagedChild](../../../crates/hitchd-acp/src/process_cage/mod.rs) 托管探针和引擎。Unix 为独立进程组启动[监护进程](../../../crates/hitchd-acp/src/process_cage/unix.rs)。Linux、BSD 等用 `pipe2(O_CLOEXEC)` 创建控制管道。macOS 等用进程级读写锁隔离管道创建及 `FD_CLOEXEC` 设置（写锁）与派生引擎（读锁）。若父进程被 `SIGKILL` 等异常终止，监护进程从控制管道读到 EOF，向进程组发送 `SIGTERM`，宽限期后再发 `SIGKILL`。Windows 默认隐藏窗口，挂起创建、绑定 JobObject 后再恢复主线程。
- [NodeAgentRegistry](../../../crates/hitchd-acp/src/registry.rs) 在目标节点核对版本，同目录临时文件同步并原子替换成功后才发布新配置。新会话通过 `acquire_session` 检查开关，已有租约保留原启动配置。
- [spawn_endpoint](../../../crates/hitchd-acp/src/lib.rs) 返回 `Box<dyn AcpEndpoint>`。Codex、Antigravity、Claude、OMP、CustomAcp 使用 [stdio ACP](../../../crates/hitchd-acp/src/stdio_acp.rs) 的 JSON-RPC。审批按 `kind` 精确匹配 `allow_once`、`allow_always` 或 `reject_once`，返回 `selected` 和对应的 `optionId`。缺少匹配项时终止会话并报错，只有取消整轮才返回 `cancelled`。
- [Antigravity](../../../crates/hitchd-acp/src/quirks.rs) 在 Ask 下仅对受信任工作树内的 `read`、`edit` 自动选择 `allow_once`，前提是对端提供该选项。仅当 `end_turn` 无工具调用且回复符合服务端配额或限流错误格式时，才判定配额耗尽。HTTP 429 识别服务端错误、重试指令和等待时长，忽略末尾的文档指引。请求头语法、教程、问答和代码示例按正常结束处理。

网关仅将 Auto 会话标记为受信任，预热进程按信任状态隔离。五种 Stdio ACP 引擎在受信任 Auto 下仅选择对端提供的 `allow_once`。文件请求递归检查输入、locations 和 diff 路径，字段名忽略大小写、连字符和下划线。搜索可默认使用工作目录，其他文件操作必须提供目标。省略 kind 时需要明确的 locations 或 diff 路径，或符合文件工具字段白名单且有明确文件目标。未知路径、网络或补丁字段、混入命令、路径穿越、URL、展开前缀、悬空链接及真实路径越界均转人工审批。新文件检查最近存在的父目录。

Stdio execute 和 Pi bash 共用 Auto 命令检查。只接受明确的命令、参数、工作目录和已知元数据。环境覆盖、未知字段、重复命令或工作目录别名均转审。文件和命令请求的沙箱与提权字段只接受已知安全值，例如 `sandbox_permissions: "use_default"`、`sandbox: true` 或明确关闭绕过选项。

- 可执行文件可用绝对路径，按文件名识别程序时忽略 ASCII 大小写和 `.exe`、`.cmd`、`.bat` 后缀，统一检查 Git、解释器及 sh、bash、zsh 的 `-c` / `-lc` 包装。相对脚本和路径参数须在工作区内。逐段检查 `&&` 和常用过滤管道，允许 `2>&1` 及输出到 `/dev/null`，其他重定向转审。
- Git 提交消息按文本处理，show 和 diff 的 `<rev>:<relpath>` 检查相对路径。选项名与参数值分别检查，含 `=` 的选项也不能在等号前粘连路径。粘连路径的短参数、强推、危险 Git 配置、提权、系统破坏、其他受限 Shell 和解释器内联执行参数转审。
- Auto 不读取 Ask 的前缀配置。命令检查不约束可执行文件及项目脚本内部行为，仅在信任项目和工具链时启用 Auto。

## 会话模型与推理档位

Stdio 用 `initialize` 和 `session/new` 返回的当前模型识别能力。只有显式指定非空模型并成功应用配置后，才把模型写入 `ModelPin`。未固定模型的会话重建时可采用新的槽位默认值。

模型配置优先走 `session/set_config_option`，旧接口走 `session/set_model`。旧接口仅调档位时可临时尝试 `effort` 选择器，后续切模型仍可内联档位。模型响应中的 `configOptions` 可更换模型和档位 ID、档位列表乃至移除档位。按新选项精确匹配，`off` 与 `none` 仅互为别名。其余已知档位按 minimal、low、medium、high、xhigh、max、ultra、persistent 向上就近匹配，超出范围取最高支持值。显式档位没有可用选择器或无法匹配时返回错误。

清除选择时优先恢复引擎报告的默认值。忽略空白的 `currentValue` 和 `defaultValue`。仅初始化和切模型时可用 `currentValue` 推断默认档位，调档回包只采信显式 `defaultValue`。换模型后若回包仍沿用手动档位，且未声明新默认值，则沿用新模型仍支持的原默认档位。

Pi 在 `get_state` 后按模型、思考级别的顺序应用，报告了 `thinkingLevel` 时可据此恢复初始值。Pi 同引擎切换时裸模型名沿用当前供应商，成功应用后按 `provider/model` 保存，冷启时恢复相同供应商。

[模型探针](../../../crates/hitchd-acp/src/model_catalog.rs) 在独立的无工具工作区内使用一次性会话。保留当前模型和各候选自带的能力，仅切换模型选择器中尚未采到档位的其他候选。额外探测最多 24 次、共 4 秒，计入单槽 8 秒上限。方法不支持或超时即停止，保留已取得的结果。探针不发用户指令，当前模型的档位不能推给未探到的模型。

## OMP（oh-my-pi）

- 线协议使用 `{"slot":"omp"}`，展示名为 `OMP`。旧配置缺少 `[agents.omp]` 时默认禁用。首次建配置时参与 CLI 自动发现。禁用后停止新建会话并移出 Worker 目录，已有会话保留租约。
- 目标节点运行 `omp login` 后，默认复用 `~/.omp/agent`。版本探针只执行 `--version`，识别 `omp/19.9.0`。登录状态是本机估计值。常用供应商密钥环境变量非空，或 `agent.db` 和任一配置文件（`config.yml`、`models.yml`）同时存在时标记 Ready。只发现其中一类时为 Unknown，均未发现则提示登录。探针不读取文件内容，也不验证凭据有效期。
- `binary_path` 默认为 `omp`。Chat、Bot 和自动 Worker 使用 `omp acp --no-session`。19.9.0 仍会创建会话 JSONL，因此每个端点追加独立临时 `--session-dir`（Unix 权限 `0700`），释放时清理。OMP 自身仍可维护本机配置、数据库与缓存。
- Ask 和 Auto 都传 `--approval-mode always-ask`，Ask 逐次人工审批，Auto 复用工作区检查，越界和高风险请求转审。Full Access 传 `--approval-mode yolo`，关闭 OS 沙箱，残余审批按可用选项放行。预热池按权限档位和配置版本隔离。OMP 的 `default`、`plan` 是规划模式，不参与权限选择。
- 模型与思考强度取自 `session/new.configOptions`，通过 `session/set_config_option` 发送实际的 `configId`。19.9.0 使用 `model`（值为 `provider/model`）与 `thinking`（类别为 `thought_level`）。无可用模型时可能缺少模型选项。网关用两份配置和 `agent.db`、`models.db` 的文件大小与修改时间更新进程内缓存指纹。模型发现失败沿用已有目录并标记降级。

## Pi 会话与审批

- 两种 Pi 共用 [JSONL 传输](../../../crates/hitchd-acp/src/pi_rpc.rs) 和 [事件适配](../../../crates/hitchd-acp/src/pi_endpoint.rs)，以 `get_state` 获取会话和当前 provider，支持 `provider/model`、沿用 provider、单独设置思考级别和 `abort`。对带 ID 的 `extension_ui_request` 弹窗（`confirm`、`select`、`input`、`editor`），即使在轮次外也自动回复取消。
- Hitch Agent 将 `PI_CODING_AGENT_DIR` 设为 `HITCH_HOME/runtimes/pi/agent-dir`。Pi 继承宿主环境，启动时将用户 Pi 目录（默认 `~/.pi/agent`）的 `skills`、`extensions`、`prompts`、`themes`、`git`、`npm`、`models.json`、`settings.json` 和已有 `auth.json` 复制到 `HITCH_HOME/runtimes/pi/system-mirror/<会话目录>`，跳过旧会话和其他缓存。`PI_CODING_AGENT_DIR` 和 `PI_CODING_AGENT_SESSION_DIR` 指向副本及其 `sessions` 子目录，同时传 `--no-session`。迁移、认证和锁文件写入副本，结束或 Drop 时清理。
- 系统 Pi 探测模型时只从用户目录复制已有的 `models.json` 和 `auth.json`，以读取 `/login` 凭据。临时副本在 Unix 下权限为 `0700`，探测结束即清理。模型元数据经 `SecretRedactor` 脱敏后才写入 `model-catalog.json` 或返回 RPC。
- 每个 Pi 会话持有副本内的 `.lease.lock` 排他锁。启动时串行执行孤儿回收、建目录和取锁，再独立复制资源。仅回收 `session-*` 下未持锁的副本（含旧版无锁目录），跳过仍在运行的会话。
- Pi 1.11 托管启动器会指定安装根目录。会话通过 `PI_PACKAGE_DIR` 指向独立的包元数据与资源副本，版本探针使用临时包元数据和空配置目录，避免启动清理改动宿主安装目录。
- 两者都通过 `--extension` 加载[权限守卫](../../../runtime-assets/pi-extensions/hitchd-guard.ts)。自动放行只接受本地字面路径，同时校验词法范围和真实路径，目标缺失时检查最近已存在父目录及 Unicode 候选拼写（NFD、NFC、弯引号和空格变体）。候选越界或指向多个现存目标、含空字节、盘符相对路径、MSYS 盘符别名和 Windows 无盘符根相对路径均不得自动放行。`file://` 等 URL 和以 `~`、`@` 开头的路径在只读模式下被拒绝，其他模式下转交审批。只有受信任工作树可自动放行范围内写入。
- [PermissionBroker](../../../crates/hitchd-acp/src/permission_broker.rs) 在 `127.0.0.1` 校验会话令牌，仅在活动轮次内受理审批。不受信任的 Auto 降为 Ask。Ask 下 Bash 自动放行须同时匹配配置的命令前缀和安全参数白名单。跨轮请求失效，`CancelTurn` 关闭审批入口并触发 `abort`，轮次以 `Cancelled` 结束。

监听任务管理回环套接字、连接和待决审批。显式 `shutdown()` 等待任务退出，中断等待后可再次等待。会话 `Drop` 在回收进程树前请求取消监听任务，资源由运行时异步释放。Unix 上并发 `fork` 的子进程在清理继承的描述符前仍可能短暂持有套接字，因此[关停测试](../../../crates/hitchd-acp/tests/pi_rpc.rs)分别验证审批通道关闭、回环端口在时限内拒绝连接和进程树退出。

## CLI 验收

[Bot 命令](../../../crates/hitchd-bin/src/cli/bots.rs) 通过 `hitch skills get bots` 和 `hitch agent-context --json` 共用命令目录。可用 `hitch bot create --name Scout --node local` 创建，再用 `hitch bot ask @scout --file -` 从标准输入提问。`bot send` 默认返回投递回执，带 `--wait` 时与 `bot ask`、`bot consult` 一样按轮次等待终态。长等待每 15 秒向 stderr 输出 `_keepalive`，超时退出 124。推荐带单位的 `--timeout 30s`。

[hitchd-bin](../../../crates/hitchd-bin/src/main.rs) 提供 `hitchd --version`、`hitchd self-test` 与 `hitchd probe [--home <dir>] [--json]`。自检使用独立临时目录，核对 WAL、锁冲突、关闭重开后的脱敏事件、配置版本冲突和磁盘与热加载结果的一致性。

`hitchd probe` 按 `--home`、`HITCH_HOME`、`~/.hitch` 的顺序选择目录，只读加载 `node.local.toml`。首次探测若缺少配置，仅在内存中使用默认值，不写入 `~/.hitch/node.local.toml` 或指定目录下的配置文件。

五个标准槽位和已配置的自定义槽位并发探测，禁用项仅报告静态状态。[探针](../../../crates/hitchd-acp/src/probe.rs)在执行版本检查和认证命令前、处理命令结果时复核注册表开关。若槽位在探测期间被禁用，探针丢弃命令结果，停止后续命令并返回禁用状态。

[工作台命令](../../../crates/hitchd-bin/src/cli/mod.rs) 复用同一二进制，入口名为 `hitch` 或 `hitch.exe` 时使用 `hitch` 帮助。开发时可直接运行 `hitchd hosts list --online` 或 `hitchd send --node local --wait --file -`。全局参数可在命令前后传入。超时支持 `30s` 等带单位值，裸整数在两种 send 命令中按秒，其余按毫秒。长等待每 15 秒向 stderr 输出一次心跳，超时返回 124，不自动取消在途任务。

`agent-context --json` 的 Schema v1 和 `skills get [topic]` 共享[命令表](../../../crates/hitchd-bin/src/cli/guide.rs)。成功直接输出结果，`--full` 保留详细字段，`thread watch` 按行输出事件。JSON 错误包含 `ok: false` 和 `error.{code,message,retryable,nextSteps}`。本机超时、断连或发送前节点离线时可重试。网关已返回的写入错误会按原 ID 回放，标记为 `retryable: false`。写命令未指定 `--request-id` 时自动生成 UUID，JSON 结果回显 `request_id`，非对象返回值放在 `result`。仅在 `retryable: true` 时自动重试，沿用同一 ID 和参数。通用错误退出 1，用法错误退出 2。只读发现不会初始化节点。诊断仅报告目录配置状态，不回显凭证和引擎诊断原文。`doctor` 和 `status` 在守护进程离线、端口被占或认证失败时通过 `problem` 报告原因。无法通过健康检查时 `online` 为 `false`，保留 `status` 退出码 0。发现文件无效时仍可离线读取指南和命令表。

`hosts list` 以节点 ID 合并已绑定 SSH 目标，区分在线、离线缓存和未配对目标。`hosts ping` 用目标节点的只读设置请求核对节点 ID 并测量往返时间。跨机发送要求目标在线且可以唯一确定可写挂载，支持 ID、标签和路径。创建 Direct 后按需切模，再提交正文。等待时按线程订阅回放与增量，只消费匹配的 Turn。Worker 审批必须匹配当前派发、运行、请求与内容 ID。见[发现与隔离测试](../../../crates/hitchd-bin/tests/cli_foundation.rs)和[跨设备回归](../../../crates/hitchd-bin/tests/gateway/cli_workspace.rs)。

子命令支持 `--help` 和 `-h`。项目与挂载的 `upsert` 接受对应 RPC 的 JSON 参数对象或 `--file <path|->`。挂载的 `node_id` 可写 `local`。租约操作使用 `mount lease acquire|renew|verify|release --mount ID --run ID`，后三种需传 `--epoch`，获取和续期默认 60 秒。`workspace inspect` 检查目标节点上的路径。`workspace sync` 需指定目标节点、源与目标挂载和租约版本，支持传入源文件哈希映射。`worker show` 与 `worker cancel` 优先匹配活跃任务，多个候选时用 `--dispatch` 消歧。交互式 PTY attach、resize 和 detach 留待后续迭代。
