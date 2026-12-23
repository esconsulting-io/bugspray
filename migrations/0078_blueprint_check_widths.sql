-- Desktop-only blueprint checks (apps/shared/blueprints.ts checkWidths). A check sent with widths "desktop" scopes its
-- phone points out: they are stored with the outcome 'out-of-scope' and counted in out_of_scope_count. The widths
-- themselves live in blueprint_checks.evidence_json ({ widths? }), so a re-check grades with the same scope.
-- Compatible with the previous release: existing checks keep a count of 0, its inserts omit the new column and its
-- outcomes are still allowed. SQLite needs a rebuild to widen the outcome CHECK; nothing references the results table.
-- Not re-runnable: the local SQLite server applies this file once, in initializeBlueprints.
-- The rebuilt table has to restate 0067's definition, so the duplicate-code check skips it (jscpd:ignore).
ALTER TABLE blueprint_checks ADD COLUMN out_of_scope_count INTEGER NOT NULL DEFAULT 0;

-- jscpd:ignore-start
CREATE TABLE blueprint_check_results_scoped (
  check_id TEXT NOT NULL REFERENCES blueprint_checks(id) ON DELETE CASCADE,
  point_id TEXT NOT NULL, position INTEGER NOT NULL,
  point_text TEXT NOT NULL,
  method TEXT NOT NULL CHECK (method IN ('screenshot', 'interaction', 'phone', 'wording')),
  required INTEGER NOT NULL CHECK (required IN (0, 1)),
  outcome TEXT NOT NULL CHECK (outcome IN ('pass', 'fail', 'unverified', 'out-of-scope')),
  now_text TEXT, should_text TEXT, reason TEXT, image_id TEXT,
  region_json TEXT CHECK (region_json IS NULL OR json_valid(region_json)),
  PRIMARY KEY (check_id, point_id)
);
-- jscpd:ignore-end
INSERT INTO blueprint_check_results_scoped (check_id, point_id, position, point_text, method, required, outcome, now_text, should_text, reason, image_id, region_json)
SELECT check_id, point_id, position, point_text, method, required, outcome, now_text, should_text, reason, image_id, region_json
FROM blueprint_check_results;
DROP TABLE blueprint_check_results;
ALTER TABLE blueprint_check_results_scoped RENAME TO blueprint_check_results;
