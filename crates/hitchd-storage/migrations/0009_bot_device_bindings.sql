ALTER TABLE bots ADD COLUMN primary_project_id TEXT;
ALTER TABLE bots ADD COLUMN bot_kind TEXT NOT NULL DEFAULT 'project_owner';

CREATE TABLE IF NOT EXISTS bot_device_bindings (
    binding_id         TEXT PRIMARY KEY,
    bot_id             TEXT NOT NULL REFERENCES bots(bot_id),
    project_id         TEXT REFERENCES projects(project_id),
    mount_id           TEXT NOT NULL REFERENCES project_mounts(mount_id),
    node_id            TEXT NOT NULL,
    local_path         TEXT NOT NULL,
    platform_tag       TEXT NOT NULL DEFAULT '',
    role_label         TEXT NOT NULL DEFAULT 'dev',
    preferred_adapter  TEXT,
    workspace_strategy TEXT NOT NULL DEFAULT 'git_worktree',
    is_primary         INTEGER NOT NULL DEFAULT 0,
    last_hlc_key       TEXT NOT NULL DEFAULT '',
    deleted            INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_bot_bindings_bot
    ON bot_device_bindings (bot_id, deleted);
CREATE UNIQUE INDEX IF NOT EXISTS idx_bot_bindings_bot_mount
    ON bot_device_bindings (bot_id, mount_id) WHERE deleted = 0;
