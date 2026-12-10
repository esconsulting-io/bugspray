-- Discovery browsers own their refreshed state; they never replace the profile's saved session.
ALTER TABLE discovery_sessions ADD COLUMN auth_state_object_key TEXT;
ALTER TABLE discovery_sessions ADD COLUMN auth_state_version INTEGER NOT NULL DEFAULT 0;

-- Serialize only browser initialization/sign-in, rather than an entire interactive QA run.
CREATE TABLE auth_profile_context_leases (
  auth_profile_id TEXT PRIMARY KEY REFERENCES auth_profiles(id) ON DELETE CASCADE,
  discovery_session_id TEXT NOT NULL REFERENCES discovery_sessions(id) ON DELETE CASCADE,
  fence_token TEXT NOT NULL UNIQUE,
  session_state_version INTEGER NOT NULL,
  expires_at TEXT NOT NULL
);
