# 9.6 多机运行时、工作树回收与 hc

Worker 注册和心跳上报平台、可用预设、hc 可用性及负载，不转发预设参数或环境变量。`GET /api/nodes` 保留旧 `status`，增加 `availability` 和 `workload`。定向队列为离线节点额外保留一个心跳超时窗口，之后允许 `fallback_any` 降级，否则报错。已认领任务仍使用原租约策略，不重复执行。

Daemon 启动和每小时检查 `.runtime/worktrees`，仅卸载 Git 登记且分支匹配的干净终态工作树，保留分支并写入 `worktree_gc_cleaned`。`HITCH_WORKTREE_RETENTION_HOURS` 默认 72，失败任务保留三倍，0 禁用。跳过未知任务、锁定目录、有改动或忽略文件的目录，不强制删除。

可选 `hc` 从 PATH 或 `HITCH_HERDR_COMMAND` 解析；Windows 还需 `HITCH_ENABLE_WINDOWS_HERDR=1`。在 `vault/acps.yaml` 为预设配置交互式 `fallback.command` 和 `fallback.args`。`POST /api/main-agent/sessions` 携带 `{"cliPreset":"local","herdr":true}` 显式选用持久终端，禁止从 HTTP 传命令。运行或等待接管时，详情返回 `attachCommand`。退出 attach 不会关闭会话。

适配器使用 `run --name NAME --cwd DIR --bg -- COMMAND ...`、`send NAME -- TEXT`、`status NAME`（四态纯文本）、`read NAME`（屏幕快照）和 `kill NAME`。取消非 ACP 终端、释放空闲资源和关闭 Daemon 时会销毁对应终端。未启用时不影响现有 ACP/Pi 驱动。
