-- Rule traces: why select_ui_rules recommended (or skipped) each design rule for a screen, and what review_ui did next.
-- One database per workspace. Rows hold IDs, verdicts, short reasons and file/line references only: never localhost
-- URLs, screenshots or the text sent to Clef. rule_set_key is the rule set ID, or the manifest identity (owner/repo:path)
-- for a rule from a submitted or GitHub manifest with no workspace set, so a duplicated rule ID hidden by an earlier
-- set keeps its own row. Event sequence is computed inside the INSERT (COALESCE(MAX(sequence), 0) + 1) so concurrent
-- review_ui calls on one trace never collide.
CREATE TABLE IF NOT EXISTS ui_rule_traces (
  id TEXT PRIMARY KEY, project TEXT NOT NULL,
  -- origin: 'select' (select_ui_rules) or 'review' (a review_ui call that brought no traceId).
  origin TEXT NOT NULL CHECK (origin IN ('select', 'review')),
  screen_name TEXT, screen_file TEXT,
  change_json TEXT NOT NULL CHECK (json_valid(change_json)),
  changed_file_count INTEGER NOT NULL, considered_count INTEGER NOT NULL,
  recommended_count INTEGER NOT NULL, failed_count INTEGER NOT NULL DEFAULT 0,
  principal TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ui_rule_traces_recent ON ui_rule_traces(created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS ui_rule_traces_screen ON ui_rule_traces(screen_name, created_at DESC);
CREATE INDEX IF NOT EXISTS ui_rule_traces_project ON ui_rule_traces(project, created_at DESC);
-- Every rule considered for the trace. explanation_json is the RuleExplanation (conditions checked, match evidence).
-- rule_source is the manifest identity (owner/repo:path or rule-set:name), kept for rules that also carry a rule set.
CREATE TABLE IF NOT EXISTS ui_rule_trace_rules (
  trace_id TEXT NOT NULL REFERENCES ui_rule_traces(id) ON DELETE CASCADE,
  rule_id TEXT NOT NULL, rule_set_key TEXT NOT NULL, rule_set_name TEXT, rule_source TEXT NOT NULL, revision_id TEXT,
  position INTEGER NOT NULL, enforcement TEXT NOT NULL, priority TEXT NOT NULL, summary TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('recommended', 'explicit', 'no_match', 'duplicate')),
  explanation_json TEXT NOT NULL CHECK (json_valid(explanation_json)),
  verdict TEXT CHECK (verdict IS NULL OR verdict IN ('pass', 'fail', 'unverified', 'not_applicable')),
  created_at TEXT NOT NULL,
  PRIMARY KEY (trace_id, rule_id, rule_set_key)
);
CREATE INDEX IF NOT EXISTS ui_rule_trace_rules_rule ON ui_rule_trace_rules(rule_id, rule_set_key, created_at DESC);
-- Per-rule timeline: recommended, evidence, verdict, delegated. data_json is the matching UiRuleTraceEvent payload.
CREATE TABLE IF NOT EXISTS ui_rule_trace_events (
  id TEXT PRIMARY KEY, trace_id TEXT NOT NULL REFERENCES ui_rule_traces(id) ON DELETE CASCADE,
  rule_id TEXT NOT NULL, rule_set_key TEXT NOT NULL, sequence INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('recommended', 'evidence', 'verdict', 'delegated')),
  data_json TEXT NOT NULL CHECK (json_valid(data_json)), at TEXT NOT NULL,
  UNIQUE (trace_id, sequence)
);
CREATE INDEX IF NOT EXISTS ui_rule_trace_events_rule ON ui_rule_trace_events(trace_id, rule_id, rule_set_key, sequence);
