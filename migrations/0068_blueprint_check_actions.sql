-- Actions a reviewer takes on a blueprint check (apps/shared/blueprints.ts): sending it back to the agent with a note,
-- and re-checking the same screen against a different blueprint.
-- evidence_json holds the text and observations the agent sent ({ text?, observations? }), so a re-check grades the
-- same evidence; screenshots are re-read from blueprint_check_images. Null for checks stored before this column, which
-- re-check with only their screenshots.
-- returned_* is the latest "send back" note (a newer one replaces it). moved_to_check_id is the check that re-graded
-- this one against another blueprint; no foreign key, like blueprints.published_revision_id.
-- Not re-runnable: the local SQLite server adds the columns in initializeBlueprints instead of this file.
ALTER TABLE blueprint_checks ADD COLUMN evidence_json TEXT CHECK (evidence_json IS NULL OR json_valid(evidence_json));
ALTER TABLE blueprint_checks ADD COLUMN returned_note TEXT;
ALTER TABLE blueprint_checks ADD COLUMN returned_by TEXT;
ALTER TABLE blueprint_checks ADD COLUMN returned_at TEXT;
ALTER TABLE blueprint_checks ADD COLUMN moved_to_check_id TEXT;
