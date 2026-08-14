-- Repairs schema drift introduced while 0019 and 0020 were amended in place.
--
-- Both files were edited after they had already been applied to at least one
-- deployment. Wrangler records applied migrations by filename, so the edits never
-- ran anywhere the originals had: the live tenant reached this point with the
-- pre-amendment tables, and every webhook delivery failed with
-- "table github_webhook_events has no column named verified".
--
-- Written to be safe whether or not the amended files ever ran. The table is
-- rebuilt and rows are copied by the columns present in EVERY version, so a
-- deployment that already has the amended shape ends in the same place as one
-- that does not. Indexes use IF NOT EXISTS for the same reason.

-- 0019: only one gate run may be open per head commit. startPrGateRun selects an
-- open run before inserting one, and on D1 that select is a network round trip, so
-- two deliveries arriving together can both miss it and both insert. Partial on
-- purpose: finishing a run still allows a later trigger to re-run the same commit.
CREATE UNIQUE INDEX IF NOT EXISTS pr_runs_active_head_idx
  ON pr_runs(repository_id, pull_request_number, head_sha)
  WHERE status IN ('queued', 'running');

-- 0020: verified / attempts / collapse_key, the table-level CHECK tying them
-- together, and the two partial unique indexes. None can be added to an existing
-- table by ALTER, so the table is rebuilt.
CREATE TABLE github_webhook_events_repaired (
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

-- Only columns common to both shapes. Existing rows predate verification tracking,
-- so they take the defaults: unverified, one attempt, not collapsed. That is the
-- conservative reading -- nothing is retrospectively marked as having been signed.
INSERT INTO github_webhook_events_repaired
  (id, created_at, outcome, delivery_id, event, action, repository,
   pull_request_number, sender, pr_run_id, error, reason, details)
SELECT
  id, created_at, outcome, delivery_id, event, action, repository,
  pull_request_number, sender, pr_run_id, error, reason, details
FROM github_webhook_events;

DROP TABLE github_webhook_events;
ALTER TABLE github_webhook_events_repaired RENAME TO github_webhook_events;

CREATE INDEX IF NOT EXISTS github_webhook_events_created_at_idx ON github_webhook_events(created_at);
CREATE INDEX IF NOT EXISTS github_webhook_events_outcome_idx ON github_webhook_events(outcome, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS github_webhook_events_collapse_idx
  ON github_webhook_events(collapse_key) WHERE collapse_key IS NOT NULL;
-- One row per verified delivery, so a captured delivery cannot be processed a second time.
-- Restricted to verified rows on purpose: an unauthenticated caller chooses its own
-- X-GitHub-Delivery value, so if unverified rows claimed the id too, squatting on one would make
-- bugspray drop the real delivery when GitHub sent it.
CREATE UNIQUE INDEX IF NOT EXISTS github_webhook_events_delivery_idx
  ON github_webhook_events(delivery_id) WHERE verified = 1 AND delivery_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS github_webhook_events_pr_run_idx ON github_webhook_events(pr_run_id);
