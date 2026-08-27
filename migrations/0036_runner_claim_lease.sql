-- Queue delivery is at least once, so `starting` needs to distinguish a live consumer from an
-- abandoned claim. A separate lease keeps that ownership deadline independent from
-- token_expires_at, which remains the runner callback deadline used by scheduled cleanup.

ALTER TABLE runner_jobs ADD COLUMN claim_expires_at TEXT;

ALTER TABLE discovery_sessions ADD COLUMN claim_expires_at TEXT;

-- Preserve in-flight work during deployment. Existing consumers used token_expires_at as their
-- only deadline, so it is the safest lease for rows already between queued and running.
UPDATE runner_jobs
SET claim_expires_at = token_expires_at
WHERE status = 'starting' AND claim_expires_at IS NULL;

UPDATE discovery_sessions
SET claim_expires_at = token_expires_at
WHERE status = 'starting' AND claim_expires_at IS NULL;
