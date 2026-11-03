ALTER TABLE catalog_video_uploads ADD COLUMN transfer_kind TEXT NOT NULL DEFAULT 'inline' CHECK (transfer_kind IN ('inline','multipart'));
ALTER TABLE catalog_video_uploads ADD COLUMN active_attempt_id TEXT;
ALTER TABLE catalog_video_upload_parts ADD COLUMN content_hash TEXT;
CREATE TABLE catalog_video_upload_attempts (
  id TEXT PRIMARY KEY, upload_id TEXT NOT NULL REFERENCES catalog_video_uploads(id) ON DELETE RESTRICT,
  storage_key TEXT NOT NULL, multipart_id TEXT, state TEXT NOT NULL CHECK (state IN ('initializing','active','orphaned')),
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX catalog_video_upload_attempts_owner ON catalog_video_upload_attempts(upload_id, created_at);
