-- Repositories whose project link (.bugspray/ui-review.json) named a UI review project in select_ui_rules or review_ui.
-- repository is owner/name, lowercased. Recorded directly, not through catalog_mutations: the tools carry no request ID
-- and read-only callers still record. Each project keeps only its most recently seen repositories (pruned on write).
CREATE TABLE IF NOT EXISTS ui_review_project_repositories (
  project_id TEXT NOT NULL REFERENCES ui_review_projects(id) ON DELETE CASCADE,
  repository TEXT NOT NULL, last_seen_at TEXT NOT NULL,
  PRIMARY KEY (project_id, repository)
);
