ALTER TABLE repro_runs ADD COLUMN queued_at TEXT;
ALTER TABLE repro_runs ADD COLUMN runner_started_at TEXT;

UPDATE repro_runs SET queued_at = started_at WHERE queued_at IS NULL;
UPDATE repro_runs
SET runner_started_at = started_at
WHERE runner_status IN ('running', 'finished') AND runner_started_at IS NULL;

CREATE TRIGGER repro_runs_set_queued_at
AFTER INSERT ON repro_runs
WHEN NEW.queued_at IS NULL
BEGIN
  UPDATE repro_runs SET queued_at = NEW.started_at WHERE id = NEW.id;
END;

CREATE INDEX repro_runs_queued_at_idx ON repro_runs(finding_id, queued_at);
