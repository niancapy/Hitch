-- ============================================================================
-- `hitchd` (v2.0) SQLite WAL 数据库 Schema
-- 涵盖：无中心 HLC OpLog、SSH 远程主机管理、跨机工程与看板门禁、Turn 快照、产物与每日账单硬顶
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. 无中心网格控制面同步日志 (Mesh HLC OpLog & Peer Trust Table)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS mesh_oplog (
    op_id            TEXT PRIMARY KEY,                 -- UUIDv7
    hlc_physical_ms  INTEGER NOT NULL,
    hlc_logical      INTEGER NOT NULL,
    actor_node_id    TEXT NOT NULL,
    entity_kind      TEXT NOT NULL,                    -- 'project' | 'mount' | 'issue' | 'comment' | 'bot' | 'takeover' | 'profile'
    entity_id        TEXT NOT NULL,
    op_action        TEXT NOT NULL,                    -- 'upsert' | 'delete'
    payload_json     TEXT NOT NULL,
    created_at_ms    INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_oplog_hlc
    ON mesh_oplog (hlc_physical_ms ASC, hlc_logical ASC, actor_node_id ASC);

CREATE TABLE IF NOT EXISTS mesh_peers (
    peer_node_id     TEXT PRIMARY KEY,
    alias            TEXT NOT NULL,
    peer_source      TEXT NOT NULL,                    -- 'access_link' | 'ssh_bootstrap'
    public_key_hex   TEXT NOT NULL,
    endpoints_json   TEXT NOT NULL,                    -- Tailscale/LAN ws:// 地址或关联的 ssh_target_id
    last_physical_ms INTEGER NOT NULL DEFAULT 0,
    last_logical     INTEGER NOT NULL DEFAULT 0,
    reconnect_launch INTEGER NOT NULL DEFAULT 1,
    updated_at_ms    INTEGER NOT NULL
);

-- ----------------------------------------------------------------------------
-- 2. SSH 远程主机表与 `~/.ssh/config` 忽略记忆表 (Settings -> Remote Hosts)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ssh_host_targets (
    target_id            TEXT PRIMARY KEY,
    label                TEXT NOT NULL,
    source_kind          TEXT NOT NULL,                -- 'ssh_config' | 'manual'
    ssh_config_alias     TEXT,
    hostname             TEXT NOT NULL,
    port                 INTEGER NOT NULL DEFAULT 22,
    username             TEXT NOT NULL,
    identity_file        TEXT,
    proxy_jump           TEXT,
    use_multiplexing     INTEGER NOT NULL DEFAULT 1,
    reconnect_on_launch  INTEGER NOT NULL DEFAULT 1,
    bound_node_id        TEXT,                         -- 自动部署成功后绑定的远端 hitchd NodeId
    last_bootstrapped_ver TEXT,
    last_connected_ms    INTEGER
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_ssh_canonical_dedup
    ON ssh_host_targets (username, lower(hostname), port, COALESCE(proxy_jump, ''));

CREATE TABLE IF NOT EXISTS dismissed_ssh_aliases (
    ssh_alias        TEXT PRIMARY KEY,                 -- 用户删除后不再被动重复导入，支持一键 Restore
    dismissed_at_ms  INTEGER NOT NULL
);

-- ----------------------------------------------------------------------------
-- 3. 工程、跨机多挂载点、看板卡片（含门禁回执与返工熔断计数）与常驻 Bot
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS projects (
    project_id       TEXT PRIMARY KEY,
    name             TEXT NOT NULL,
    conventions_path TEXT,
    board_cfg_json   TEXT NOT NULL,
    last_hlc_key     TEXT NOT NULL,
    deleted          INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS project_mounts (
    mount_id         TEXT PRIMARY KEY,
    project_id       TEXT NOT NULL REFERENCES projects(project_id),
    node_id          TEXT NOT NULL,
    role             TEXT NOT NULL,                    -- 'primary-dev' | 'windows-debug' | 'readonly-spec'
    local_path       TEXT NOT NULL,
    strategy_kind    TEXT NOT NULL,                    -- 'git_worktree' | 'in_place_exclusive' | 'read_only'
    strategy_json    TEXT NOT NULL,                    -- worktreeInclude / setup_commands / verify_commands
    last_hlc_key     TEXT NOT NULL,
    deleted          INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS board_issues (
    issue_id         TEXT PRIMARY KEY,
    project_id       TEXT NOT NULL REFERENCES projects(project_id),
    parent_issue_id  TEXT,
    title            TEXT NOT NULL,
    description_md   TEXT NOT NULL,
    column_state     TEXT NOT NULL,                    -- 'backlog' | 'todo' | 'in_progress' | 'blocked' | 'in_review' | 'done'
    target_mount_id  TEXT,
    blocked_by_json  TEXT NOT NULL DEFAULT '[]',
    assigned_profile TEXT,
    auto_retry_count INTEGER NOT NULL DEFAULT 0,       -- >= 3 触发内核死循环硬熔断锁定为 blocked
    verify_receipt   TEXT,                             -- Rust 内核独立执行 verify_commands 的结果回执 JSON
    last_hlc_key     TEXT NOT NULL,
    deleted          INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS board_comments (
    comment_id       TEXT PRIMARY KEY,
    issue_id         TEXT NOT NULL REFERENCES board_issues(issue_id),
    author_kind      TEXT NOT NULL,
    author_id        TEXT NOT NULL,
    is_steer         INTEGER NOT NULL DEFAULT 0,
    body_md          TEXT NOT NULL,
    artifacts_json   TEXT NOT NULL DEFAULT '[]',       -- 关联的远端构建截图/产物 ID 列表
    created_at_ms    INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS bots (
    bot_id           TEXT PRIMARY KEY,
    name             TEXT NOT NULL,
    host_node_id     TEXT NOT NULL,
    visible_nodes    TEXT NOT NULL,                    -- 设备可见性白名单 JSON 数组
    default_profile  TEXT NOT NULL,
    soul_sha256      TEXT,
    memory_sha256    TEXT,
    home_thread_id   TEXT,
    last_hlc_key     TEXT NOT NULL,
    deleted          INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS project_takeovers (
    takeover_id      TEXT PRIMARY KEY,
    project_id       TEXT NOT NULL REFERENCES projects(project_id),
    bot_id           TEXT NOT NULL REFERENCES bots(bot_id),
    role             TEXT NOT NULL,
    autonomy_mode    TEXT NOT NULL,
    allowed_profiles TEXT NOT NULL,
    active           INTEGER NOT NULL DEFAULT 1,
    last_hlc_key     TEXT NOT NULL
);

-- ----------------------------------------------------------------------------
-- 4. 本机权威执行流、Shadow Git 快照、跨机产物附件、Fencing 租约锁与每日 API 成本账本
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS threads (
    thread_id        TEXT PRIMARY KEY,
    origin_node_id   TEXT NOT NULL,
    trace_id         TEXT NOT NULL,
    thread_kind      TEXT NOT NULL,                    -- 'direct' | 'bot_home' | 'worker_run'
    project_id       TEXT,
    issue_id         TEXT,
    bot_id           TEXT,
    adapter_slot     TEXT NOT NULL,                    -- 'builtin_pi' | 'system_pi' | 'codex' | 'antigravity' | 'claude' | ...
    ext_session_id   TEXT,
    workspace_path   TEXT,
    last_seq         INTEGER NOT NULL DEFAULT 0,
    status           TEXT NOT NULL,
    created_at_ms    INTEGER NOT NULL,
    updated_at_ms    INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS thread_events (
    thread_id        TEXT NOT NULL REFERENCES threads(thread_id) ON DELETE CASCADE,
    seq              INTEGER NOT NULL,
    turn_id          TEXT NOT NULL,
    item_id          TEXT,
    event_kind       TEXT NOT NULL,
    payload_json     TEXT NOT NULL,                    -- 经 SecretRedactor 脱敏后的事件负载
    created_at_ms    INTEGER NOT NULL,
    PRIMARY KEY (thread_id, seq)
);

CREATE TABLE IF NOT EXISTS turn_checkpoints (
    thread_id        TEXT NOT NULL REFERENCES threads(thread_id) ON DELETE CASCADE,
    turn_id          TEXT NOT NULL,
    seq_before_turn  INTEGER NOT NULL,
    git_tree_oid     TEXT NOT NULL,                    -- `git write-tree` 生成的零拷贝快照 OID
    created_at_ms    INTEGER NOT NULL,
    PRIMARY KEY (thread_id, turn_id)
);

CREATE TABLE IF NOT EXISTS run_artifacts (
    artifact_id      TEXT PRIMARY KEY,
    issue_id         TEXT,
    thread_id        TEXT,
    origin_node_id   TEXT NOT NULL,
    file_name        TEXT NOT NULL,
    mime_type        TEXT NOT NULL,
    byte_size        INTEGER NOT NULL,
    sha256_hex       TEXT NOT NULL,
    local_cache_path TEXT NOT NULL,
    created_at_ms    INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS mount_exclusive_leases (
    mount_id         TEXT PRIMARY KEY,
    holder_run_id    TEXT NOT NULL,
    holder_node_id   TEXT NOT NULL,
    lease_epoch      INTEGER NOT NULL,                 -- 单调递增 Fencing Token
    expires_at_ms    INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS daily_api_cost_ledger (
    utc_date         TEXT NOT NULL,                    -- 'YYYY-MM-DD'
    adapter_slot     TEXT NOT NULL,                    -- 'builtin_pi' | 'system_pi'
    provider_name    TEXT NOT NULL,
    input_tokens     INTEGER NOT NULL DEFAULT 0,
    output_tokens    INTEGER NOT NULL DEFAULT 0,
    est_cost_usd     REAL NOT NULL DEFAULT 0.0,
    PRIMARY KEY (utc_date, adapter_slot, provider_name)
);
