-- The preview deployment the pull request quality gate replays against, as a template the gate
-- renders per pull request -- `https://pr-{number}.next.example.com` with `{number}` substituted.
--
-- Nullable with no default, because there is no template that is right for every deployment and a
-- guessed one would point the gate's authenticated browser at a host nobody chose. A deployment
-- that has not configured one has no preview to replay against, and the gate concludes neutral.
ALTER TABLE settings ADD COLUMN pr_preview_url_template TEXT;
