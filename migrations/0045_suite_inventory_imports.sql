CREATE TABLE IF NOT EXISTS suite_inventory_imports (
  id TEXT PRIMARY KEY,
  pull_request_number INTEGER NOT NULL,
  candidate_commit TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  repository TEXT NOT NULL,
  product_id TEXT NOT NULL,
  manifest_path TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('ready','missing','invalid','provider_unavailable','superseded')),
  reason TEXT,
  manifest_text TEXT,
  manifest_digest TEXT,
  inventory_id TEXT,
  checked_at TEXT NOT NULL,
  UNIQUE(workspace_id, repository, product_id, candidate_commit, manifest_path, pull_request_number)
);
