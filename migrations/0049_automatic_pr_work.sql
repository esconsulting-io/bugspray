-- One durable orchestration record per policy and candidate. Existing CI ledger owns dispatch.
CREATE TABLE IF NOT EXISTS automatic_pr_work (
  product_id TEXT NOT NULL, workspace_id TEXT NOT NULL, repository TEXT NOT NULL,
  pull_request_number INTEGER NOT NULL, candidate_commit TEXT NOT NULL, policy_digest TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'waiting_plan' CHECK(state IN ('waiting_plan','waiting_preview','dispatching','collecting','passed','failed','blocked','superseded')), plan_id TEXT, request_id TEXT,
  planning_claim TEXT, planning_started_at TEXT, lease_token TEXT, lease_expires_at TEXT,
  reason TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  PRIMARY KEY(workspace_id,repository,product_id,pull_request_number,candidate_commit,policy_digest)
);
CREATE INDEX IF NOT EXISTS automatic_pr_pending ON automatic_pr_work(state,updated_at);
