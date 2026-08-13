-- The advisory comment the gate keeps on the pull request.
--
-- There is one comment per pull request, edited in place on every re-trigger. Each re-trigger
-- opens a new pr_runs row for the new head commit, so the comment is looked up across the runs
-- of a pull request rather than on the run that happens to be current.
ALTER TABLE pr_runs ADD COLUMN comment_id INTEGER;
ALTER TABLE pr_runs ADD COLUMN comment_url TEXT;

CREATE INDEX pr_runs_comment_idx ON pr_runs(repository_id, pull_request_number, comment_id);
