-- A finding the pull request gate selected but deliberately did not replay.
--
-- Selection had no bound. A change to the route table marks every route impacted, so a run on a
-- tenant holding hundreds of findings would start hundreds of Playwright jobs -- and one real run
-- that selected 14 took 28 minutes. The gate now replays at most a fixed number per run, spending
-- that budget on findings that were `fixed` when it selected them, because only those can come
-- back `regressed` and only a regression blocks a merge.
--
-- The findings past the cap are written down rather than dropped. That is the same invariant the
-- table was built on -- every candidate exists as a row from the moment the gate knows about it --
-- and it is what lets the run report how many it skipped instead of quietly concluding on a short
-- list. A reader of the run page sees them; a reader of the check run sees the count.
--
-- `skipped` is distinct from `uncovered` and `blocked` on purpose. Those two mean the gate tried
-- and could not get a verdict, and each keeps the run away from success. Skipping a finding that
-- was `open` costs the verdict nothing, because an open finding can only come back `reproduced`,
-- which never blocks. Skipping one that was `fixed` is different, and the conclusion rules turn it
-- into a terminal neutral: a pass would be claiming to have checked something the gate never ran.
--
-- selection and outcome are CHECK constraints, which SQLite cannot alter in place, so the table is
-- rebuilt. Rows are copied by name; nothing is dropped. The two pairing CHECKs are carried over
-- unchanged, which is what makes a skipped row carry its reason and no repro run.

CREATE TABLE pr_run_replays_with_skipped (
  pr_run_id TEXT NOT NULL,
  finding_id TEXT NOT NULL,
  route_path TEXT NOT NULL,
  selected_status TEXT NOT NULL,
  selection TEXT NOT NULL
    CHECK (selection IN ('pending', 'replayed', 'uncovered', 'blocked', 'skipped')),
  repro_run_id TEXT,
  outcome TEXT CHECK (outcome IS NULL OR outcome IN
    ('regressed', 'reproduced', 'not_reproduced', 'inconclusive', 'uncovered', 'blocked', 'skipped')),
  reason TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (pr_run_id, finding_id),
  FOREIGN KEY (pr_run_id) REFERENCES pr_runs(id) ON DELETE CASCADE,
  FOREIGN KEY (finding_id) REFERENCES findings(id) ON DELETE CASCADE,
  FOREIGN KEY (repro_run_id) REFERENCES repro_runs(id) ON DELETE SET NULL,
  CHECK (selection = 'replayed' OR repro_run_id IS NULL),
  CHECK (selection IN ('pending', 'replayed') OR reason IS NOT NULL)
);

INSERT INTO pr_run_replays_with_skipped
  (pr_run_id, finding_id, route_path, selected_status, selection, repro_run_id, outcome, reason,
   created_at)
SELECT
  pr_run_id, finding_id, route_path, selected_status, selection, repro_run_id, outcome, reason,
  created_at
FROM pr_run_replays;

DROP TABLE pr_run_replays;

ALTER TABLE pr_run_replays_with_skipped RENAME TO pr_run_replays;

CREATE INDEX IF NOT EXISTS pr_run_replays_finding_idx ON pr_run_replays(finding_id);
CREATE UNIQUE INDEX IF NOT EXISTS pr_run_replays_repro_run_idx
  ON pr_run_replays(repro_run_id) WHERE repro_run_id IS NOT NULL;
