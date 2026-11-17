-- One "Bugspray / AI review" outcome per pull request head (apps/server/src/ai-review-store.ts).
-- status: reviewed (the model answered and its findings were validated), not_reviewed (nothing was sent
-- to a model, e.g. the diff was empty after noise stripping, incomplete or over budget) or failed (the
-- provider call or its output was rejected). findings_json holds already-validated findings only.
-- Repository is the lowercased GitHub full name; the per-tenant daily cap counts rows by created_at.
-- IF NOT EXISTS: the local SQLite server applies this file at every start.
CREATE TABLE IF NOT EXISTS ai_reviews (
  repository TEXT NOT NULL CHECK (repository = lower(repository) AND repository LIKE '_%/_%'),
  pull_request_number INTEGER NOT NULL CHECK (pull_request_number > 0),
  head_sha TEXT NOT NULL CHECK (length(head_sha) = 40),
  status TEXT NOT NULL CHECK (status IN ('reviewed', 'not_reviewed', 'failed')),
  reason TEXT,
  verdict TEXT CHECK (verdict IS NULL OR verdict IN ('no_concerns', 'concerns', 'critical')),
  summary TEXT,
  findings_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(findings_json)),
  provider TEXT,
  model TEXT,
  tier TEXT CHECK (tier IS NULL OR tier IN ('small', 'large')),
  prompt_tokens INTEGER CHECK (prompt_tokens IS NULL OR prompt_tokens >= 0),
  completion_tokens INTEGER CHECK (completion_tokens IS NULL OR completion_tokens >= 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (repository, pull_request_number, head_sha)
);
CREATE INDEX IF NOT EXISTS ai_reviews_by_created ON ai_reviews (created_at);
