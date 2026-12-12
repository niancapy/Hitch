# 9.5 会话网关和工作台

`GET /api/main-agent/runtime` 返回角色与本机预设。用 `POST /api/main-agent/sessions` 选择 `roleId`、`cliPreset` 或 Pi、绝对目录 `cwd` 和标题。只接受注册的预设，不接受远程命令行。旧 `/api/main-agent/prompt` 复用默认会话。

会话详情含消息、队列和可选模型/模式。`prompt` 以 `queue` 跟进或 `steer` 纠偏；`queue` 撤回指定 `promptId`，`cancel` 可带 `clearQueue`。`read` 同步已读，`config` 切换空闲会话配置，`promote` 生成任务。`@角色 目标` 只有显式 `dispatch: true` 或升格时才派单。PATCH 可重命名/归档，DELETE 关闭并删除。

Web 通过 `/api/events/stream?live=true` 订阅增量，在连接和重连时刷新持久化数据。Needs You 优先展示待审批会话；其他页面通过 Quick-Chat 直接处理。TUI 支持 `/sessions`、`/new --role coder --preset codex`、`/use ID`、`/steer 文本`、`/promote [playbook]` 和 Esc 停止。`hitch doctor` 与 `hitch agent` 列出 Daemon 发现的预设。
