ALTER TABLE settings ADD COLUMN auto_launch_cursor_agents INTEGER NOT NULL DEFAULT 0;

ALTER TABLE findings ADD COLUMN cursor_agent_id TEXT;
ALTER TABLE findings ADD COLUMN cursor_agent_url TEXT;
ALTER TABLE findings ADD COLUMN cursor_agent_error TEXT;
