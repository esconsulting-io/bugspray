-- Replacement validation runs are candidate evidence, not canonical finding runs. Before this
-- migration they overwrote last_repro_run_id as soon as they were queued, including candidates
-- that later ended inconclusive. Restore the newest canonical run, including a replacement that
-- was successfully activated; PR gate replays remain hypothetical and are excluded.
UPDATE findings
SET last_repro_run_id = (
  SELECT candidate.id
  FROM repro_runs candidate
  LEFT JOIN pr_run_replays replay ON replay.repro_run_id = candidate.id
  WHERE candidate.finding_id = findings.id
    AND (
      candidate.validation_purpose IS NULL
      OR candidate.validation_purpose != 'replacement'
      OR (
        candidate.repro_script_artifact_id = findings.active_repro_script_artifact_id
        AND candidate.outcome IN ('reproduced', 'not_reproduced')
      )
    )
    AND replay.repro_run_id IS NULL
  ORDER BY candidate.rowid DESC
  LIMIT 1
)
WHERE last_repro_run_id IN (
  SELECT id FROM repro_runs WHERE validation_purpose = 'replacement'
);
