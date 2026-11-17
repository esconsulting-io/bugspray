-- Per-repository "Bugspray / AI review" settings, kept on the merge risk settings row they are saved
-- with: { mode, link, smallModel?, largeModel? } as validated by apps/shared/merge-risk-settings.ts.
-- Null (every row saved before this column) means DEFAULT_AI_REVIEW_SETTINGS.
-- Not re-runnable: the local SQLite server adds the column with ensureColumn instead of this file.
ALTER TABLE merge_risk_settings ADD COLUMN ai_review TEXT CHECK (ai_review IS NULL OR json_valid(ai_review));
