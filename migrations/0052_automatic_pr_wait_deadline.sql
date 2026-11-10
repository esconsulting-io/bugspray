-- When the current wait for a plan or qualified preview began. Unlike updated_at, it is not bumped
-- by every reconcile pass, so a wait that never resolves reaches a bounded, non-green deadline.
ALTER TABLE automatic_pr_work ADD COLUMN waiting_since TEXT;
-- Existing waits get a full deadline from their latest pass rather than failing on deploy.
UPDATE automatic_pr_work SET waiting_since=updated_at WHERE state IN ('waiting_plan','waiting_preview');
