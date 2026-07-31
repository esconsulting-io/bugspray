CREATE TABLE discovery_container_events (
  id TEXT PRIMARY KEY,
  discovery_session_id TEXT NOT NULL,
  event TEXT NOT NULL CHECK (event IN (
    'started',
    'stopped',
    'error',
    'transport_error',
    'recovery_started',
    'recovery_succeeded',
    'recovery_failed'
  )),
  detail TEXT,
  exit_code INTEGER,
  stop_reason TEXT CHECK (stop_reason IS NULL OR stop_reason IN ('exit', 'runtime_signal')),
  created_at TEXT NOT NULL,
  FOREIGN KEY (discovery_session_id) REFERENCES discovery_sessions(id) ON DELETE CASCADE
);

CREATE INDEX discovery_container_events_session_created_idx
  ON discovery_container_events(discovery_session_id, created_at);
