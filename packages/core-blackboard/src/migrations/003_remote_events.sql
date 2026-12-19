CREATE INDEX idx_events_remote_seq ON events(seq)
  WHERE event_type IN ('remote_queued', 'remote_claimed', 'remote_completed');
CREATE INDEX idx_events_remote_job ON events(json_extract(payload_json, '$.jobId'))
  WHERE event_type = 'remote_queued' AND json_valid(payload_json);
