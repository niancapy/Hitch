# M2 网关、工作区与客户端

## 本机网关

- [hitchd-bin](../../../crates/hitchd-bin/src/gateway/mod.rs) 用 Axum 提供 `/health` 和 `/ws`。浏览器升级连接时校验同源。单条 JSON-RPC 2.0 WebSocket 连接内有两条有界发送队列，控制响应和心跳优先，大响应与线程事件走批量队列。
- [线程订阅](../../../crates/hitchd-bin/src/gateway/socket.rs) 先注册广播接收器，再从 SQLite 查询 `seq > after_seq`。首批随 RPC 返回，余量与实时事件经 `event.thread_event` 推送。重叠部分按游标去重，广播落后时从已发送的游标重新查库。
- [构建脚本](../../../crates/hitchd-bin/build.rs) 以 `packages/web/dist/index.html` 为入口，存在时用 `rust-embed` 嵌入 Web 构建产物，缺失时嵌入占位页。静态路由拒绝路径穿越，前端路由回退到首页。

## Git 工作区

- [Worktree 制备](../../../crates/hitchd-workspace/src/worktree.rs) 仅复制匹配 `.worktreeinclude` 或自定义模式的已忽略文件。先校验源和目标路径，在公共 Git 目录的 `info/exclude` 加锁追加字面路径，确认目标仍被忽略后再复制。
- [LeaseStore](../../../crates/hitchd-workspace/src/lease.rs) 为每个挂载在 SQLite 事务内授予独占租约。释放保留纪元，接管递增 `lease_epoch`。目标端凭挂载、持有者、纪元和有效期校验 Fencing Token，拒绝旧持有者。
- [Shadow Git](../../../crates/hitchd-workspace/src/checkpoint.rs) 在 Git 工作区每轮执行前用内存索引生成树，以 `refs/hitch/checkpoints/` 固定快照。未变且长度一致的 blob 零拷贝复用，变更文件按工作区字节入库。回滚与执行共用会话锁，只恢复工作区，保留 HEAD 和用户索引。
- [git2 Diff](../../../crates/hitchd-workspace/src/diff.rs) 输出文件、Hunk、行类型及两侧行号，保留重命名和二进制标记。当前网关以 HEAD 对比工作区，审阅提交中的 `HEAD` 是符号引用，提交时在锁内重新读取差异。

## Web 与共享 UI

- [@hitch/protocol](../../../packages/protocol/src/client.ts) 断线时拒绝在途请求，按线程最后已应用的序号续订。回放期间缓存推送，合并排序去重后才交给 UI。
- [@hitch/ui-core](../../../packages/ui-core/src/index.ts) 提供工作台、Inbox 与 Annotate AI Diff。[双主题 Web PWA](../../../packages/web/src/App.tsx) 按线程保存批注和总评，切换检查器、移动面板或提交失败时保稿。`workspace.submit_review_batch` 将多文件批注送回原线程开启新一轮，成功后清空该线程草稿。
- [Inbox 接线](../../../packages/web/src/useGateway.ts) 按 `request_id` 合并两路推送。页面隐藏或失焦时，默认处理器检测 Tauri 全局桥，通过 `notifyInbox` 调用 `notify_inbox`，系统通知只展示工具名和审批提示。浏览器和 PWA 继续使用页面内 Inbox。

## 桌面宿主

[Tauri v2 宿主](../../../packages/desktop/src-tauri/src/lib.rs) 使用独立 Cargo workspace 和锁文件。M2 的 `main.rs`、`lib.rs`、`daemon.rs` 合计 292 行。Windows 在用户交互会话内复用健康的回环服务，或用共享的 `ManagedChild` 隐藏启动并等待 `/health` 就绪。关闭窗口隐藏到托盘，托盘或 `CmdOrCtrl+Shift+H` 唤醒，退出仅回收自行启动的进程树。本机主窗口仅获守护状态和原生通知两项 IPC 权限。

## 验证入口

先执行 `pnpm --filter @hitch/web build`，再执行 `pnpm verify`，使网关测试核对实际嵌入的 HTML 和脚本。另跑 `pnpm test` 和 `cargo test --manifest-path packages/desktop/src-tauri/Cargo.toml` 覆盖前端交互与独立桌面宿主。
