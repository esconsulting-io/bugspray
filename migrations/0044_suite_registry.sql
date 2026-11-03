-- Registry-owned immutable inventory; catalog tables acquire no suite mappings.
CREATE TABLE IF NOT EXISTS suite_inventory_snapshots (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  repository TEXT NOT NULL,
  product_id TEXT NOT NULL,
  candidate_commit TEXT NOT NULL,
  manifest_path TEXT NOT NULL,
  manifest_digest TEXT NOT NULL CHECK (length(manifest_digest) = 64),
  manifest_text TEXT NOT NULL CHECK (json_valid(manifest_text)),
  imported_at TEXT NOT NULL,
  UNIQUE (workspace_id, repository, product_id, candidate_commit, manifest_path, manifest_digest)
);
CREATE TRIGGER IF NOT EXISTS suite_inventory_no_update BEFORE UPDATE ON suite_inventory_snapshots
BEGIN SELECT RAISE(ABORT, 'Suite inventory snapshots are immutable'); END;
