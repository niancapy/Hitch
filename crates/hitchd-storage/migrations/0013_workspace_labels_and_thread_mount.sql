ALTER TABLE project_mounts ADD COLUMN label TEXT;
ALTER TABLE threads ADD COLUMN mount_id TEXT;
CREATE INDEX IF NOT EXISTS idx_threads_mount_id ON threads (mount_id, updated_at_ms DESC);
