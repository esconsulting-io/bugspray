CREATE TABLE finding_activity_with_severity (
  id TEXT PRIMARY KEY,
  finding_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('comment', 'status_changed', 'severity_changed', 'assignee_changed')),
  actor_type TEXT NOT NULL CHECK (actor_type IN ('user', 'service', 'system')),
  actor_name TEXT NOT NULL, actor_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  from_value TEXT, to_value TEXT, body TEXT,
  dedupe_key TEXT UNIQUE,
  FOREIGN KEY (finding_id) REFERENCES findings(id) ON DELETE CASCADE,
  CHECK (
    (kind = 'comment' AND body IS NOT NULL AND length(trim(body)) > 0 AND from_value IS NULL AND to_value IS NULL)
    OR (kind = 'status_changed' AND body IS NULL AND from_value IS NOT NULL AND to_value IS NOT NULL)
    OR (kind = 'severity_changed' AND body IS NULL AND from_value IS NOT NULL AND to_value IS NOT NULL)
    OR (kind = 'assignee_changed' AND body IS NULL AND (from_value IS NOT NULL OR to_value IS NOT NULL))
  )
);

INSERT INTO finding_activity_with_severity
  (id, finding_id, kind, actor_type, actor_id, actor_name, from_value, to_value, body, dedupe_key, created_at)
SELECT id, finding_id, kind, actor_type, actor_id, actor_name, from_value, to_value, body, dedupe_key, created_at
FROM finding_activity;

DROP TABLE finding_activity;
ALTER TABLE finding_activity_with_severity RENAME TO finding_activity;

CREATE INDEX finding_activity_finding_created_idx
ON finding_activity(finding_id, created_at DESC);
