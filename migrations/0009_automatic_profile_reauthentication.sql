ALTER TABLE auth_profiles ADD COLUMN automatic_reauth_credentials TEXT;
ALTER TABLE auth_profiles ADD COLUMN automatic_reauth_origins TEXT NOT NULL DEFAULT '[]';
ALTER TABLE auth_profiles ADD COLUMN reauth_failure_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE auth_profiles ADD COLUMN reauth_blocked_until TEXT;
