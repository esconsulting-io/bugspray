-- Per-repository "Bugspray / merge risk" settings, saved by a workspace administrator in Settings.
-- No row means the defaults in apps/shared/merge-risk-settings.ts. Repository is the lowercased
-- GitHub full name. JSON columns hold already-validated lists; the API rejects anything else.
-- IF NOT EXISTS: the local SQLite server applies this file at every start.
CREATE TABLE IF NOT EXISTS merge_risk_settings (
  repository TEXT PRIMARY KEY CHECK (repository = lower(repository) AND repository LIKE '_%/_%'),
  mode TEXT NOT NULL CHECK (mode IN ('off', 'shadow', 'enforce')),
  threshold INTEGER NOT NULL CHECK (threshold BETWEEN 0 AND 100),
  allowed_linear_team_keys TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(allowed_linear_team_keys)),
  area_rules TEXT CHECK (area_rules IS NULL OR json_valid(area_rules)),
  version INTEGER NOT NULL CHECK (version > 0),
  update_token TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
