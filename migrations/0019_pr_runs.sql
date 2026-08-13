CREATE TABLE pr_runs (
  id TEXT PRIMARY KEY,
  repository_id INTEGER NOT NULL,
  repository TEXT NOT NULL,
  pull_request_number INTEGER NOT NULL CHECK (pull_request_number > 0),
  pull_request_url TEXT NOT NULL,
  head_sha TEXT NOT NULL CHECK (length(head_sha) BETWEEN 7 AND 64),
  trigger_source TEXT NOT NULL CHECK (trigger_source IN ('label', 'comment')),
  triggered_by TEXT,
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'running', 'completed', 'cancelled')),
  conclusion TEXT CHECK (
    conclusion IS NULL
    OR conclusion IN ('success', 'failure', 'neutral', 'cancelled', 'timed_out', 'action_required')
  ),
  preview_url TEXT,
  check_run_id INTEGER,
  check_run_url TEXT,
  -- Opaque JSON payload written by impact analysis. The gate stores and returns it verbatim.
  impacted_routes TEXT,
  summary TEXT,
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT,
  CHECK (status != 'completed' OR conclusion IS NOT NULL),
  CHECK (status NOT IN ('completed', 'cancelled') OR completed_at IS NOT NULL)
);

CREATE INDEX pr_runs_pull_request_idx ON pr_runs(repository, pull_request_number, created_at);
CREATE INDEX pr_runs_status_idx ON pr_runs(status, created_at);
CREATE UNIQUE INDEX pr_runs_check_run_idx ON pr_runs(check_run_id) WHERE check_run_id IS NOT NULL;
-- startPrGateRun selects an open run before inserting one. On D1 that select is a network round
-- trip, so two deliveries arriving together can both miss it and both insert. Partial on purpose:
-- only one gate may be open per head commit, but finishing a run still allows a later trigger to
-- re-run the gate on the same commit.
CREATE UNIQUE INDEX pr_runs_active_head_idx
  ON pr_runs(repository_id, pull_request_number, head_sha)
  WHERE status IN ('queued', 'running');

CREATE TABLE pr_run_repro_runs (
  pr_run_id TEXT NOT NULL,
  repro_run_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (pr_run_id, repro_run_id),
  FOREIGN KEY (pr_run_id) REFERENCES pr_runs(id) ON DELETE CASCADE,
  FOREIGN KEY (repro_run_id) REFERENCES repro_runs(id) ON DELETE CASCADE
);

CREATE INDEX pr_run_repro_runs_repro_run_idx ON pr_run_repro_runs(repro_run_id);

CREATE TABLE pr_run_findings (
  pr_run_id TEXT NOT NULL,
  finding_id TEXT NOT NULL,
  relationship TEXT NOT NULL CHECK (relationship IN ('replayed', 'discovered')),
  created_at TEXT NOT NULL,
  PRIMARY KEY (pr_run_id, finding_id),
  FOREIGN KEY (pr_run_id) REFERENCES pr_runs(id) ON DELETE CASCADE,
  FOREIGN KEY (finding_id) REFERENCES findings(id) ON DELETE CASCADE
);

CREATE INDEX pr_run_findings_finding_idx ON pr_run_findings(finding_id);
