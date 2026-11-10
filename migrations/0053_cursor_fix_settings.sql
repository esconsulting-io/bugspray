CREATE TABLE IF NOT EXISTS cursor_fix_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  repository TEXT NOT NULL,
  branch TEXT NOT NULL,
  model_json TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 0
);
ALTER TABLE finding_fix_runs ADD COLUMN configuration_json TEXT;
ALTER TABLE finding_fix_runs ADD COLUMN cancelled_at TEXT;
