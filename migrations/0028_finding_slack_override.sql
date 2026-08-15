ALTER TABLE findings ADD COLUMN notify_slack INTEGER CHECK (notify_slack IN (0, 1));
