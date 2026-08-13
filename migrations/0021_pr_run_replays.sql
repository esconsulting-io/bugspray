-- One row per finding the blocking tier selected for a pull request gate run.
--
-- The whole selection is written before any replay starts. Every row therefore exists, as
-- 'pending', from the moment the gate knows which findings it will act on, which is what stops a
-- runner callback arriving mid-selection from settling the run on a partial list: a run settled
-- early concludes on findings the gate had not chosen yet, and it is never revisited.
--
-- Each row keeps the finding's status as it was at selection time. A gate replay never rewrites
-- findings.status -- it asks what a candidate diff would do, not what is true of the product --
-- but a finding still moves for other reasons, and a regression ("this was fixed and the pull
-- request brought it back") may only be judged against the status the gate saw when it chose.
--
-- A selected finding the gate cannot replay is stored as 'uncovered', and one whose replay could
-- not be started is stored as 'blocked'. Neither is ever counted as a pass.
--
-- `outcome` is written when the run reaches its conclusion, and is what the gate reported. A
-- replay row outlives the repro run behind it: repro runs are cleaned up, and the row releases
-- the reference rather than blocking the delete, so the verdict has to be recorded here to
-- survive. The repro_run_id CHECK therefore only constrains the direction that stays true -- a
-- row the gate did not replay never has a repro run -- because requiring the converse would make
-- ON DELETE SET NULL unsatisfiable and every replayed repro run undeletable forever.
CREATE TABLE pr_run_replays (
  pr_run_id TEXT NOT NULL,
  finding_id TEXT NOT NULL,
  route_path TEXT NOT NULL,
  selected_status TEXT NOT NULL,
  selection TEXT NOT NULL CHECK (selection IN ('pending', 'replayed', 'uncovered', 'blocked')),
  repro_run_id TEXT,
  outcome TEXT CHECK (outcome IS NULL OR outcome IN
    ('regressed', 'reproduced', 'not_reproduced', 'inconclusive', 'uncovered', 'blocked')),
  reason TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (pr_run_id, finding_id),
  FOREIGN KEY (pr_run_id) REFERENCES pr_runs(id) ON DELETE CASCADE,
  FOREIGN KEY (finding_id) REFERENCES findings(id) ON DELETE CASCADE,
  FOREIGN KEY (repro_run_id) REFERENCES repro_runs(id) ON DELETE SET NULL,
  CHECK (selection = 'replayed' OR repro_run_id IS NULL),
  CHECK (selection IN ('pending', 'replayed') OR reason IS NOT NULL)
);

CREATE INDEX pr_run_replays_finding_idx ON pr_run_replays(finding_id);
CREATE UNIQUE INDEX pr_run_replays_repro_run_idx ON pr_run_replays(repro_run_id) WHERE repro_run_id IS NOT NULL;
