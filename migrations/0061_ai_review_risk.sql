-- The "Bugspray / AI review" 0-100 risk score and its one-line reason (apps/server/src/ai-review.ts
-- aiReviewRisk). Null on rows recorded before this column and on not_reviewed or failed outcomes.
-- Not re-runnable: the local SQLite server adds the columns with ensureColumn instead of this file.
ALTER TABLE ai_reviews ADD COLUMN risk INTEGER CHECK (risk IS NULL OR (risk BETWEEN 0 AND 100));
ALTER TABLE ai_reviews ADD COLUMN risk_reason TEXT;
