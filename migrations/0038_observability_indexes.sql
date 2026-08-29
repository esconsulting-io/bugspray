CREATE INDEX repro_runs_outcome_finished_idx
  ON repro_runs(outcome, finished_at);

CREATE INDEX repro_runs_platform_retry_started_idx
  ON repro_runs(platform_retry, started_at);

CREATE INDEX repro_runs_runner_stuck_idx
  ON repro_runs(runner_status, COALESCE(runner_started_at, queued_at, started_at))
  WHERE runner_status IN ('queued', 'starting', 'running');

CREATE INDEX discovery_sessions_active_hard_expiry_idx
  ON discovery_sessions(hard_expires_at)
  WHERE status IN ('queued', 'starting', 'running');

CREATE INDEX discovery_sessions_active_idle_expiry_idx
  ON discovery_sessions(idle_expires_at)
  WHERE status IN ('queued', 'starting', 'running');

CREATE INDEX discovery_container_events_event_created_idx
  ON discovery_container_events(event, created_at);
