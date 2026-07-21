CREATE TABLE mcp_activity (
  id TEXT PRIMARY KEY,
  tool_name TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('success', 'error')),
  duration_ms INTEGER NOT NULL CHECK (duration_ms >= 0),
  service_token_id TEXT,
  service_token_name TEXT,
  client_name TEXT,
  client_version TEXT,
  agent_name TEXT,
  source_run_id TEXT,
  finding_id TEXT,
  repro_run_id TEXT,
  discovery_session_id TEXT,
  script_sha256 TEXT,
  validation_errors TEXT NOT NULL DEFAULT '[]',
  validation_warnings TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL
);

CREATE INDEX mcp_activity_created_at_idx ON mcp_activity(created_at);
CREATE INDEX mcp_activity_finding_id_idx ON mcp_activity(finding_id);
CREATE INDEX mcp_activity_script_sha256_idx ON mcp_activity(script_sha256);
