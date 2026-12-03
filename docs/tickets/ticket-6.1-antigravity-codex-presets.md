# Ticket 6.1 · Antigravity 与 Codex 预设

| CLI 预设 | ACP | PTY | 工作区 Skill 根目录 |
| --- | --- | --- | --- |
| `antigravity` | `agy acp` | `agy -p` | `.agents/skills/` |
| `codex` | `codex-acp` | `codex exec` | `.agents/skills/` |

`resolveAcpPreset` 和 `resolvePtyFallbackPreset` 逐字段采用显式覆写、环境变量、内置默认值的优先级。环境变量分别使用 `HITCH_ACP_<PRESET>_CMD` / `_ARGS` 和 `HITCH_PTY_<PRESET>_CMD` / `_ARGS`，预设名转大写并将连字符转为下划线。`_ARGS` 使用 JSON 字符串数组，参数内可保留空格，`[]` 清空默认参数。空白命令、畸形 JSON、非数组或无效参数项会在启动前报错。

主角色设置 `runtime.driver: acp` 时必须声明 `cli_preset`，挂载的 MCP 必须包含 `main` scope 且允许 `acp_passthrough`。现有 Pi 主角色仍使用原有资产配置。

`MainAgentRuntimeSwitchRequestSchema` 接收带 `driver` 的对象。ACP 需要 `cliPreset`，可传 `modelProfile`、`command`、`args`。Pi 可传 `modelProfile` 与 `provider`；后者使用 `api`、`model`、HTTP(S) `baseUrl`，支持 `openai-completions` 与 `anthropic-messages`。`apiKey` 可传明文或 `secret://<name>`。构造公开响应时使用 `summarizeProvider` 提取 `provider`、`api`、`model`、`hasApiKey`，再用 `MainAgentRuntimeResponseSchema` 校验。

离线验收运行 `NODE_USE_ENV_PROXY=0 pnpm verify && pnpm build`，覆盖临时 Vault 的主角色编译、本地 ACP 会话握手与进程回收、预设覆写和 Provider 脱敏。运行时切换端点与客户端交互由 Ticket 6.2 接入。
