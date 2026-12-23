# Hitch 桌面宿主

在仓库根目录依次执行 `pnpm --filter @hitch/web build`、`cargo build -p hitchd-bin` 和 `cargo run --manifest-path packages/desktop/src-tauri/Cargo.toml`。Web 资源由 `hitchd` 提供。桌面工程独立锁定依赖，只复用内核的 `process_cage` 源码。

宿主从当前用户的交互会话启动。`HITCH_LISTEN_ADDR` 接受带非零端口的回环 IP，默认 `127.0.0.1:9400`。授予主窗口 IPC 权限前，宿主要求 `GET /health` 返回 HTTP 200，JSON 中 `status` 为 `ok`、`service` 为 `hitchd`、`protocol` 为 `hitch-rpc-v2`，且 `node_id` 和 `daemon_version` 均为非空白字符串。端口已占用且健康响应异常时启动失败。连接失败时按 `HITCHD_BIN`、宿主同目录、仓库 `target/debug`（仅调试构建）、`PATH` 的顺序查找 `hitchd`。

窗口关闭时隐藏到托盘。`CmdOrCtrl+Shift+H` 唤醒主窗口，快捷键冲突时使用托盘。选择「退出 Hitch」时只回收宿主自己启动的进程树。

Web 端通过 `isTauriDesktop()` 探测桥接。`notifyInbox(title, body)` 请求原生通知，`getDaemonStatus()` 返回 `{ address: string, healthy: boolean }`。两个异步方法在桥接不可用时拒绝 Promise。原生能力仅授予本机主窗口。
