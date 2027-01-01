-- description and the group tombstone already exist in v11.
ALTER TABLE bot_groups ADD COLUMN reply_mode TEXT NOT NULL DEFAULT 'all'
    CHECK (reply_mode IN ('mentions','all','default_bot'));
ALTER TABLE bot_groups ADD COLUMN default_bot_id TEXT;
ALTER TABLE bot_groups ADD COLUMN max_root_turns INTEGER NOT NULL DEFAULT 12 CHECK (max_root_turns BETWEEN 1 AND 4294967295);
ALTER TABLE bot_groups ADD COLUMN paused INTEGER NOT NULL DEFAULT 0 CHECK (paused IN (0,1));
ALTER TABLE bot_groups ADD COLUMN hold_id TEXT NOT NULL DEFAULT '';
ALTER TABLE bot_groups ADD COLUMN confirmed_hold_id TEXT;
ALTER TABLE bot_group_members ADD COLUMN slug TEXT;
ALTER TABLE bot_group_messages ADD COLUMN message_kind TEXT NOT NULL DEFAULT 'message'
    CHECK (message_kind IN ('message','question','handoff','status'));
ALTER TABLE bot_group_messages ADD COLUMN root_id TEXT;
ALTER TABLE bot_group_messages ADD COLUMN root_node_id TEXT;
ALTER TABLE bot_group_messages ADD COLUMN hold_id TEXT NOT NULL DEFAULT '';
ALTER TABLE bot_group_messages ADD COLUMN held INTEGER NOT NULL DEFAULT 0;
ALTER TABLE bot_group_messages ADD COLUMN request_id TEXT;
ALTER TABLE bot_group_messages ADD COLUMN request_digest BLOB;
CREATE UNIQUE INDEX idx_room_post_request ON bot_group_messages(origin_node_id, request_id) WHERE request_id IS NOT NULL;

CREATE TABLE bot_group_sync_cursors (
    peer_node_id TEXT NOT NULL,
    group_id TEXT NOT NULL REFERENCES bot_groups(group_id),
    created_at_ms INTEGER NOT NULL,
    message_id TEXT NOT NULL,
    PRIMARY KEY(peer_node_id, group_id)
);

CREATE TABLE bot_group_root_turns (
    group_id TEXT NOT NULL REFERENCES bot_groups(group_id),
    root_id TEXT NOT NULL,
    turns INTEGER NOT NULL DEFAULT 0,
    exhausted INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(group_id, root_id)
);
CREATE TABLE bot_group_reservations (
    group_id TEXT NOT NULL,
    root_id TEXT NOT NULL,
    trigger_id TEXT NOT NULL,
    bot_id TEXT NOT NULL,
    host_node_id TEXT NOT NULL,
    via TEXT NOT NULL,
    active INTEGER NOT NULL DEFAULT 1,
    PRIMARY KEY(group_id, root_id, trigger_id, bot_id, host_node_id),
    FOREIGN KEY(group_id, root_id) REFERENCES bot_group_root_turns(group_id, root_id)
);

CREATE INDEX idx_room_active_reservations ON bot_group_reservations(group_id) WHERE active=1;
CREATE INDEX idx_room_mutes ON mesh_oplog(entity_id) WHERE entity_kind='bot_group_mute';

-- A confirmed stop or replicated resume retires lost release acknowledgements, never the count.
CREATE TRIGGER bot_group_retire_reservations AFTER UPDATE OF hold_id, confirmed_hold_id ON bot_groups
WHEN OLD.hold_id <> NEW.hold_id OR NEW.confirmed_hold_id = NEW.hold_id BEGIN
    UPDATE bot_group_reservations SET active=0
    WHERE active=1 AND (
        group_id=NEW.group_id OR EXISTS (
            SELECT 1 FROM json_each(via) WHERE value->>0=NEW.group_id AND value->>1=OLD.hold_id
        )
    );
END;

-- Local ingestion order also includes delayed deliveries with older source timestamps.
ALTER TABLE bot_group_messages ADD COLUMN seq INTEGER;
UPDATE bot_group_messages SET seq=rowid;
CREATE UNIQUE INDEX idx_room_seq ON bot_group_messages(group_id,seq);
CREATE TRIGGER bot_group_assign_seq AFTER INSERT ON bot_group_messages WHEN NEW.seq IS NULL BEGIN
    UPDATE bot_group_messages SET seq=(
        SELECT coalesce(max(seq),0)+1 FROM bot_group_messages WHERE group_id=NEW.group_id
    ) WHERE message_id=NEW.message_id;
END;
