CREATE TABLE github_webhook_events (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('accepted', 'ignored', 'unverified', 'invalid', 'error')),
  delivery_id TEXT,
  event TEXT,
  action TEXT,
  repository TEXT,
  pull_request_number INTEGER,
  sender TEXT,
  pr_run_id TEXT,
  error TEXT,
  reason TEXT,
  details TEXT NOT NULL DEFAULT '[]',
  FOREIGN KEY (pr_run_id) REFERENCES pr_runs(id) ON DELETE SET NULL
);

CREATE INDEX github_webhook_events_created_at_idx ON github_webhook_events(created_at);
CREATE INDEX github_webhook_events_outcome_idx ON github_webhook_events(outcome, created_at);
CREATE INDEX github_webhook_events_delivery_idx ON github_webhook_events(delivery_id);
CREATE INDEX github_webhook_events_pr_run_idx ON github_webhook_events(pr_run_id);
