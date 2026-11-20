-- Blueprints: approved page shapes agents pick before building a screen and are checked against afterwards
-- (apps/shared/blueprints.ts). One database per workspace, so no workspace column. Mutations are admitted through
-- catalog_mutations (0043). published_revision_id points into blueprint_revisions without a foreign key, because
-- revisions also reference their blueprint. A specific version has parent_id; an agent suggestion has a draft with
-- origin 'agent' and no published revision.
CREATE TABLE IF NOT EXISTS blueprints (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('list', 'page', 'workspace', 'step')),
  parent_id TEXT REFERENCES blueprints(id) ON DELETE RESTRICT,
  status TEXT NOT NULL CHECK (status IN ('active', 'archived', 'suggested')),
  archived_redirect_id TEXT,
  published_revision_id TEXT,
  version INTEGER NOT NULL CHECK (version > 0),
  author TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS blueprints_status ON blueprints(status, updated_at DESC);
CREATE INDEX IF NOT EXISTS blueprints_parent ON blueprints(parent_id);
-- Append-only published revisions. content_json is the BlueprintContent as published (own items only for a
-- specific version); changes_json is the BlueprintChange[] summary shown in history.
CREATE TABLE IF NOT EXISTS blueprint_revisions (
  id TEXT PRIMARY KEY, blueprint_id TEXT NOT NULL REFERENCES blueprints(id) ON DELETE RESTRICT,
  sequence INTEGER NOT NULL CHECK (sequence > 0),
  name TEXT NOT NULL,
  content_json TEXT NOT NULL CHECK (json_valid(content_json)),
  changes_json TEXT NOT NULL CHECK (json_valid(changes_json)),
  note TEXT, author TEXT NOT NULL, created_at TEXT NOT NULL,
  UNIQUE (blueprint_id, sequence)
);
-- At most one draft per blueprint. base_revision_id is the revision the draft started from (null for a new
-- blueprint or an agent suggestion). proposal_json holds the agent's screen and reason for a suggestion.
CREATE TABLE IF NOT EXISTS blueprint_drafts (
  blueprint_id TEXT PRIMARY KEY REFERENCES blueprints(id) ON DELETE CASCADE,
  base_revision_id TEXT,
  origin TEXT NOT NULL CHECK (origin IN ('person', 'agent')),
  content_json TEXT NOT NULL CHECK (json_valid(content_json)),
  proposal_json TEXT CHECK (proposal_json IS NULL OR json_valid(proposal_json)),
  author TEXT NOT NULL, updated_at TEXT NOT NULL
);
-- Uploaded example images and check screenshots. Bytes live in the artifact store under storage_key.
CREATE TABLE IF NOT EXISTS blueprint_assets (
  id TEXT PRIMARY KEY,
  purpose TEXT NOT NULL CHECK (purpose IN ('example', 'check')),
  content_type TEXT NOT NULL CHECK (content_type IN ('image/png', 'image/jpeg', 'image/webp')),
  byte_size INTEGER NOT NULL CHECK (byte_size > 0), sha256 TEXT NOT NULL, storage_key TEXT NOT NULL UNIQUE,
  author TEXT NOT NULL, created_at TEXT NOT NULL
);
-- One agent check of one screen against one published revision.
CREATE TABLE IF NOT EXISTS blueprint_checks (
  id TEXT PRIMARY KEY,
  blueprint_id TEXT NOT NULL REFERENCES blueprints(id) ON DELETE RESTRICT,
  revision_id TEXT NOT NULL REFERENCES blueprint_revisions(id) ON DELETE RESTRICT,
  screen_route TEXT NOT NULL, repository TEXT, screen_file TEXT,
  source_agent TEXT, source_session_id TEXT,
  pass_count INTEGER NOT NULL, fail_count INTEGER NOT NULL, unverified_count INTEGER NOT NULL,
  handoff_ready INTEGER NOT NULL CHECK (handoff_ready IN (0, 1)),
  principal TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS blueprint_checks_screen ON blueprint_checks(blueprint_id, screen_route, repository, created_at DESC);
CREATE INDEX IF NOT EXISTS blueprint_checks_recent ON blueprint_checks(blueprint_id, created_at DESC, id DESC);
CREATE TABLE IF NOT EXISTS blueprint_check_images (
  check_id TEXT NOT NULL REFERENCES blueprint_checks(id) ON DELETE CASCADE,
  image_id TEXT NOT NULL, asset_id TEXT NOT NULL REFERENCES blueprint_assets(id) ON DELETE RESTRICT,
  label TEXT NOT NULL, viewport_width INTEGER NOT NULL, viewport_height INTEGER NOT NULL, position INTEGER NOT NULL,
  PRIMARY KEY (check_id, image_id)
);
-- Per-point results; point text and method are copied so a check stays readable after the blueprint changes.
CREATE TABLE IF NOT EXISTS blueprint_check_results (
  check_id TEXT NOT NULL REFERENCES blueprint_checks(id) ON DELETE CASCADE,
  point_id TEXT NOT NULL, position INTEGER NOT NULL,
  point_text TEXT NOT NULL,
  method TEXT NOT NULL CHECK (method IN ('screenshot', 'interaction', 'phone', 'wording')),
  required INTEGER NOT NULL CHECK (required IN (0, 1)),
  outcome TEXT NOT NULL CHECK (outcome IN ('pass', 'fail', 'unverified')),
  now_text TEXT, should_text TEXT, reason TEXT, image_id TEXT,
  region_json TEXT CHECK (region_json IS NULL OR json_valid(region_json)),
  PRIMARY KEY (check_id, point_id)
);
