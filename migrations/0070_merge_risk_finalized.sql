-- Heads whose "Bugspray / merge risk" check the reconcile sweep finished after the suites flow left it in
-- progress: the suites settled but the one merge-risk publish after them was lost (the pull request merged
-- or closed mid-publish, a broker or GitHub failure, the Worker stopped), or the pull request closed before
-- its suites settled at all. One row per head, written before the attempt, so a head is finished at most
-- once and a failing attempt is never retried in a loop. Rows are pruned after a week, like merge_risk_heads.
-- IF NOT EXISTS: the local SQLite server applies this file at every start.
CREATE TABLE IF NOT EXISTS merge_risk_finalized (
  repository TEXT NOT NULL CHECK (repository = lower(repository) AND repository LIKE '_%/_%'),
  pull_request_number INTEGER NOT NULL CHECK (pull_request_number > 0),
  candidate_commit TEXT NOT NULL CHECK (length(candidate_commit) = 40),
  -- What the sweep did: scored the settled suites state, or completed it as unavailable because they never settled.
  outcome TEXT NOT NULL CHECK (outcome IN ('scored_passed', 'scored_failed', 'suites_did_not_settle')),
  finalized_at TEXT NOT NULL,
  PRIMARY KEY (repository, pull_request_number, candidate_commit)
);
