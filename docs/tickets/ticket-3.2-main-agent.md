本切片实现 Layer 2 的个人主 Agent，契约见 ARCHITECTURE.md 第 1 至 4 节。

### 执行契约

1. 创建会话时校验 main 角色与 pi 驱动，编译脱敏配置，保存编译哈希，并将默认 profile.md 或指定记忆文件注入系统提示词。
2. L1 记忆位于 vault/memory。Linux 下通过目录描述符绑定文件操作。整篇替换与追加共用父目录写锁，完整写入同目录临时文件后以 rename 发布，返回本次写入的 UTF-8 字节数。
3. 列举按路径排序，prefix 匹配路径开头。搜索按行统计不重复匹配词数，分数相同时按路径与行号返回。
4. Pi 按顺序执行工具。各动作先经 evaluatePermission，需审批时只有明确批准才执行。主 Agent 通过注入的接口派发 Playbook、处理审批，直接查询黑板任务和产物。配置黑板时记录提问与回复。
5. Layer 3 负责装配 dispatcher、approvalController 和 toolApprovalHandler。

### 验收

离线 Pi 模型驱动写记忆、派发、最终回复。临时 SQLite 验证审计和审批，临时记忆目录验证路径边界、符号链接和检索结果。统一运行 pnpm verify && pnpm build。
