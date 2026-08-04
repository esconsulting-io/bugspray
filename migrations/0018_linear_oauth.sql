ALTER TABLE settings ADD COLUMN linear_oauth_tokens TEXT;
ALTER TABLE settings ADD COLUMN linear_workspace_id TEXT NOT NULL DEFAULT '';
ALTER TABLE settings ADD COLUMN linear_workspace_name TEXT NOT NULL DEFAULT '';
ALTER TABLE settings ADD COLUMN linear_app_user_id TEXT NOT NULL DEFAULT '';
ALTER TABLE settings ADD COLUMN linear_team_name TEXT NOT NULL DEFAULT '';
ALTER TABLE settings ADD COLUMN linear_setup_state_hash TEXT;
ALTER TABLE settings ADD COLUMN linear_setup_state_expires_at INTEGER;

UPDATE settings SET linear_api_key = NULL;
