-- When a gate run began holding its replays for the head commit's preview. Set once the route
-- impact is known and the preview is not yet serving that commit; cleared when the replays start.
ALTER TABLE pr_runs ADD COLUMN preview_wait_started_at TEXT;
