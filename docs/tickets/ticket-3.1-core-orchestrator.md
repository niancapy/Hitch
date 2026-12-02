本切片实现 Layer 2 核心包 `@hitch/core-orchestrator`，契约见 `ARCHITECTURE.md` 第 3 至 5 节。

### 改动范围

编排包依赖 shared、core-assets、core-blackboard、core-drivers，复用 yaml 与 zod。Blackboard 仅补充任务与活跃 Run 的字段更新接口。

### 执行契约

1. 校验 Playbook 的初始阶段、跳转目标、角色与流转上限。人工驳回携带 decision_note 返回前置阶段。
2. 按任务复用工作树。先持久化脱敏快照，再创建 Run、签发限于本 Run 的 Blackboard Token、编译运行时配置并启动 Driver。
3. ACP 仅接收可透传且无需额外过滤的 MCP。必需服务无法透传时终止，可选服务记录告警。无法识别的权限动作取消，人工决定写入审计事件。
4. readonly 阶段跳过工作区文件物化，Blackboard 服务继续双写报告。阶段信号和可选的工作树验证决定是否放行。
5. 超时、工具调用轮次和费用预算触发中止。收尾时吊销 Token、关闭驱动并写入 Run 终态。

### 验收

临时 Git 工作树、SQLite、HTTP Blackboard MCP 和本地 ACP 子进程串起 Plan → Gate → Code → Review。对比 Review 前后的整棵树，只允许 Blackboard 写入两个报告镜像。源码与离线用例写齐后统一运行 `pnpm verify && pnpm build`。
