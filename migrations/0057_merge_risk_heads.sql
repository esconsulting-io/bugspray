-- The last completed "Bugspray / merge risk" decision per pull request head, so a decision can be
-- revisited after the registered suites settle: once when the head's CI finishes after a score that
-- read coverage as pending, when a human override arrives after a threshold failure, and when an
-- enforce-mode merge failed for a reason a later attempt can clear. One row per head; a new suites
-- pass for the head deletes it, and rows are pruned after a week. Repository is the lowercased full name.
-- check_json is the completed check as published before any auto-merge outcome: already-validated
-- structured data, never free text.
-- IF NOT EXISTS: the local SQLite server applies this file at every start.
CREATE TABLE IF NOT EXISTS merge_risk_heads (
  repository TEXT NOT NULL CHECK (repository = lower(repository) AND repository LIKE '_%/_%'),
  pull_request_number INTEGER NOT NULL CHECK (pull_request_number > 0),
  candidate_commit TEXT NOT NULL CHECK (length(candidate_commit) = 40),
  suites TEXT NOT NULL CHECK (suites IN ('passed', 'failed')),
  mode TEXT NOT NULL CHECK (mode IN ('shadow', 'enforce')),
  -- The coverage status the published score used; null when coverage was not read (failed suites).
  coverage TEXT,
  -- Set once, when a completed workflow run claimed this head's re-score for coverage.
  coverage_rescored_at TEXT,
  -- The gate that failed in the published decision, after any override; null when eligible.
  failed_gate TEXT,
  auto_merge_status TEXT,
  auto_merge_code TEXT,
  -- The first of an unbroken run of retryable merge failures; null otherwise.
  merge_failed_since TEXT,
  -- When Bugspray last acted on this head: a publication, an override read or a merge attempt.
  attempted_at TEXT NOT NULL,
  claim TEXT,
  check_json TEXT NOT NULL CHECK (json_valid(check_json)),
  scored_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (repository, pull_request_number, candidate_commit)
);
CREATE INDEX IF NOT EXISTS merge_risk_heads_by_attempt ON merge_risk_heads (repository, mode, attempted_at);
