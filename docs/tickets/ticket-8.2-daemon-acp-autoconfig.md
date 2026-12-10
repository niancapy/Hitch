# Ticket 8.2 Daemon 主 Agent 自动配置

## 启动与切换

Daemon 复用调用方注入的主 Agent。自行装配时，`HITCH_MAIN_DRIVER` 和启动时提供的模型或 Provider 优先，其次读取运行目录下的 `main-agent-runtime.json`。缺少主角色时仍可启动服务。保存的选择无法恢复时，Daemon 记录诊断并继续按角色配置启动。

默认 Pi 角色未配置模型时，Daemon 探测五个预设并优先选择原生 ACP，再考虑官方 CLI 回退。同模式内按 `antigravity`、`codex`、`claude-code`、`gemini-cli`、`dsh` 排序。角色指定 ACP 时沿用角色选择。没有可用命令时，运行时接口返回 `available: false`。探测仅检查文件系统，首次 prompt 才启动进程。

`POST /api/main-agent/runtime` 接受预设或 Pi 配置。切换成功会清除自动配置标志。通过 `secret://<name>` 引用的 Pi 密钥可在重启时重新解析。明文 `apiKey` 或认证请求头仅在内存中生效，切换时清理旧文件。其他选择以同目录独占临时文件写入，再经 `rename` 发布。运行时文件与 HTTP 接口都只接受预设选择，命令覆盖由本机环境配置。

## 探测与诊断

`GET /api/main-agent/runtime` 返回 `detectedPresets`、`autoConfigured`、主机和实际监听端口。ACP 运行时的 `executionMode` 指示 `acp` 或 `cli_fallback`。只安装官方 CLI 时，Codex 和 Antigravity 使用 8.1 的回退驱动，经 stdin 传入 prompt。

`POST /api/main-agent/runtime/detect` 接受空请求体、`{}` 或 `{ "autoConnect": true }`。每次调用都刷新探测结果。自动连接在主 Agent 空闲且有可用预设时保存选择，发布 `main_agent_runtime_changed` 黑板事件并通知 SSE 客户端。当前没有可用预设时保留连接。输入非法返回 `400`，切换中、运行中或等待审批时自动连接返回 `409`。

Prompt 找不到目标命令时返回 `503` 并提示安装或切换。握手、进程退出和流关闭错误返回 `502`，超时返回 `504`。服务端在 stderr 记录脱敏、限长的根因摘要，可从 Daemon 日志核对。

## 跨源访问

设置 `HITCH_CORS_ORIGINS=https://console.example,http://localhost:3000` 可允许这两个来源跨源访问。配置须为 HTTP(S) origin，通配符、路径、查询、片段和用户凭据均会导致启动校验失败。命中的 `/health` 和 `/api/*` 预检返回 `204`，允许 `Authorization`、`Content-Type` 和 `Last-Event-ID`。配置了 `HITCH_AUTH_TOKEN` 的 API 对实际请求继续执行 Bearer 校验。

## 开发验证

```sh
pnpm --filter @hitch/main-agent --filter @hitch/daemon typecheck
pnpm --filter @hitch/main-agent --filter @hitch/daemon test
pnpm --filter @hitch/main-agent... --filter @hitch/daemon... build
```
