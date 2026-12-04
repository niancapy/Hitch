# Ticket 7.1 默认 Playbook

| Playbook | 初始阶段与审批 | 实现与评审 |
| --- | --- | --- |
| `feature-delivery` | `coder` 在 `plan` 阶段提交方案。`approve_plan` 等待人工决定，批准进入 `implement`，驳回即 `cancelled`。 | `coder` 实现后由编排器运行工作树的 `pnpm verify`，通过后交给 `reviewer`。 |
| `quick-review` | 从 `implement` 开始，省略方案审批。 | 使用相同的实现、验证与评审流程。 |

评审员将结论写入 `review_report`。`ready_for_next` 完成任务，`blocked` 将可由编码方修复的问题退回 `implement`，`needs_human_input` 将任务置为 `blocked`。反复退回受编排器默认的 20 次阶段转换上限约束。

## 离线验收

- 编排器测试读取仓库 `vault`，逐一校验两个文件的 ID、阶段图和 specialist 角色引用。
- Daemon 测试复制原始 Vault，在系统临时目录启动 Git、SQLite、黑板 MCP 和 HTTP 服务。Mock ACP 经本机黑板提交产物和阶段信号，工作树的 `verify` 实际检查夹具实现文件的语法。
- 通过 `/api/vault/check` 后，从 HTTP 创建任务。测试检查方案产物和待审批状态，提交批准或驳回决定，并从任务详情、阶段转换事件与 `test_log` 核对执行结果。正向功能交付包含一次退回和两次实现验证；驳回直接取消；轻量评审完成且审批请求数为零。

冒烟边界为本机编排协议、工作树验证和审批状态流转。真实模型的方案质量、评审判断及外部 CLI 可用性需在实际部署环境验证。

实测 `npm_config_offline=true pnpm verify` 退出码为 `0`，Daemon 的三条默认 Playbook HTTP 冒烟用例全部通过。
