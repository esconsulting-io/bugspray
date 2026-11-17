-- One in-flight "Bugspray / AI review" per pull request head (apps/server/src/ai-review-store.ts claim):
-- a duplicate queue delivery for a head another consumer is reviewing does not call the model again.
-- A claim older than the review's own time limit is stale and may be taken over; a failed review
-- releases its claim so the retry can take it. Rows are pruned after a day.
-- IF NOT EXISTS: the local SQLite server applies this file at every start.
CREATE TABLE IF NOT EXISTS ai_review_claims (
  repository TEXT NOT NULL CHECK (repository = lower(repository) AND repository LIKE '_%/_%'),
  pull_request_number INTEGER NOT NULL CHECK (pull_request_number > 0),
  head_sha TEXT NOT NULL CHECK (length(head_sha) = 40),
  claim TEXT NOT NULL,
  claimed_at TEXT NOT NULL,
  PRIMARY KEY (repository, pull_request_number, head_sha)
);
CREATE INDEX IF NOT EXISTS ai_review_claims_by_claimed ON ai_review_claims (claimed_at);
