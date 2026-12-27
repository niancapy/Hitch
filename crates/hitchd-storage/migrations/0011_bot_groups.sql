CREATE TABLE IF NOT EXISTS bot_groups (
    group_id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    created_at_ms INTEGER NOT NULL,
    last_hlc_key TEXT NOT NULL DEFAULT '',
    deleted INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS bot_group_members (
    group_id TEXT NOT NULL REFERENCES bot_groups(group_id),
    member_kind TEXT NOT NULL,
    member_id TEXT NOT NULL,
    bot_host_node_id TEXT,
    muted INTEGER NOT NULL DEFAULT 0,
    joined_at_ms INTEGER NOT NULL,
    last_hlc_key TEXT NOT NULL DEFAULT '',
    deleted INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (group_id, member_kind, member_id)
);

CREATE TABLE IF NOT EXISTS bot_group_messages (
    message_id TEXT PRIMARY KEY,
    group_id TEXT NOT NULL REFERENCES bot_groups(group_id),
    sender_kind TEXT NOT NULL,
    sender_id TEXT NOT NULL,
    sender_name TEXT NOT NULL,
    body_md TEXT NOT NULL,
    mentions_json TEXT NOT NULL DEFAULT '[]',
    reply_to_id TEXT,
    chain_depth INTEGER NOT NULL DEFAULT 0,
    origin_node_id TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_group_messages_group_time
    ON bot_group_messages (group_id, created_at_ms ASC, message_id ASC);
