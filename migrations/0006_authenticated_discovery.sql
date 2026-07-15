CREATE TABLE discovery_sessions (
  id TEXT PRIMARY KEY,
  auth_profile_id TEXT NOT NULL,
  source_run_id TEXT,
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'starting', 'running', 'finished')),
  token_hash TEXT NOT NULL,
  token_expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  started_at TEXT,
  last_active_at TEXT NOT NULL,
  idle_expires_at TEXT NOT NULL,
  hard_expires_at TEXT NOT NULL,
  finished_at TEXT,
  error TEXT,
  FOREIGN KEY (auth_profile_id) REFERENCES auth_profiles(id) ON DELETE CASCADE
);

CREATE INDEX discovery_sessions_status_expiry_idx
  ON discovery_sessions(status, idle_expires_at, hard_expires_at);
