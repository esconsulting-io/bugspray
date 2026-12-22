-- Check passes on blueprint checks (apps/shared/check-passes.ts): a check grades only the passes it was asked for
-- (shape, phone, keyboard, micro) for the settings the page is used in (desk, phone, wall). A point in another pass is
-- stored as deferred, and a phone point on a page not used on phones as not_applicable.
-- passes_json, settings_json and deferred_point_ids_json are JSON arrays; shape_ready and ship_ready are the readiness
-- flags beside handoff_ready. All are null, and the counts 0, for checks stored before this migration: those ran every
-- pass for desk and phone, and their readiness is handoff_ready. The previous release keeps inserting rows without the
-- new columns, which the same defaults cover.
-- Not re-runnable: the local SQLite server applies it in initializeBlueprints, skipping what is already there.
ALTER TABLE blueprint_checks ADD COLUMN passes_json TEXT CHECK (passes_json IS NULL OR json_valid(passes_json));
ALTER TABLE blueprint_checks ADD COLUMN settings_json TEXT CHECK (settings_json IS NULL OR json_valid(settings_json));
ALTER TABLE blueprint_checks ADD COLUMN deferred_point_ids_json TEXT CHECK (deferred_point_ids_json IS NULL OR json_valid(deferred_point_ids_json));
ALTER TABLE blueprint_checks ADD COLUMN deferred_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE blueprint_checks ADD COLUMN not_applicable_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE blueprint_checks ADD COLUMN shape_ready INTEGER CHECK (shape_ready IS NULL OR shape_ready IN (0, 1));
ALTER TABLE blueprint_checks ADD COLUMN ship_ready INTEGER CHECK (ship_ready IS NULL OR ship_ready IN (0, 1));
-- SQLite requires a rebuild to extend the outcome CHECK. point_pass is the point's pass (null for results stored before
-- this migration). The new outcomes are a superset, so the previous release's inserts still satisfy it.
ALTER TABLE blueprint_check_results RENAME TO blueprint_check_results_before_passes;
CREATE TABLE blueprint_check_results (
  check_id TEXT NOT NULL REFERENCES blueprint_checks(id) ON DELETE CASCADE,
  point_id TEXT NOT NULL, position INTEGER NOT NULL,
  point_text TEXT NOT NULL,
  method TEXT NOT NULL CHECK (method IN ('screenshot', 'interaction', 'phone', 'wording')),
  required INTEGER NOT NULL CHECK (required IN (0, 1)),
  outcome TEXT NOT NULL CHECK (outcome IN ('pass', 'fail', 'unverified', 'deferred', 'not_applicable')),
  now_text TEXT, should_text TEXT, reason TEXT, image_id TEXT,
  region_json TEXT CHECK (region_json IS NULL OR json_valid(region_json)),
  point_pass TEXT CHECK (point_pass IS NULL OR point_pass IN ('shape', 'phone', 'keyboard', 'micro')),
  PRIMARY KEY (check_id, point_id)
);
INSERT INTO blueprint_check_results (check_id, point_id, position, point_text, method, required, outcome, now_text, should_text, reason, image_id, region_json)
SELECT check_id, point_id, position, point_text, method, required, outcome, now_text, should_text, reason, image_id, region_json
FROM blueprint_check_results_before_passes;
DROP TABLE blueprint_check_results_before_passes;
