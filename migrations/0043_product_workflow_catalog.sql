CREATE TABLE IF NOT EXISTS products (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, name_key TEXT NOT NULL, description TEXT,
  archived_at TEXT, version INTEGER NOT NULL CHECK (version > 0), author TEXT NOT NULL,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS products_active_name ON products(name_key) WHERE archived_at IS NULL;
CREATE TABLE IF NOT EXISTS product_areas (
  id TEXT PRIMARY KEY, product_id TEXT NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
  name TEXT NOT NULL, name_key TEXT NOT NULL, description TEXT, archived_at TEXT,
  version INTEGER NOT NULL CHECK (version > 0), author TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  UNIQUE (id, product_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS product_areas_active_name ON product_areas(product_id, name_key) WHERE archived_at IS NULL;
CREATE INDEX IF NOT EXISTS product_areas_parent ON product_areas(product_id, name_key, id);
CREATE TABLE IF NOT EXISTS product_workflows (
  id TEXT PRIMARY KEY, product_id TEXT NOT NULL REFERENCES products(id) ON DELETE RESTRICT, area_id TEXT NOT NULL,
  name TEXT NOT NULL, name_key TEXT NOT NULL, archived_at TEXT, version INTEGER NOT NULL CHECK (version > 0),
  author TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  FOREIGN KEY (area_id, product_id) REFERENCES product_areas(id, product_id) ON DELETE RESTRICT
);
CREATE UNIQUE INDEX IF NOT EXISTS product_workflows_active_name ON product_workflows(area_id, name_key) WHERE archived_at IS NULL;
CREATE INDEX IF NOT EXISTS product_workflows_parent ON product_workflows(product_id, area_id, name_key, id);
CREATE TABLE IF NOT EXISTS workflow_definitions (
  id TEXT PRIMARY KEY, workflow_id TEXT NOT NULL REFERENCES product_workflows(id) ON DELETE RESTRICT,
  sequence INTEGER NOT NULL CHECK (sequence > 0), name TEXT NOT NULL, behavior TEXT NOT NULL, expected_result TEXT NOT NULL,
  prerequisites TEXT, steps_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(steps_json)), search_text TEXT NOT NULL,
  author TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE (workflow_id, sequence)
);
CREATE INDEX IF NOT EXISTS workflow_definitions_history ON workflow_definitions(workflow_id, sequence DESC);
CREATE TABLE IF NOT EXISTS workflow_definition_videos (
  definition_id TEXT NOT NULL REFERENCES workflow_definitions(id) ON DELETE RESTRICT,
  artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE RESTRICT,
  illustrated_definition_id TEXT NOT NULL REFERENCES workflow_definitions(id) ON DELETE RESTRICT,
  title TEXT NOT NULL, note TEXT, captured_at TEXT, capture_context TEXT, author TEXT NOT NULL, created_at TEXT NOT NULL,
  display_order INTEGER NOT NULL CHECK (display_order >= 0), PRIMARY KEY (definition_id, artifact_id)
);
CREATE INDEX IF NOT EXISTS workflow_definition_videos_retention ON workflow_definition_videos(artifact_id);
CREATE TABLE IF NOT EXISTS catalog_mutations (
  principal TEXT NOT NULL, request_id TEXT NOT NULL, operation TEXT NOT NULL, request_hash TEXT NOT NULL,
  nonce TEXT NOT NULL, result_id TEXT NOT NULL, result_version INTEGER NOT NULL CHECK (result_version > 0),
  result_definition_id TEXT, created_at TEXT NOT NULL, PRIMARY KEY (principal, request_id)
);
CREATE TABLE IF NOT EXISTS catalog_video_uploads (
  id TEXT PRIMARY KEY, workflow_id TEXT NOT NULL REFERENCES product_workflows(id) ON DELETE RESTRICT,
  owner_principal TEXT NOT NULL, filename TEXT NOT NULL, mime_type TEXT NOT NULL, size_bytes INTEGER NOT NULL CHECK (size_bytes > 0),
  state TEXT NOT NULL CHECK (state IN ('pending', 'completed', 'consumed', 'expiring')), storage_key TEXT NOT NULL,
  multipart_id TEXT, expires_at TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS catalog_video_uploads_expiry ON catalog_video_uploads(state, expires_at);
CREATE TABLE IF NOT EXISTS catalog_video_upload_parts (
  upload_id TEXT NOT NULL REFERENCES catalog_video_uploads(id) ON DELETE CASCADE, part_number INTEGER NOT NULL CHECK (part_number > 0),
  size_bytes INTEGER NOT NULL CHECK (size_bytes > 0), etag TEXT, local_path TEXT, PRIMARY KEY (upload_id, part_number)
);
