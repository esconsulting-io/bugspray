CREATE TABLE auth_profiles (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL COLLATE NOCASE UNIQUE,
  login_url TEXT NOT NULL,
  verify_url TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'not_authenticated',
  last_validated_at TEXT,
  error TEXT,
  storage_state_object_key TEXT UNIQUE,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE findings (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  url TEXT,
  severity REAL NOT NULL CHECK (severity >= 1.0 AND severity <= 10.0),
  status TEXT NOT NULL,
  false_positive_feedback TEXT,
  repro_steps TEXT NOT NULL,
  tags TEXT NOT NULL DEFAULT '[]',
  agent_name TEXT,
  source_run_id TEXT,
  app_base_url TEXT,
  requires_auth INTEGER NOT NULL DEFAULT 0,
  auth_profile_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_repro_run_id TEXT,
  archived_at TEXT,
  linear_issue_id TEXT,
  linear_issue_identifier TEXT,
  linear_issue_url TEXT,
  github_issue_number INTEGER,
  github_issue_url TEXT,
  FOREIGN KEY (auth_profile_id) REFERENCES auth_profiles(id)
);

CREATE TABLE repro_runs (
  id TEXT PRIMARY KEY,
  finding_id TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  outcome TEXT,
  summary TEXT,
  exit_code INTEGER,
  error TEXT,
  created_artifacts TEXT NOT NULL DEFAULT '[]',
  runner_status TEXT NOT NULL DEFAULT 'queued'
    CHECK (runner_status IN ('queued', 'starting', 'running', 'finished')),
  FOREIGN KEY (finding_id) REFERENCES findings(id) ON DELETE CASCADE
);

CREATE TABLE artifacts (
  id TEXT PRIMARY KEY,
  finding_id TEXT,
  repro_run_id TEXT,
  kind TEXT NOT NULL,
  filename TEXT NOT NULL,
  mime_type TEXT,
  size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
  storage_path TEXT,
  object_key TEXT UNIQUE,
  created_at TEXT NOT NULL,
  CHECK (storage_path IS NOT NULL OR object_key IS NOT NULL),
  FOREIGN KEY (finding_id) REFERENCES findings(id) ON DELETE CASCADE,
  FOREIGN KEY (repro_run_id) REFERENCES repro_runs(id) ON DELETE CASCADE
);

CREATE TABLE settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  app_base_url TEXT NOT NULL DEFAULT '',
  trusted_repro_execution INTEGER NOT NULL DEFAULT 0,
  repro_timeout_seconds INTEGER NOT NULL DEFAULT 120,
  linear_api_key TEXT,
  linear_team_id TEXT NOT NULL DEFAULT '',
  github_token TEXT,
  github_repository TEXT NOT NULL DEFAULT ''
);

CREATE TABLE ingestion_events (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  outcome TEXT NOT NULL,
  agent_name TEXT,
  source_run_id TEXT,
  finding_id TEXT,
  error TEXT,
  details TEXT NOT NULL DEFAULT '[]',
  metadata_title TEXT,
  metadata_fields TEXT NOT NULL DEFAULT '[]',
  artifact_count INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE login_failures (
  client_key TEXT NOT NULL,
  failed_at INTEGER NOT NULL
);

CREATE TABLE runner_jobs (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('repro', 'validate_auth')),
  repro_run_id TEXT,
  auth_profile_id TEXT,
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'starting', 'running', 'finished')),
  token_hash TEXT NOT NULL,
  token_expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  finished_at TEXT,
  error TEXT,
  CHECK (
    (kind = 'repro' AND repro_run_id IS NOT NULL AND auth_profile_id IS NULL)
    OR (kind = 'validate_auth' AND repro_run_id IS NULL AND auth_profile_id IS NOT NULL)
  ),
  FOREIGN KEY (repro_run_id) REFERENCES repro_runs(id) ON DELETE CASCADE,
  FOREIGN KEY (auth_profile_id) REFERENCES auth_profiles(id) ON DELETE CASCADE
);

CREATE TABLE staged_uploads (
  id TEXT PRIMARY KEY,
  object_key TEXT NOT NULL UNIQUE,
  upload_id TEXT NOT NULL,
  field TEXT NOT NULL
    CHECK (field IN ('video', 'trace', 'screenshot', 'consoleLog', 'networkLog', 'reproScript')),
  filename TEXT NOT NULL,
  mime_type TEXT,
  size_bytes INTEGER CHECK (size_bytes IS NULL OR size_bytes >= 0),
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'completed', 'consumed', 'aborted')),
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  completed_at TEXT
);

CREATE TABLE staged_upload_parts (
  upload_id TEXT NOT NULL,
  part_number INTEGER NOT NULL CHECK (part_number BETWEEN 1 AND 10000),
  etag TEXT NOT NULL,
  PRIMARY KEY (upload_id, part_number),
  FOREIGN KEY (upload_id) REFERENCES staged_uploads(id) ON DELETE CASCADE
);

CREATE INDEX findings_status_idx ON findings(status);
CREATE INDEX findings_created_at_idx ON findings(created_at);
CREATE INDEX findings_severity_idx ON findings(severity);
CREATE INDEX artifacts_finding_id_idx ON artifacts(finding_id);
CREATE INDEX artifacts_repro_run_id_idx ON artifacts(repro_run_id);
CREATE INDEX repro_runs_finding_id_idx ON repro_runs(finding_id);
CREATE INDEX repro_runs_runner_status_idx ON repro_runs(runner_status, started_at);
CREATE INDEX runner_jobs_status_idx ON runner_jobs(status, created_at);
CREATE INDEX ingestion_events_created_at_idx ON ingestion_events(created_at);
CREATE INDEX ingestion_events_outcome_idx ON ingestion_events(outcome);
CREATE INDEX login_failures_client_time_idx ON login_failures(client_key, failed_at);
CREATE INDEX staged_uploads_status_expires_at_idx ON staged_uploads(status, expires_at);

INSERT OR IGNORE INTO settings (id) VALUES (1);
