ALTER TABLE surface_coverage_state ADD COLUMN follow_up TEXT
  CHECK (follow_up IS NULL OR json_valid(follow_up));
ALTER TABLE surface_coverage_state ADD COLUMN follow_up_version INTEGER NOT NULL DEFAULT 0
  CHECK (follow_up_version >= 0);
