CREATE TABLE IF NOT EXISTS slack_finding_messages (
  channel_id TEXT NOT NULL,
  message_ts TEXT NOT NULL,
  finding_id TEXT NOT NULL REFERENCES findings(id) ON DELETE CASCADE,
  team_id TEXT NOT NULL,
  rendered TEXT NOT NULL DEFAULT '',
  finding_updated_at TEXT NOT NULL DEFAULT '',
  fix_state TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (channel_id, message_ts)
);
CREATE TABLE IF NOT EXISTS slack_finding_actions (
  id TEXT PRIMARY KEY,
  payload TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'processing', 'done', 'failed')),
  claimed_at INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS finding_fix_runs (
  id TEXT PRIMARY KEY,
  finding_id TEXT NOT NULL REFERENCES findings(id) ON DELETE CASCADE,
  requested_by TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('starting', 'running', 'ready', 'finished', 'failed', 'unknown')),
  agent_id TEXT,
  run_id TEXT,
  agent_url TEXT,
  pr_url TEXT,
  announced_status TEXT,
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS finding_fix_runs_active ON finding_fix_runs(finding_id)
  WHERE status IN ('starting', 'running', 'ready', 'unknown');
CREATE INDEX IF NOT EXISTS slack_finding_messages_finding ON slack_finding_messages(finding_id);
CREATE INDEX IF NOT EXISTS slack_finding_actions_pending ON slack_finding_actions(status, claimed_at);
