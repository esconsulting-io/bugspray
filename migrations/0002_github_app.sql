ALTER TABLE settings ADD COLUMN github_installation_id INTEGER;
ALTER TABLE settings ADD COLUMN github_account TEXT NOT NULL DEFAULT '';
ALTER TABLE settings ADD COLUMN github_repository_id INTEGER;
ALTER TABLE settings ADD COLUMN github_setup_state_hash TEXT;
ALTER TABLE settings ADD COLUMN github_setup_state_expires_at INTEGER;

UPDATE settings SET github_token = NULL;
