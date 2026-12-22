-- The check passes a rule trace was selected for (apps/shared/check-passes.ts), a JSON array such as ["shape"], so
-- review_ui grades the same passes as the select_ui_rules call that started the trace. Null for traces recorded
-- before this column and by the previous release: those ran every pass. A deferred rule keeps its selection outcome;
-- the pass it waits for is in its explanation_json (deferredPass).
-- Not re-runnable: the local SQLite server adds the column in initializeDesignRules instead of this file.
ALTER TABLE ui_rule_traces ADD COLUMN passes_json TEXT CHECK (passes_json IS NULL OR json_valid(passes_json));
