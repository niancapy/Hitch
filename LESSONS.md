# LESSONS.md

> 同一坑踩第 2 次记入本文件（保持 ≤20 条）；不同日期累计 `Seen 3×` 或 P0 事故，晋升为架构不变量或固化为 lint/单测后移除；疑似过期标 `stale`。

## 模板
### <一句话规则>
- **证据**：<commit/PR + 根因>
- **做法**：<可执行规避或验证方式>
- **计数**：Seen 1× (YYYY-MM-DD) | 状态：active

---

## 活跃条目

### 在 Windows 上直接检查 Playbook 目录和文件是否为符号链接
- **证据**：`8a5c6be`、`915186e`。扩展路径前缀和父目录解析会让同一位置出现不同路径字符串，逐级拼接比较会误拒合法条目。
- **做法**：用 `lstatSync` 检查条目类型，打开后用 `fstatSync` 核对 `dev` 和 `ino`。运行 `pnpm --filter @hitch/core-orchestrator test test/playbook.test.ts`。
- **计数**：Seen 2× (2026-12-21, 2026-12-21) | 状态：active

### 在 Worker 取消测试中分别等待任务中止和子进程退出
- **证据**：`44e9f3c`、`204cd90`。Git 操作取消或任务上报 `aborted` 后，系统可能仍在回收子进程，立即检查 PID 会偶发失败。
- **做法**：用有超时的 `vi.waitFor` 等待 `process.kill(pid, 0)` 报 `ESRCH`，单独断言任务状态。运行 `pnpm --filter @hitch/node-worker test test/worker.integration.test.ts`。
- **计数**：Seen 2× (2026-12-21, 2026-12-21) | 状态：active

### 按审批 ID 保留用户选择和驳回草稿
- **证据**：`a5f16c1`、`82c7674`。队列初始化时的默认选择会覆盖用户刚点选的审批，跨屏宽断点重新挂载表单又会丢失草稿。
- **做法**：用函数式更新只补空选择，让同一审批的表单状态跨布局保留。运行 `pnpm --filter @hitch/web test test/views.test.tsx test/settings.test.tsx`。
- **计数**：Seen 2× (2026-12-19, 2026-12-21) | 状态：active

### 在 Linux 上让产物写入和静态文件读取使用已核验的文件描述符
- **证据**：`77209b5`、`cdee443`。路径校验与实际读写之间，目录或链接可能被替换，导致访问的对象与校验的对象不同。
- **做法**：相对已打开的目录写入镜像，静态文件打开后核验其归属并从同一句柄读取。运行 `pnpm --filter @hitch/core-blackboard --filter @hitch/daemon test`。
- **计数**：Seen 2× (2026-12-02, 2026-12-04) | 状态：active
