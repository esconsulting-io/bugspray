-- Workspace overrides replace deployment defaults only after an explicit admin save.
-- Repository identity is pinned so changing the general GitHub integration cannot
-- silently import a different repository into the product.
CREATE TABLE IF NOT EXISTS suite_discovery_settings (
  workspace_id TEXT PRIMARY KEY,
  enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
  product_id TEXT,
  manifest_path TEXT NOT NULL,
  installation_id INTEGER,
  repository_id INTEGER,
  repository TEXT,
  version INTEGER NOT NULL CHECK(version > 0),
  update_token TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
