-- Workspace-owned design rule sets with append-only revisions, and the UI review projects that combine them.
-- One database per workspace, so no workspace column. Mutations are admitted through catalog_mutations (0043).
-- head_revision_id and last_export_revision_id point into design_rule_revisions without a foreign key,
-- because revisions also reference their set.
CREATE TABLE IF NOT EXISTS design_rule_sets (
  id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, owner TEXT NOT NULL, description TEXT,
  repository TEXT, repository_id INTEGER, path TEXT, branch TEXT,
  version INTEGER NOT NULL CHECK (version > 0), head_revision_id TEXT,
  last_export_revision_id TEXT, last_export_commit TEXT, last_export_blob_sha TEXT, last_export_branch TEXT,
  last_exported_at TEXT, last_export_author TEXT,
  author TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  CHECK ((repository IS NULL) = (repository_id IS NULL) AND (repository IS NULL) = (path IS NULL))
);
CREATE TABLE IF NOT EXISTS design_rule_revisions (
  id TEXT PRIMARY KEY, rule_set_id TEXT NOT NULL REFERENCES design_rule_sets(id) ON DELETE RESTRICT,
  sequence INTEGER NOT NULL CHECK (sequence > 0),
  operation TEXT NOT NULL CHECK (operation IN ('create', 'update', 'delete', 'restore', 'import')),
  restored_from TEXT, source_repository TEXT, source_path TEXT, source_commit TEXT,
  author TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE (rule_set_id, sequence)
);
-- Current rules. revision_id is the revision that last changed the rule.
CREATE TABLE IF NOT EXISTS design_rules (
  rule_set_id TEXT NOT NULL REFERENCES design_rule_sets(id) ON DELETE RESTRICT, rule_id TEXT NOT NULL,
  rule_json TEXT NOT NULL CHECK (json_valid(rule_json)),
  revision_id TEXT NOT NULL REFERENCES design_rule_revisions(id) ON DELETE RESTRICT,
  author TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (rule_set_id, rule_id)
);
-- rule_set_id and sequence are copied from the revision so "a rule as of a revision" is one indexed read.
CREATE TABLE IF NOT EXISTS design_rule_revision_changes (
  revision_id TEXT NOT NULL REFERENCES design_rule_revisions(id) ON DELETE RESTRICT,
  rule_set_id TEXT NOT NULL, sequence INTEGER NOT NULL, rule_id TEXT NOT NULL,
  before_json TEXT CHECK (before_json IS NULL OR json_valid(before_json)),
  after_json TEXT CHECK (after_json IS NULL OR json_valid(after_json)),
  diff_json TEXT NOT NULL CHECK (json_valid(diff_json)),
  PRIMARY KEY (revision_id, rule_id)
);
CREATE INDEX IF NOT EXISTS design_rule_revision_changes_rule ON design_rule_revision_changes(rule_set_id, rule_id, sequence DESC);
CREATE TABLE IF NOT EXISTS ui_review_projects (
  id TEXT PRIMARY KEY, key TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
  clef_min_confidence REAL CHECK (clef_min_confidence IS NULL OR (clef_min_confidence >= 0.5 AND clef_min_confidence <= 0.99)),
  version INTEGER NOT NULL CHECK (version > 0), author TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
-- Precedence order: position 0 wins a duplicated rule ID.
CREATE TABLE IF NOT EXISTS ui_review_project_rule_sets (
  project_id TEXT NOT NULL REFERENCES ui_review_projects(id) ON DELETE CASCADE,
  rule_set_id TEXT NOT NULL REFERENCES design_rule_sets(id) ON DELETE RESTRICT,
  position INTEGER NOT NULL CHECK (position >= 0),
  PRIMARY KEY (project_id, rule_set_id), UNIQUE (project_id, position)
);
CREATE INDEX IF NOT EXISTS ui_review_project_rule_sets_set ON ui_review_project_rule_sets(rule_set_id);
