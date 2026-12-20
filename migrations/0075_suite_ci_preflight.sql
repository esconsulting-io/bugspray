-- SQLite requires a rebuild to extend the delivery_status CHECK. Name every
-- copied field so historical CI evidence and both admission modes survive.
ALTER TABLE suite_ci_deliveries RENAME TO suite_ci_before_preflight;
CREATE TABLE suite_ci_deliveries (
  request_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  repository TEXT NOT NULL,
  product_id TEXT NOT NULL,
  request_json TEXT NOT NULL,
  pull_request_number INTEGER NOT NULL,
  plan_id TEXT NOT NULL,
  admission_version TEXT NOT NULL DEFAULT 'plan-attempt/v1'
    CHECK (admission_version IN ('plan-attempt/v1','standing-request/v2')),
  attempt INTEGER NOT NULL CHECK (attempt BETWEEN 1 AND 3),
  created_at TEXT NOT NULL,
  claim_token TEXT NOT NULL,
  delivery_status TEXT NOT NULL CHECK (delivery_status IN (
    'reserved','delivered','delivery_unknown','blocked','superseded','satisfied_by_receipt'
  )),
  blockers_json TEXT NOT NULL DEFAULT '[]',
  preflight_json TEXT,
  receipt_json TEXT,
  receipt_claim TEXT,
  receipt_digest TEXT,
  summary_digest TEXT,
  CHECK ((delivery_status='satisfied_by_receipt') = (preflight_json IS NOT NULL)),
  CHECK (preflight_json IS NULL OR (receipt_json IS NULL AND receipt_digest IS NULL AND receipt_claim IS NULL AND summary_digest IS NULL)),
  PRIMARY KEY (workspace_id,repository,product_id,request_id)
);
INSERT INTO suite_ci_deliveries (
  workspace_id, repository, product_id, request_id, request_json, pull_request_number, plan_id,
  admission_version, attempt, created_at, claim_token, delivery_status, blockers_json,
  receipt_json, receipt_claim, receipt_digest, summary_digest
)
SELECT workspace_id, repository, product_id, request_id, request_json, pull_request_number, plan_id,
       admission_version, attempt, created_at, claim_token, delivery_status, blockers_json,
       receipt_json, receipt_claim, receipt_digest, summary_digest
FROM suite_ci_before_preflight;
DROP TABLE suite_ci_before_preflight;
CREATE INDEX suite_ci_delivery_history ON suite_ci_deliveries
  (workspace_id,repository,product_id,pull_request_number,created_at DESC,request_id);
CREATE UNIQUE INDEX suite_ci_plan_attempt_v1 ON suite_ci_deliveries
  (workspace_id,repository,product_id,pull_request_number,plan_id,attempt)
  WHERE admission_version='plan-attempt/v1';
