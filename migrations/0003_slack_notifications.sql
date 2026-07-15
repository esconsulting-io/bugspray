ALTER TABLE settings ADD COLUMN slack_access_token TEXT;
ALTER TABLE settings ADD COLUMN slack_team_id TEXT NOT NULL DEFAULT '';
ALTER TABLE settings ADD COLUMN slack_team_name TEXT NOT NULL DEFAULT '';
ALTER TABLE settings ADD COLUMN slack_channel_id TEXT;
ALTER TABLE settings ADD COLUMN slack_channel_name TEXT NOT NULL DEFAULT '';
ALTER TABLE settings ADD COLUMN slack_setup_state_hash TEXT;
ALTER TABLE settings ADD COLUMN slack_setup_state_expires_at INTEGER;
