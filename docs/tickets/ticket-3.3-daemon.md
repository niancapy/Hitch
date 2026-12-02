# Ticket 3.3 — Daemon 控制面

`@hitch/daemon` 在 Layer 3 装配 Blackboard、Orchestrator 与 MainAgent。调用 `createDaemon({ config })`，传入绝对路径 `repoRoot` 和 `vaultDir`，然后等待 `start()` 返回实际监听地址。默认监听回环地址，开发端口为 7421，生产端口为 7420。配置模型后开放主 Agent 对话。

- `GET /health` 返回运行时间、节点、队列与待审批数。配置 `authToken` 后，所有 `/api/` 请求须带 Bearer 凭据。
- `POST /api/playbooks/:id/run` 接受任务标题与目标，返回 202 和任务 ID。HTTP 和主 Agent 工具共用 FIFO 调度队列，默认并发数为 2。
- `GET /api/tasks` 与 `GET /api/tasks/:id` 提供列表、运行记录和产物。`GET /api/approvals` 列出待办，`POST /api/approvals/:id/decide` 将决定和反馈交回审批门。
- `GET /api/events` 支持 afterSeq、taskId 和 limit。`GET /api/events/stream` 按 seq 发送 SSE，重连时采用 afterSeq 与 Last-Event-ID 中较大的游标。
- 节点通过 `POST /api/nodes/register` 注册、`POST /api/nodes/:id/heartbeat` 更新负载、`GET /api/nodes` 查看状态。注册表支持标签匹配与心跳超时。
- `POST /api/main-agent/prompt` 接受 text。POST JSON 最大 1 MiB。停机时等待 `close()`，由 Daemon 取消调度并释放 HTTP、SSE、MCP 与数据库。

离线验收使用临时 Git 仓库、SQLite、动态端口、模拟模型和本地 ACP 子进程，覆盖派单、驳回重做、批准、断点续传与停机。根目录运行 `pnpm verify && pnpm build`。
