# Ticket 6.2 · 双引擎主 Agent

Daemon 从 `vault/roles/main.yaml` 读取默认引擎。`HITCH_MAIN_DRIVER=acp` 配合 `HITCH_MAIN_CLI_PRESET=antigravity` 或 `codex` 即可启动；显式设置空/空白或非法 `HITCH_MAIN_DRIVER` 启动时直接报错。首次 prompt 建立 ACP 会话（`cwd` 指向 Daemon `repoRoot`）并注入角色提示与长期记忆，后续回合复用进程。仅透传可执行且允许 ACP 的 MCP。权限以角色规则判定，需要审批时进入 Daemon 审批队列；缺少可识别 `action` 或无审批处理器时均默认拒绝。取消、重置、切换与停机均清理子进程。

Pi 配置使用 `HITCH_PROVIDER_API`（`openai-completions` 或 `anthropic-messages`）、`HITCH_PROVIDER_BASE_URL`、`HITCH_PROVIDER_MODEL`、`HITCH_PROVIDER_NAME` 和 `HITCH_PROVIDER_API_KEY`。原有 `HITCH_MODEL_ID`、`HITCH_MODEL_BASE_URL`、`HITCH_MODEL_API_KEY` 继续有效。`secret://name` 使用 `HITCH_SECRET_NAME` 解析。Pi 代理商请求直连对应 API 传输层并隔离底层 SDK 宿主环境变量（包括 `OPENAI_CUSTOM_HEADERS`、`ANTHROPIC_CUSTOM_HEADERS`、`OPENAI_ORG_ID`、`OPENAI_PROJECT_ID`），留空凭据时绝不回退读取宿主机 `process.env`；`prompt()`、`getMessages()` 与事件日志均对 `apiKey` 及 `headers` 认证凭据脱敏且不破坏消息结构字段。

`GET /api/main-agent/runtime` 返回引擎、运行状态、编译哈希和可选预设。`POST` 使用同一路径，成功返回新摘要，切换仅在当前 Daemon 生命周期有效。Pi 请求提交 `driver: pi` 及 Provider 配置，或使用已配置的模型档案。ACP 请求提交 `driver: acp`、`cliPreset` 和可选 `modelProfile`。共享 Schema 校验后，HTTP 层对显式 `command`、`args` 返回 400，发生在驱动工厂调用之前。管理员可在本地设置 `HITCH_ACP_<PRESET>_{CMD,ARGS}`，编程调用也可指定命令。非法参数返回 400；进行中的 prompt、审批或切换冲突返回 409。

`hitch agent --json` 查看摘要，`hitch agent --driver acp --preset codex` 切换 ACP。Pi 示例为 `hitch agent --driver pi --model example --base-url https://api.example.com/v1 --api-key secret://provider`。Ink 导航按 `m` 选择预设，对话输入 `/agent` 查看用法。Web 对话顶栏提供 ACP 选择器与 Pi 表单。公开摘要仅含 provider、api、model、baseUrl、hasApiKey。切换事件写入同一脱敏摘要。

集中验收使用 `NODE_USE_ENV_PROXY=0 pnpm verify && pnpm build`，ACP 由本地 Node 测试进程模拟，Provider 使用离线模型或桩。
