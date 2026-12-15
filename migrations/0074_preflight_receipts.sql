-- An owner links an existing tenant member. Removing a member revokes the
-- link, but must not delete the receipts they recorded.
CREATE TABLE IF NOT EXISTS preflight_members (
  workspace_id TEXT NOT NULL,
  email TEXT NOT NULL COLLATE NOCASE REFERENCES tenant_memberships(email) ON DELETE CASCADE,
  github_user_id INTEGER NOT NULL CHECK (github_user_id > 0),
  PRIMARY KEY (workspace_id, email),
  UNIQUE (workspace_id, github_user_id)
);

-- Only admitted, passing submissions are inserted. Never replace an earlier run.
CREATE TABLE IF NOT EXISTS preflight_receipts (
  id TEXT PRIMARY KEY NOT NULL,
  workspace_id TEXT NOT NULL,
  repository TEXT NOT NULL,
  merged_tree_sha TEXT NOT NULL,
  manifest_digest TEXT NOT NULL,
  recorded_at INTEGER NOT NULL,
  github_user_id INTEGER NOT NULL,
  metadata TEXT NOT NULL CHECK (json_valid(metadata)),
  coverage_chunks INTEGER
);
CREATE INDEX IF NOT EXISTS preflight_lookup ON preflight_receipts
  (workspace_id, repository, merged_tree_sha, manifest_digest, recorded_at DESC);
CREATE TRIGGER IF NOT EXISTS preflight_receipts_no_update BEFORE UPDATE ON preflight_receipts
BEGIN SELECT RAISE(ABORT, 'Preflight receipts are immutable'); END;

CREATE TABLE IF NOT EXISTS preflight_coverage (
  receipt_id TEXT NOT NULL REFERENCES preflight_receipts(id),
  position INTEGER NOT NULL,
  content TEXT NOT NULL,
  PRIMARY KEY (receipt_id, position)
);
CREATE TRIGGER IF NOT EXISTS preflight_coverage_no_update BEFORE UPDATE ON preflight_coverage
BEGIN SELECT RAISE(ABORT, 'Preflight coverage is immutable'); END;
