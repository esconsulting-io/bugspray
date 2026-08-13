-- Allowlists a per-session application origin override for discovery sessions.
-- The default empty pattern list means no existing profile can be overridden.
ALTER TABLE auth_profiles ADD COLUMN preview_origin_patterns TEXT NOT NULL DEFAULT '[]';
ALTER TABLE discovery_sessions ADD COLUMN application_origin TEXT;
