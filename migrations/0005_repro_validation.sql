ALTER TABLE findings ADD COLUMN repro_validation_status TEXT NOT NULL DEFAULT 'not_required'
  CHECK (repro_validation_status IN ('not_required', 'pending', 'passed', 'action_required', 'platform_error'));

ALTER TABLE repro_runs ADD COLUMN repro_script_artifact_id TEXT;
ALTER TABLE repro_runs ADD COLUMN validation_attempt INTEGER CHECK (validation_attempt IS NULL OR validation_attempt > 0);
ALTER TABLE repro_runs ADD COLUMN platform_retry INTEGER NOT NULL DEFAULT 0 CHECK (platform_retry IN (0, 1));

CREATE INDEX repro_runs_validation_idx
  ON repro_runs(finding_id, validation_attempt, platform_retry);
