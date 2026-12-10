# Ticket 8.1 ACP 自动探测与回退驱动契约

## 运行时契约

`@hitch/shared` 导出 `ACP_PRESET_PRIORITY`，顺序固定为 `antigravity`、`codex`、`claude-code`、`gemini-cli`、`dsh`。`DetectedAcpPreset` 包含预设名、`acp` / `cli_fallback` / `unavailable` 模式、可用状态、命令、参数、解析路径、配置来源与可选诊断原因。

Schema 保证 `available === (mode !== 'unavailable')`。不可用时 `resolvedPath` 必须为 `null`，其余模式必须有非空路径。命令和参数禁止 NUL，命令、路径和诊断文字须非空且去除首尾空白。未知字段拒绝。运行时响应新增的检测结果、自动配置、主机信息和 `executionMode` 均为可选字段，旧响应仍可解析。

## 探测规则

`resolveExecutable` 只检查文件系统，不启动子进程或联网。POSIX 按 `PATH` 搜索可执行普通文件，Windows 按大小写不敏感、后覆写优先的 `PATH` 键与 `PATHEXT` 搜索普通文件；`PATH` 切分过滤空段，避免空 `PATH` 或尾部路径分隔符回落搜索 `cwd`。Windows 下无扩展名命令仅按 `PATHEXT` 匹配，避免在 `%APPDATA%\npm` 等目录误命中无扩展名 POSIX shim；含点号命令在直接路径未命中时再尝试 `PATHEXT`。`detectAcpPresets` 逐个处理预设，先解析原生 ACP，再尝试已配置的 CLI 回退；合法的原生 ACP 环境变量覆写在 `unavailable` 时保留覆写的 `command`/`args`，非法环境覆写记录到该预设的 `reason` 并回退到默认目标定义，不会中断其他预设探测。首选策略始终优先原生 ACP，然后才选择 CLI 回退。

## Windows 批处理启动边界

Windows `.exe` 和 `.com` 目标仍由进程组助手直接启动，不经过 `cmd.exe`。`.cmd` 与 `.bat` 目标经 `ComSpec /d /s /c` 封装，并通过 `windowsVerbatimArguments: true` 与按需加引号的 `argv0` 交给 `windows-job.exe`（无需改动 `Job.cs` 或重编译 `windows-job.exe`），避免 libuv 将批处理命令行的引号二次转义为 `\"`。批处理路径和静态参数对空白、`(`、`)`、`,`、`;`、`=` 与空字符串参数加双引号保护，严格拒绝 NUL、CR、LF、`& | < > ^ % ! "`（fail-closed）；缺失可执行文件统一抛出包含 `ENOENT` 前缀的错误。命令封装与校验由 `resolveWindowsCommand` / `buildWindowsJobLaunch` 纯函数提供，Linux 单测可显式使用 `platform: 'win32'` 覆盖路径规则与最终编码命令行。

## CLI 回退接口

`CliFallbackSessionDriver` 实现 `MainAgentSessionDriver` 的 `start`、`createSession`、`prompt` 和 `close`。它复用 `PtyFallbackDriver`，启动前合并 `preset.env` 与实例 `env` 解析可执行文件，prompt 文本只经 stdin 传递，stdout 按文本块发出 `agent_message_chunk`。非零退出、启动失败、超时和取消会以命令及截断 stderr 摘要报错。`close()` 缓存 `closing` Promise 以保证并发与重复调用幂等等待子进程退出，且仅吞掉由 `close()` 自身触发的关闭取消错误，其他异常照常向上抛出。

## 验收命令

```sh
pnpm --filter @hitch/shared typecheck
pnpm --filter @hitch/shared test
pnpm --filter @hitch/core-drivers typecheck
pnpm --filter @hitch/core-drivers test
```

Windows 实机还需复核 `.cmd` / `.bat` 启动和进程树清理。两包当前没有 `lint` 脚本。
