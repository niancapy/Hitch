# LESSONS.md

> 同一坑踩第 2 次记入本文件（保持 ≤20 条）；不同日期累计 `Seen 3×` 或 P0 事故，晋升进 `docs/architecture/invariants.md` 或固化为 lint/单测后移除；疑似过期标 `stale`。

## 模板
### <一句话规则>
- **证据**：<commit/PR + 根因>
- **做法**：<可执行规避或验证方式>
- **计数**：Seen 1× (YYYY-MM-DD) | 状态：active

---

## 活跃条目

### 按工具实际解析的路径授权

- **证据**：`adfddd7`、`89c6657`。目录链接和 Pi 解码的 `file://` URL 都可能让看似位于工作树内的路径指向树外。
- **做法**：自动放行前排除 URL 和展开前缀，再核对真实路径。用 `guard_blocks_url_and_expanded_reads_and_reviews_writes` 同时验证只读拒绝与写入转审。
- **计数**：Seen 1× (2026-12-23) | 状态：active

### 在 Rust 收发边界验证 TS 契约

- **证据**：`2668f75`、`c09b2d7`。生成类型可通过编译，但 64 位数字可能超出 JS 精度，响应也可能同时携带结果和错误。
- **做法**：新增数字字段复用 `safe_int`，响应保持互斥联合。运行 `cargo test -p hitchd-protocol`，同时覆盖安全整数上下界、双向越界和两种非法响应组合。
- **计数**：Seen 1× (2026-12-23) | 状态：active

### 对已有配置做原子替换，落盘成功后发布版本

- **证据**：`0a83943` 的 `conflict_replacement_and_failed_persist_preserve_consistency` 和 `competing_patches_publish_one_revision`。只测试首次创建会漏掉覆盖失败和并发旧版本写入。
- **做法**：在写锁内校验版本，同目录临时文件 `sync_all` 后用 `persist` 替换，再更新注册表。Windows 复测连续覆盖、失败后读回和同版本竞争。
- **计数**：Seen 1× (2026-12-23) | 状态：active

### 分开等待 Pi 命令响应与轮次结束

- **证据**：`0be3778` 的 `live_commands_match_responses_and_do_not_steal_turn_events` 覆盖结束事件先到和重试。M1 的 `pi_factory_controls_and_cancellation_during_approval` 复现审批阻塞时取消超时。
- **做法**：按 ID 匹配命令，保留最后一次 `agent_end`。按 `disposition` 区分直接处理和等待 `agent_settled` 的轮次。取消时先关闭审批入口并解除待决审批，再等待 `abort` 回复，覆盖取消期间迟到的请求。
- **计数**：Seen 1× (2026-12-23) | 状态：active

### 按审批 ID 保留选择和驳回草稿

- **证据**：`a5f16c1`、`82c7674`。队列刷新覆盖选择，跨屏宽重新挂载丢失草稿。
- **做法**：仅补齐新审批的初值，按请求 ID 在布局外保存选择和草稿，覆盖队列刷新和跨断点切换。
- **计数**：Seen 2× (2026-12-19, 2026-12-21) | 状态：active

### Linux 产物读取复用已核验的描述符

- **证据**：`77209b5`、`cdee443`。路径校验和读取之间可发生目录或链接替换。
- **做法**：相对已打开目录读写产物，打开后核对文件身份并复用同一描述符，回归测试覆盖目录替换。
- **计数**：Seen 2× (2026-12-02, 2026-12-04) | 状态：active
