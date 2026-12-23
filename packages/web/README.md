# Hitch Web 接入

从仓库根目录运行 `pnpm --filter @hitch/web dev`。Vite 将同源 `/health` 和 `/ws` 代理到本机 9400 端口。生产构建命令为 `pnpm --filter @hitch/web build`，网关从根路径提供整个 `packages/web/dist/`。

## 会话与投影

- `src/useGateway.ts` 从 `GET /health` 读取本机 ID。其余读写走 `HitchRpcClient`。页面 URL 中可选的 `token` 仅转交同源 WebSocket。主题偏好存储在 `hitch.theme`。
- 设置与 BuiltinPi 供应商分别使用各自快照中的 `config_revision`。冲突后显式刷新。密钥留空时在 `api_keys` 中省略对应名称，读取只展示 `has_api_key`。
- 断线拒绝所有在途请求。重连按线程恢复 `thread.subscribe`，回放响应与同时到达的推送按序号合并去重。UI 只消费 `onThreadEvent`，避免再次追加订阅返回值。写入失败后由用户决定是否重试。
- 现阶段网关扩展为 `thread.list({ project_id? })`、`inbox.resolve_permission` 的可选 `reason`、`event.thread_event({ event })` 和 `event.inbox_updated({ pending })`。Rust 生成契约合入后可收回手写扩展。

## Diff 与桌面

`src/App.tsx` 中的 `Tabs.Content value="diff"` 与移动检查器共享同一个入口。按选中的 `thread_id`、`turn_id` 调用 `client.workspaceDiff`，批注通过 `client.workspaceSubmitReviewBatch` 发送生成类型 `ReviewBatchSubmission`。桌面端可从 `@hitch/ui-core` 复用 Workbench、Timeline、Inbox、Composer 与 Settings，引入 `@hitch/ui-core/styles.css`，在 Tailwind 构建中扫描共享组件源码。WebView 可通过 `HitchRpcClient` 的 `socketFactory` 适配传输。
