CREATE TABLE IF NOT EXISTS slack_fix_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  configuration TEXT NOT NULL,
  credentials TEXT NOT NULL,
  version INTEGER NOT NULL
);
ALTER TABLE finding_fix_runs ADD COLUMN fix_provider TEXT NOT NULL DEFAULT 'cursor';
ALTER TABLE finding_fix_runs ADD COLUMN fix_configuration TEXT;
ALTER TABLE finding_fix_runs ADD COLUMN fix_credentials TEXT;
