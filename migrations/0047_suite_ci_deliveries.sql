CREATE TABLE IF NOT EXISTS suite_ci_deliveries (
  workspace_id TEXT NOT NULL,
  repository TEXT NOT NULL,
  product_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  pull_request_number INTEGER NOT NULL,
  plan_id TEXT NOT NULL,
  attempt INTEGER NOT NULL CHECK (attempt BETWEEN 1 AND 3),
  request_json TEXT NOT NULL,
  claim_token TEXT NOT NULL,
  delivery_status TEXT NOT NULL CHECK (delivery_status IN ('reserved','delivered','delivery_unknown','blocked','superseded')),
  blockers_json TEXT NOT NULL DEFAULT '[]',
  receipt_digest TEXT,
  receipt_json TEXT,
  receipt_claim TEXT,
  summary_digest TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY(workspace_id,repository,product_id,request_id),
  UNIQUE(workspace_id,repository,product_id,pull_request_number,plan_id,attempt)
);
CREATE INDEX IF NOT EXISTS suite_ci_delivery_history ON suite_ci_deliveries
  (workspace_id,repository,product_id,pull_request_number,created_at DESC,request_id);
