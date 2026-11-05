-- Preserve every delivery/receipt while allowing a new immutable environment request
-- for the same plan/attempt only under trusted standing-request/v2 admission.
-- Legacy and manual admission retain the original plan/attempt ceiling.
CREATE TABLE suite_ci_deliveries_by_request (
  workspace_id TEXT NOT NULL, repository TEXT NOT NULL, product_id TEXT NOT NULL,
  admission_version TEXT NOT NULL DEFAULT 'plan-attempt/v1' CHECK(admission_version IN ('plan-attempt/v1','standing-request/v2')),
  request_id TEXT NOT NULL, plan_id TEXT NOT NULL, pull_request_number INTEGER NOT NULL,
  attempt INTEGER NOT NULL CHECK(attempt BETWEEN 1 AND 3), request_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  delivery_status TEXT NOT NULL CHECK(delivery_status IN ('reserved','delivered','delivery_unknown','blocked','superseded')),
  blockers_json TEXT NOT NULL DEFAULT '[]', claim_token TEXT NOT NULL,
  receipt_claim TEXT, receipt_digest TEXT, summary_digest TEXT, receipt_json TEXT,
  PRIMARY KEY(workspace_id,repository,product_id,request_id)
);
INSERT INTO suite_ci_deliveries_by_request
  (workspace_id,repository,product_id,request_id,pull_request_number,plan_id,attempt,request_json,claim_token,delivery_status,blockers_json,receipt_digest,receipt_json,receipt_claim,summary_digest,created_at,admission_version)
SELECT workspace_id,repository,product_id,request_id,pull_request_number,plan_id,attempt,request_json,claim_token,delivery_status,blockers_json,receipt_digest,receipt_json,receipt_claim,summary_digest,created_at,'plan-attempt/v1' FROM suite_ci_deliveries;
DROP TABLE suite_ci_deliveries;
ALTER TABLE suite_ci_deliveries_by_request RENAME TO suite_ci_deliveries;
CREATE UNIQUE INDEX suite_ci_plan_attempt_v1 ON suite_ci_deliveries(workspace_id,repository,product_id,pull_request_number,plan_id,attempt) WHERE admission_version='plan-attempt/v1';
CREATE INDEX suite_ci_delivery_history ON suite_ci_deliveries(workspace_id,repository,product_id,pull_request_number,created_at DESC,request_id);
CREATE TABLE automatic_pr_requests (
  request_id TEXT NOT NULL,
  product_id TEXT NOT NULL, workspace_id TEXT NOT NULL, repository TEXT NOT NULL,
  pull_request_number INTEGER NOT NULL, candidate_commit TEXT NOT NULL, policy_digest TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY(workspace_id,repository,product_id,request_id)
);
INSERT INTO automatic_pr_requests (workspace_id,repository,product_id,pull_request_number,candidate_commit,policy_digest,request_id,created_at) SELECT workspace_id,repository,product_id,pull_request_number,candidate_commit,policy_digest,request_id,created_at FROM automatic_pr_work WHERE request_id IS NOT NULL;
CREATE TABLE automatic_pr_discovery (
  workspace_id TEXT NOT NULL, repository TEXT NOT NULL, product_id TEXT NOT NULL, policy_digest TEXT NOT NULL,
  next_page INTEGER NOT NULL DEFAULT 1, cycle_completed_at TEXT,
  PRIMARY KEY(workspace_id,repository,product_id,policy_digest)
);
