# Ticket 8.1 ACP 自动探测与回退驱动契约

## 运行时契约

`@hitch/shared` 导出 `ACP_PRESET_PRIORITY`，顺序固定为 `antigravity`、`codex`、`claude-code`、`gemini-cli`、`dsh`。`DetectedAcpPreset` 包含预设名、`acp` / `cli_fallback` / `unavailable` 模式、可用状态、命令、参数、解析路径、配置来源与可选诊断原因。

Schema 保证 `available === (mode !== 'unavailable')`。不可用时 `resolvedPath` 必须为 `null`，其余模式必须有非空路径。命令和参数禁止 NUL，命令、路径和诊断文字须非空且去除首尾空白。未知字段拒绝。运行时响应新增的检测结果、自动配置、主机信息和 `executionMode` 均为可选字段，旧响应仍可解析。

## 探测规则

`resolveExecutable` 只检查文件系统，不启动子进程或联网。POSIX 按 `PATH` 搜索可执行普通文件，Windows 按大小写不敏感的 `PATH` 键和 `PATHEXT` 搜索普通文件。`detectAcpPresets` 逐个处理预设，先解析原生 ACP，再尝试已配置的 CLI 回退，非法环境覆写记录到该预设的 `reason`，不会中断其他预设探测。首选策略始终优先原生 ACP，然后才选择 CLI 回退。

## Windows 批处理启动边界

Windows `.exe` 和 `.com` 目标仍由进程组助手直接启动。`.cmd` 与 `.bat` 目标经 `ComSpec /d /s /c` 启动。批处理路径和静态参数拒绝 NUL、CR、LF、`& | < > ^ % ! "`，普通空格、冒号、反斜杠、点和括号可用。命令封装和校验由 `resolveWindowsCommand` 纯函数提供，Linux 单测可显式使用 `platform: 'win32'` 探测路径规则。

## CLI 回退接口

`CliFallbackSessionDriver` 实现 `MainAgentSessionDriver` 的 `start`、`createSession`、`prompt` 和 `close`。它复用 `PtyFallbackDriver`，启动前解析可执行文件，prompt 文本只经 stdin 传递，stdout 按文本块发出 `agent_message_chunk`。非零退出、启动失败、超时和取消会以命令及截断 stderr 摘要报错。关闭会中止并等待正在运行的 prompt 完成。

## 验收命令

```sh
pnpm --filter @hitch/shared typecheck
pnpm --filter @hitch/shared test
pnpm --filter @hitch/core-drivers typecheck
pnpm --filter @hitch/core-drivers test
```

Windows 实机还需复核 `.cmd` / `.bat` 启动和进程树清理。两包当前没有 `lint` 脚本。
