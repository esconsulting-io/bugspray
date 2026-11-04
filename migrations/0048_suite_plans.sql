CREATE TABLE IF NOT EXISTS suite_plans (
  workspace_id TEXT NOT NULL,
  repository TEXT NOT NULL,
  product_id TEXT NOT NULL,
  pull_request_number INTEGER NOT NULL CHECK (pull_request_number > 0),
  plan_id TEXT NOT NULL CHECK (length(plan_id) = 64),
  candidate_commit TEXT NOT NULL,
  plan_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  record_token TEXT NOT NULL,
  PRIMARY KEY (workspace_id,repository,product_id,pull_request_number,plan_id)
);
CREATE INDEX IF NOT EXISTS suite_plans_candidate ON suite_plans
  (workspace_id,repository,product_id,pull_request_number,candidate_commit,created_at DESC,plan_id);
