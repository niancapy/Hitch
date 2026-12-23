# Hitch 的 Pi 扩展

M1-T05 在这里实现 `hitchd-guard.ts`，供 BuiltinPi 和 SystemPi 通过 `--extension` 加载并向 Rust 权限代理请求审批。

M5 增加 `coordinator-bridge.ts`，仅主控 Bot 会话挂载编排工具。扩展随运行时释放到 `~/.hitch/runtimes/extensions/`，子 Worker 无编排工具。
