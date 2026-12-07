CREATE TABLE IF NOT EXISTS slack_retest_requests (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  message_ts TEXT NOT NULL,
  thread_ts TEXT NOT NULL,
  user_id TEXT NOT NULL,
  authorized_at TEXT NOT NULL,
  finding_id TEXT REFERENCES findings(id) ON DELETE SET NULL,
  repro_run_id TEXT,
  state TEXT NOT NULL DEFAULT 'authorized'
    CHECK (state IN ('authorized', 'queued', 'waiting', 'sending', 'done', 'failed', 'unknown')),
  claim_id TEXT,
  claimed_at INTEGER NOT NULL DEFAULT 0,
  notification_ts TEXT,
  error TEXT,
  UNIQUE(team_id, channel_id, message_ts)
);
CREATE INDEX IF NOT EXISTS slack_retest_pending ON slack_retest_requests(state, claimed_at);
CREATE INDEX IF NOT EXISTS slack_retest_run ON slack_retest_requests(repro_run_id);
