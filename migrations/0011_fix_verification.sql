ALTER TABLE repro_runs ADD COLUMN verification_pull_request_url TEXT;
ALTER TABLE repro_runs ADD COLUMN verification_commit_sha TEXT;
ALTER TABLE repro_runs ADD COLUMN verification_target_url TEXT;

CREATE INDEX repro_runs_fix_verification_idx
  ON repro_runs(finding_id, verification_pull_request_url, started_at);
