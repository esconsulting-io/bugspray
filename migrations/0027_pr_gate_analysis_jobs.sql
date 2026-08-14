-- The pull request quality gate computes its own route impact, in a container.
--
-- The gate used to receive an impact analysis from the customer's CI, which meant the
-- customer's CI needed a bugspray service token, a token that could read bugspray's private
-- source, a checkout of it, and a way to run its analyser. No customer can do that, so the
-- gate now fetches the repository through its own GitHub App installation and analyses it on
-- the same disposable-container path repro runs already use.
--
-- runner_jobs.kind is a CHECK constraint, which SQLite cannot alter in place, so the table is
-- rebuilt. Rows are copied by name; nothing is dropped. The pairing CHECK is extended rather
-- than relaxed: each kind still has to carry exactly the one reference that makes sense for
-- it, so a job cannot exist pointing at both a repro run and a gate run, or at neither.

CREATE TABLE runner_jobs_with_analysis (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('repro', 'validate_auth', 'analyze_routes')),
  repro_run_id TEXT,
  auth_profile_id TEXT,
  -- The gate run this analysis reports against. ON DELETE CASCADE so a deleted gate run
  -- cannot leave a job that will call back about a run that no longer exists.
  pr_run_id TEXT,
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'starting', 'running', 'finished')),
  token_hash TEXT NOT NULL,
  token_expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  finished_at TEXT,
  error TEXT,
  CHECK (
    (kind = 'repro' AND repro_run_id IS NOT NULL AND auth_profile_id IS NULL AND pr_run_id IS NULL)
    OR (kind = 'validate_auth' AND repro_run_id IS NULL AND auth_profile_id IS NOT NULL AND pr_run_id IS NULL)
    OR (kind = 'analyze_routes' AND repro_run_id IS NULL AND auth_profile_id IS NULL AND pr_run_id IS NOT NULL)
  ),
  FOREIGN KEY (repro_run_id) REFERENCES repro_runs(id) ON DELETE CASCADE,
  FOREIGN KEY (auth_profile_id) REFERENCES auth_profiles(id) ON DELETE CASCADE,
  FOREIGN KEY (pr_run_id) REFERENCES pr_runs(id) ON DELETE CASCADE
);

INSERT INTO runner_jobs_with_analysis
  (id, kind, repro_run_id, auth_profile_id, pr_run_id, status, token_hash, token_expires_at,
   created_at, finished_at, error)
SELECT
  id, kind, repro_run_id, auth_profile_id, NULL, status, token_hash, token_expires_at,
  created_at, finished_at, error
FROM runner_jobs;

DROP TABLE runner_jobs;

ALTER TABLE runner_jobs_with_analysis RENAME TO runner_jobs;

CREATE INDEX IF NOT EXISTS runner_jobs_status_idx ON runner_jobs(status, created_at);
-- The analysis callback and the reaper both look a job up by the gate run it belongs to.
CREATE INDEX IF NOT EXISTS runner_jobs_pr_run_idx ON runner_jobs(pr_run_id);
