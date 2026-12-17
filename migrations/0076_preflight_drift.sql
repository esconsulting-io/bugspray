-- OIDC hits are scoped to the exact PR revision and requested checks.
CREATE TABLE IF NOT EXISTS preflight_usage (
  workspace_id TEXT NOT NULL, repository TEXT NOT NULL, pr INTEGER NOT NULL,
  head TEXT NOT NULL, check_name TEXT NOT NULL, receipt_id TEXT NOT NULL,
  PRIMARY KEY (workspace_id, repository, pr, head, check_name)
);

-- One strike per merged commit and check, even across reruns and redeliveries.
CREATE TABLE IF NOT EXISTS preflight_drift (
  workspace_id TEXT NOT NULL, repository TEXT NOT NULL, check_name TEXT NOT NULL,
  sha TEXT NOT NULL, pr INTEGER NOT NULL, receipt_id TEXT NOT NULL,
  evidence TEXT NOT NULL CHECK(json_valid(evidence)),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  cleared_by TEXT, cleared_at TEXT,
  commented INTEGER NOT NULL DEFAULT 0, notified INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (workspace_id, repository, check_name, sha)
);
