ALTER TABLE threads ADD COLUMN permission_mode TEXT NOT NULL DEFAULT 'read_only'
    CHECK (permission_mode IN ('read_only', 'ask', 'auto'));

-- Git trees omit empty directories. NULL denotes a legacy repository-root checkpoint.
ALTER TABLE turn_checkpoints ADD COLUMN workspace_dirs_json TEXT;
