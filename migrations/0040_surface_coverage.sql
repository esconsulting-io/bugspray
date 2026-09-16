CREATE TABLE surface_coverage (
  id TEXT PRIMARY KEY,
  discovery_session_id TEXT NOT NULL,
  auth_profile_id TEXT NOT NULL,
  application_origin TEXT NOT NULL,
  route TEXT NOT NULL CHECK (length(route) > 0 AND substr(route, 1, 1) = '/'),
  workflow TEXT NOT NULL CHECK (length(workflow) > 0),
  depth TEXT NOT NULL CHECK (depth IN ('observed', 'exercised', 'verified')),
  outcome TEXT NOT NULL CHECK (outcome IN ('healthy', 'finding', 'blocked', 'inconclusive')),
  finding_ids TEXT NOT NULL DEFAULT '[]',
  notes TEXT,
  covered_at TEXT NOT NULL,
  UNIQUE (discovery_session_id, route, workflow),
  FOREIGN KEY (discovery_session_id) REFERENCES discovery_sessions(id) ON DELETE CASCADE,
  FOREIGN KEY (auth_profile_id) REFERENCES auth_profiles(id) ON DELETE CASCADE
);

CREATE INDEX surface_coverage_profile_covered_idx
  ON surface_coverage(auth_profile_id, covered_at DESC);

CREATE INDEX surface_coverage_route_covered_idx
  ON surface_coverage(application_origin, route, covered_at DESC);
