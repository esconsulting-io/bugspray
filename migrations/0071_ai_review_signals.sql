-- The "Bugspray / AI review" risk signals (apps/server/src/ai-review.ts AiRiskSignal): what a change does that
-- its file names do not reveal, each anchored to a changed line. JSON array; null on rows recorded before this
-- column and on not_reviewed or failed outcomes.
-- Not re-runnable: the local SQLite server adds the column with ensureColumn instead of this file.
ALTER TABLE ai_reviews ADD COLUMN signals_json TEXT CHECK (signals_json IS NULL OR json_valid(signals_json));
