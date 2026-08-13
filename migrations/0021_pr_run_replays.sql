-- One row per finding the blocking tier selected for a pull request gate run.
--
-- Selection is recorded before the replay runs, and the row keeps the finding's status as it
-- was at selection time. A fix verification rewrites findings.status when it finishes, so a
-- regression ("this was fixed and the pull request brought it back") can only be judged against
-- the status the gate saw when it chose to replay.
--
-- A selected finding with no canonical repro script is stored as 'uncovered', and one whose
-- replay could not be started is stored as 'blocked'. Neither is ever counted as a pass.
CREATE TABLE pr_run_replays (
  pr_run_id TEXT NOT NULL,
  finding_id TEXT NOT NULL,
  route_path TEXT NOT NULL,
  selected_status TEXT NOT NULL,
  selection TEXT NOT NULL CHECK (selection IN ('replayed', 'uncovered', 'blocked')),
  repro_run_id TEXT,
  reason TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (pr_run_id, finding_id),
  FOREIGN KEY (pr_run_id) REFERENCES pr_runs(id) ON DELETE CASCADE,
  FOREIGN KEY (finding_id) REFERENCES findings(id) ON DELETE CASCADE,
  FOREIGN KEY (repro_run_id) REFERENCES repro_runs(id) ON DELETE SET NULL,
  CHECK ((selection = 'replayed') = (repro_run_id IS NOT NULL)),
  CHECK (selection = 'replayed' OR reason IS NOT NULL)
);

CREATE INDEX pr_run_replays_finding_idx ON pr_run_replays(finding_id);
CREATE UNIQUE INDEX pr_run_replays_repro_run_idx ON pr_run_replays(repro_run_id) WHERE repro_run_id IS NOT NULL;
