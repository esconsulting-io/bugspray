CREATE TABLE agent_feedback (
  id TEXT PRIMARY KEY,
  feedback TEXT NOT NULL,
  agent_name TEXT,
  source_run_id TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX agent_feedback_created_at_idx ON agent_feedback(created_at);
