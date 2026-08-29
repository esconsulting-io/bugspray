CREATE TABLE finding_activity_with_severity (
  id TEXT PRIMARY KEY,
  finding_id TEXT NOT NULL REFERENCES findings(id) ON DELETE CASCADE,
  actor_id TEXT NOT NULL,
  actor_name TEXT NOT NULL,
  actor_type TEXT NOT NULL CHECK (actor_type IN ('system', 'service', 'user')),
  kind TEXT NOT NULL CHECK (kind IN ('assignee_changed', 'comment', 'severity_changed', 'status_changed')),
  body TEXT,
  from_value TEXT,
  to_value TEXT,
  dedupe_key TEXT UNIQUE,
  created_at TEXT NOT NULL,
  CHECK (
    CASE
      WHEN kind = 'comment' THEN body IS NOT NULL AND length(trim(body)) > 0 AND from_value IS NULL AND to_value IS NULL
      WHEN kind IN ('severity_changed', 'status_changed') THEN body IS NULL AND from_value IS NOT NULL AND to_value IS NOT NULL
      ELSE body IS NULL AND (from_value IS NOT NULL OR to_value IS NOT NULL)
    END
  )
);

INSERT INTO finding_activity_with_severity
  (id, finding_id, kind, actor_type, actor_id, actor_name, from_value, to_value, body, dedupe_key, created_at)
SELECT id, finding_id, kind, actor_type, actor_id, actor_name, from_value, to_value, body, dedupe_key, created_at
FROM finding_activity;

DROP TABLE finding_activity;
ALTER TABLE finding_activity_with_severity RENAME TO finding_activity;

CREATE INDEX finding_activity_finding_created_idx ON finding_activity(finding_id, created_at DESC);
