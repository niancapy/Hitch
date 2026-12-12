# Ticket 9.1：ACP 会话控制

`@hitch/shared` 导出 `AcpAgentCapabilitiesSchema`、`AcpSessionModelStateSchema`、`AcpSessionModeStateSchema`、`AcpSessionUpdateSchema` 及对应类型。用 `isAcpSessionUpdate(update, 'agent_thought_chunk')` 等收窄已知更新；未知类型保留扩展字段，已知类型缺少必填字段则拒绝。

`AcpSessionDriver.start()` 后可用 `getCapabilities()` 查看能力。`loadOrCreateSession()` 仅在有会话 ID 且支持恢复时调用 `loadSession()`，否则新建；恢复失败不会静默新建。`getSessionState()` 返回独立快照，`setModel()` 和 `setMode()` 仅在请求成功后更新缓存。

`prompt()` 中断时先发无 ID 的 `session/cancel`，挂起及新到的权限请求均回复 `cancelled`。收到对应响应后，以 `ACP request aborted` 拒绝本轮并保留会话。超过 `cancelGraceMs`（默认 500 毫秒）未收到响应则关闭进程树。非提示请求中断和普通请求超时仍直接关闭驱动。上层调用方若主动 `close()`，会话不再可用。

离线验收：`NODE_USE_ENV_PROXY=0 pnpm verify && pnpm build`。
