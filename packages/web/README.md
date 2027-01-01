# Hitch Web 接入

从仓库根目录运行 `pnpm --filter @hitch/web dev`。Vite 将同源 `/health` 和 `/ws` 代理到本机 9400 端口。生产构建命令为 `pnpm --filter @hitch/web build`，网关从根路径提供整个 `packages/web/dist/`。

## 会话与投影

- `src/useGateway.ts` 从 `GET /health` 读取本机 ID。其余读写走 `HitchRpcClient`。页面 URL 中可选的 `token` 仅转交同源 WebSocket。主题偏好存储在 `hitch.theme`。
- 设置与 Hitch Agent 供应商分别使用各自快照中的 `config_revision`。程序路径、默认模型和默认档位去掉首尾空白后，空值以 `null` 提交。冲突后显式刷新。供应商快照只展示 `has_api_key`。地址相同时留空可保留密钥，提交时在 `api_keys` 中省略对应名称。
- `threadSubscribe` 返回的 Promise 可等待首批回放，也可调用其 `unsubscribe()`。最后一个监听者退出时，在线连接发送 `thread.unsubscribe`。切回线程从本页保留的最后序号补帧。断线拒绝在途请求，重连仅恢复活跃订阅。回放与推送按序号合并去重，UI 只消费 `onThreadEvent`。
- 浏览引擎只切换候选列表。选中模型、确认自定义 ID 或使用引擎默认模型后，选择才写入当前草稿。搜索按显示名、模型 ID 和引擎匹配，回车选中高亮项。收藏按节点、槽位和模型 ID 保存在 `hitch.favoriteModels.v1`，仅置顶当前设备已启用引擎目录中的模型。
- 已有会话在发送时先通过 `thread.set_model` 确认引擎、模型或档位变更，跨引擎时空模型 ID 使用目标引擎默认值，同引擎时空 ID 沿用当前模型，可单独调整推理档位。已有固定模型且无法读取默认模型时，重置需明确选择模型。确认后更新原线程摘要并调用 `thread.prompt`，失败保留草稿。其他客户端的 `model_changed` 事件按序号同步引擎。切换回包落后于已收到的变更时保留草稿，带宿主变更的接力仍由线程列表确认。缺少会话摘要时锁定发送。原引擎不可用时需主动选择新模型，浏览列表不会导致跨引擎发送。运行中发送会冻结下一轮的引擎、模型、档位和权限并入队。顶部和时间线的接力操作仍单独开启线程。
- 回滚成功后，时间线、标题和审阅目标统一按事件流投影。`rolled_back` 的 `payload.seq_before_turn` 给出保留边界，标记本身和后续新轮次继续按序追加。刷新页面从 `after_seq: 0` 重放同一规则。
- Rust 方法表和通知类型生成 `thread.list({ project_id? })`、`inbox.resolve_permission` 的可选 `reason`、`event.thread_event({ event })` 和 `event.inbox_updated({ pending })`。

## 网格主机与设备设置

- `hosts.list` 提供服务器和 SSH 目标。按节点 ID 合并设备，已绑定的离线设备仍可在设置栏查看，启动菜单只列在线设备。系统和架构取自该节点返回的设置快照。
- 设置栏独立于当前对话。切换时并发读取设备和供应商快照，只接受最近一次选择的结果。克隆先合并本机公开配置并展示预览，保留远端独有项。确认后按远端供应商修订号写入。
- 设备设置、工种主引擎和降级链、手动接力按目标设备与槽位共用模型目录。工种主设备留空时预览设置栏所选设备，降级步骤留空时跟随主设备，保存时均保留空值。在线节点按需读取 `agent.capabilities_refresh`，重新探测或保存供应商后强制刷新。Hitch Agent 合并供应商快照，设置支持短模型 ID 和完整的 `provider/model`。
- 推理档位优先使用模型声明，其次使用槽位声明，缺省时展示标准档位。空数组表示不支持。切换模型时向上取最近支持的档位，超出范围取最高档。关闭推理不可用时回退到合法默认值或留空。探测结果更新保留未编辑的历史配置。列表为空或陈旧时可刷新，离线也可手动填写模型 ID。
- 编辑和克隆都按同名供应商核对目标设备的原始 `base_url`。比较时去掉首尾空白，地址不含查询或片段时也忽略末尾斜杠。已有密钥的供应商改址后，须输入新密钥或显式选择「清空旧密钥」，后者提交 `api_keys[name] = ""`。
- 扫描、配对与自举由守护进程执行。多台 SSH 主机可以并行自举，页面按 `target_id` 独立展示六阶段进度、错误和重试入口。成功后刷新主机列表，保留其他主机的进度和错误。守护进程会过滤已忽略的 SSH 配置项，本标签页在 `sessionStorage` 记录忽略过的别名，其他标签页可直接输入别名恢复。手动主机没有配置别名，隐藏仅作用于本标签页。
- 各在线设备分别查询 `pty.list`。页面刷新后以本标签页记录的节点 ID 和终端 ID 匹配仍在运行的远程会话。关闭标签会解绑，重新打开从所属节点获取画面。

## 工种、配额和多引擎协作

- 工种画像全局共享。新增时生成稳定的 `profile_id`，重试沿用同一 ID。保存整条有序降级链，设备留空表示跟随，实际选择与降级由守护进程执行。
- 设备配额按 `node_id` 缓存。切换设置目标和重连会重新读取，解除冷却直接使用响应快照。同设备推送使在途旧快照失效。每日费用按网关返回的 UTC 日期显示。
- 接力手动模式仅列出目标设备已启用的引擎。成功后从 `thread.list` 找到目标线程并订阅，按目标线程在本页保留交接摘要。若打开失败，在弹窗中重试打开已创建的线程。

## 双模工作台

- 顶栏、侧栏的「+」、工作区右键菜单和空态共用新建选项。挂载工作区从目标节点的设置快照读取启用的引擎，离线或回包节点不符时不展示引擎。选定 ACP 只创建草稿，发送首条消息才建线程。Shell 和 Agent TUI 直接在主区新建终端。从 Home 启动时，如果节点返回的工作目录属于已有挂载，终端标签会打开在对应工作区。自定义 ACP 需要配置非空的 `tui_command` 才能启动 TUI。
- 空态和新建菜单按工作区加载引擎。读取失败后可重开菜单，或在空态和终端选择框点击「重试加载引擎」。Home 选中的设备离线时，新建对话和终端选择框回到本机。挂载工作区仍绑定原设备。
- 「对话 / 终端」和快捷键 `⌘⇧\`（其他平台 `Ctrl+Shift+\`）切回当前工作区最近使用的同类标签，保留混排、分屏和主区终端画布。没有对话时打开草稿，没有终端时先选择 Shell 或 TUI。输入器中的终端模式使用相同规则，底部终端抽屉独立。模式快捷键会关闭新建菜单和输入器浮层。流式输出期间，菜单保留键盘选择和子菜单焦点。
- 「新建 Worker」按单次选择、目标设备 Agent 的 `opens_as`、全局默认顺序显示打开方式。启用记忆时，启动成功后按设备与工程保存手选值，无工程时按工作目录保存。Chat 通过 `thread.create` 的 `workspace_path` 指定已有目录。Terminal 通过 `pty.spawn` 传入 `cwd` 和 `create_new_worktree`，隔离工作树由目标设备创建。
- 全局偏好读写走 `prefs.ui_surface_get` 和 `prefs.ui_surface_put`。设备设置沿用修订号，跟随全局发送 `opens_as: "follow_default"`。清空 TUI 命令发送 `tui_command: null`，附加参数每行一个，清空发送空数组。
- 单视图、左右和上下分屏共享会话标签。Ctrl + 反引号打开或收起 Shell 抽屉。关闭最后一个视图时立即停止接收该终端的输出并发送 `pty.detach`，可从设备的 `pty.list` 重新打开。同一终端重新挂载要等待解绑确认，`pty.attach` 响应前的旧尾帧会被丢弃。新画布从偏移 0 读取，保留的画布重连时从实际收到的最后字节续传。网关返回空 `snapshot_base64` 时，历史内容由后续二进制帧发送。
- 浏览器只在打开终端时加载 `@hitch/ui-terminal`。窄屏默认保持远端行列数，点「适配本机宽度」才以 `take_control: true` 请求调整。退出横幅可重新启动或关闭。
- 终端检查器每两秒读取 `workspace.diff`。同设备同目录复用已有线程，独立终端的 `thread_id` 和 `turn_id` 均取 `pty_id`，由网关查找 PTY 的工作目录。变更批注按文件、版本和行号拼成单行，经 `ptyWriteInputConfirmed` 粘贴到运行中的 TUI，用户确认后自行提交。普通 Shell 只提供审阅。
- 批注写入要求 WebSocket 已连接、终端已挂载且仍在运行。等待 `pty.write_input` 回执时可以继续编辑，提交按钮暂时禁用。请求 ID 匹配且已入队字节数与完整 UTF-8 文本一致时，只清除该批次中未改动的批注与总评。断线、退出或发送失败时保留草稿并提示原因。普通按键走 `ptyWriteInput` 二进制通道，`id: null` 的 `pty_input_failed` 只提示终端输入错误。

## Diff 与桌面

- 选中对话后从「变更」打开整页审阅，也可在检查器的 Diff 标签页直接批注或展开。进入页面、切换轮次或点击「刷新变更」时，`workspace.diff` 使用已订阅的 `thread_id` 和最近一轮 `turn_id`。切换视图后丢弃旧读取响应。
- 点击行、按住 Shift 点击或拖选。删除行按旧路径与旧行号定位，新增行按新路径与新行号定位，纯上下文默认取新侧。起止行必须属于同一侧。批注随输入更新，`App` 按线程在内存中保存批注、正在编辑的条目及总评。重新加载浏览器会结束这次编辑。
- `workspace.submit_review_batch` 发送生成类型 `ReviewBatchSubmission`。当前网关从 HEAD 比较工作区，读取结果仅含 `DiffFile[]`，提交时 `git_tree_oid` 暂用符号引用 `HEAD`，无法标识不可变快照。总评随首条 `body_md` 末尾的独立段落发送。失败保留原稿，成功清空对应线程并可点击「查看对话」跟进同一订阅的新轮次。
- 桌面可复用 `@hitch/ui-core` 的 Workbench、Timeline、Inbox、Composer、Settings 和 AnnotateDiffView，引入 `@hitch/ui-core/styles.css`，在 Tailwind 构建中扫描共享组件源码。WebView 可通过 `HitchRpcClient` 的 `socketFactory` 适配传输。
- 后台权限推送按 `request_id` 去重。默认在 Tauri 窗口派发 `hitch:background-permission`，事件 `detail` 只包含 `request_id`、`thread_id`、`tool_name`。检测到 `__TAURI__.core.invoke` 时，通过 `@hitch/desktop` 的 `notifyInbox` 发送工具名和审批提示。浏览器和 PWA 只更新 Inbox。宿主可传入 `<App onBackgroundPermission={callback} />` 接管通知并接收 `PermissionRequest`。
