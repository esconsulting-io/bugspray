-- The rule's plain-English explanation (the optional rule `explanation` field) as it was when the trace considered
-- the rule, kept beside summary so the trace page reads the same text the rule had then. Null for rules without one
-- and for every rule traced before this column; pages fall back to summary.
-- Not re-runnable: the local SQLite server adds the column in initializeDesignRules instead of this file.
ALTER TABLE ui_rule_trace_rules ADD COLUMN rule_explanation TEXT;
