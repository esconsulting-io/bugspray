CREATE TABLE surface_coverage_state (
  id TEXT PRIMARY KEY,
  auth_profile_id TEXT NOT NULL REFERENCES auth_profiles(id) ON DELETE CASCADE,
  application_origin TEXT NOT NULL,
  route TEXT NOT NULL CHECK (substr(route, 1, 1) = '/'),
  workflow_key TEXT NOT NULL,
  workflow_label TEXT NOT NULL,
  first_seen_at TEXT NOT NULL,
  last_attempt_at TEXT NOT NULL,
  last_verified_at TEXT,
  depth TEXT NOT NULL CHECK (depth IN ('observed', 'exercised', 'verified')),
  outcome TEXT NOT NULL CHECK (outcome IN ('healthy', 'finding', 'blocked', 'inconclusive')),
  finding_ids TEXT NOT NULL DEFAULT '[]',
  notes TEXT,
  discovery_session_id TEXT REFERENCES discovery_sessions(id) ON DELETE SET NULL,
  UNIQUE (auth_profile_id, application_origin, route, workflow_key),
  CHECK (depth != 'verified' OR outcome IN ('healthy', 'finding'))
);

CREATE INDEX surface_coverage_attempt_idx
  ON surface_coverage_state(auth_profile_id, application_origin, last_attempt_at);
CREATE INDEX surface_coverage_verified_idx
  ON surface_coverage_state(auth_profile_id, application_origin, last_verified_at);
