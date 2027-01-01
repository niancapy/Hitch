-- Legacy records and remote projections remain addressable by ID.
ALTER TABLE bots ADD COLUMN slug TEXT CHECK (
    length(slug) BETWEEN 1 AND 64 AND slug NOT GLOB '*[^a-z0-9_-]*'
    AND slug GLOB '[a-z0-9]*'
);
ALTER TABLE bots ADD COLUMN description TEXT NOT NULL DEFAULT '';
ALTER TABLE bots ADD COLUMN default_adapter TEXT;
ALTER TABLE bots ADD COLUMN default_model TEXT;
ALTER TABLE bots ADD COLUMN default_effort TEXT;
CREATE UNIQUE INDEX idx_active_bot_slug ON bots(host_node_id, slug) WHERE deleted = 0;

CREATE TABLE bot_send_requests (
    origin_node_id TEXT NOT NULL,
    request_id TEXT NOT NULL,
    digest BLOB NOT NULL,
    receipt TEXT,
    PRIMARY KEY (origin_node_id, request_id)
);
