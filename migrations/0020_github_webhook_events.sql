CREATE TABLE github_webhook_events (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('accepted', 'ignored', 'unverified', 'invalid', 'error')),
  -- 1 once X-Hub-Signature-256 matched the delivery body. Rows written before that point hold
  -- values an unauthenticated caller chose, so nothing but observability may read them.
  verified INTEGER NOT NULL DEFAULT 0 CHECK (verified IN (0, 1)),
  -- How many deliveries this row stands for: a collapsed row counts a flood, a verified row
  -- counts redeliveries of one signed delivery.
  attempts INTEGER NOT NULL DEFAULT 1 CHECK (attempts > 0),
  -- Set only on rows written before verification, as <rejection kind>:<hour>. The unique index
  -- below makes that one row per rejection kind per hour, so an unauthenticated caller increments
  -- a counter instead of growing this table a row per request. The route is public and sits ahead
  -- of requireApiAccess, so this is the only thing bounding it.
  collapse_key TEXT,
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
  CHECK (collapse_key IS NULL OR verified = 0),
  FOREIGN KEY (pr_run_id) REFERENCES pr_runs(id) ON DELETE SET NULL
);

CREATE INDEX github_webhook_events_created_at_idx ON github_webhook_events(created_at);
CREATE INDEX github_webhook_events_outcome_idx ON github_webhook_events(outcome, created_at);
CREATE UNIQUE INDEX github_webhook_events_collapse_idx
  ON github_webhook_events(collapse_key) WHERE collapse_key IS NOT NULL;
-- One row per verified delivery, so a captured delivery cannot be processed a second time.
-- Restricted to verified rows on purpose: an unauthenticated caller chooses its own
-- X-GitHub-Delivery value, so if unverified rows claimed the id too, squatting on one would make
-- bugspray drop the real delivery when GitHub sent it.
CREATE UNIQUE INDEX github_webhook_events_delivery_idx
  ON github_webhook_events(delivery_id) WHERE verified = 1 AND delivery_id IS NOT NULL;
CREATE INDEX github_webhook_events_pr_run_idx ON github_webhook_events(pr_run_id);
