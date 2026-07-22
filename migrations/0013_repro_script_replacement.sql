ALTER TABLE findings ADD COLUMN active_repro_script_artifact_id TEXT;

ALTER TABLE repro_runs ADD COLUMN validation_purpose TEXT
  CHECK (validation_purpose IS NULL OR validation_purpose IN ('submission', 'replacement'));
ALTER TABLE repro_runs ADD COLUMN validation_expected_outcome TEXT
  CHECK (validation_expected_outcome IS NULL OR validation_expected_outcome IN ('reproduced', 'not_reproduced'));

UPDATE repro_runs
SET validation_purpose = 'submission', validation_expected_outcome = 'reproduced'
WHERE validation_attempt IS NOT NULL AND validation_purpose IS NULL;

UPDATE findings
SET active_repro_script_artifact_id = (
  SELECT a.id
  FROM artifacts a
  WHERE a.finding_id = findings.id AND a.kind = 'repro_script'
  ORDER BY a.created_at DESC, a.id DESC
  LIMIT 1
)
WHERE active_repro_script_artifact_id IS NULL
  AND repro_validation_status IN ('not_required', 'passed')
  AND EXISTS (
    SELECT 1 FROM artifacts a
    WHERE a.finding_id = findings.id AND a.kind = 'repro_script'
  );

CREATE UNIQUE INDEX repro_runs_pending_replacement_idx
  ON repro_runs(finding_id)
  WHERE validation_purpose = 'replacement' AND finished_at IS NULL;
