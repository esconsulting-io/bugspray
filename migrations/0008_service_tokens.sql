CREATE TABLE service_tokens (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL COLLATE NOCASE UNIQUE,
  token_hash TEXT NOT NULL UNIQUE,
  scopes TEXT NOT NULL,
  expires_at TEXT,
  revoked_at TEXT,
  last_used_at TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  CHECK (length(name) BETWEEN 1 AND 100),
  CHECK (expires_at IS NULL OR expires_at > created_at)
);

CREATE INDEX service_tokens_active_idx ON service_tokens(revoked_at, expires_at);
