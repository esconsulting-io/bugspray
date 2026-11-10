# Leaving a migration compatibility exception

A tenant with an active `passwordAuth`, `directIntegrations` or `legacyRunnerCallbacks` exception is excluded from ordinary release batches (`scripts/tenant-policy.ts`). It can only ship through a single-tenant `--migration-only` release with a current written review per exception. This guide covers the evidence needed to remove an exception and the order of the change.

## Readiness check

```sh
export BUGSPRAY_OPERATIONS_DIR=/absolute/path/to/infrastructure/bugspray
pnpm tenant:exit-readiness -- <tenant-id> [--legacy-cutover <UTC ISO timestamp>]
```

The command is read-only. It renders the tenant's Wrangler config with the normal renderer, then makes two kinds of provider call:

- `wrangler d1 execute DB --remote --json --command "SELECT ..."` against the rendered config. Every statement passes a single-SELECT guard in code before it reaches Wrangler.
- `wrangler secret list --format json`, which returns secret names only.

It never changes a manifest, secret or row, and it needs an operator's authenticated Cloudflare access. It evaluates only the exceptions that release policy treats as active, which includes `humanAccess.mode: password` and `integrationBroker.mode: direct` even when the flags are cleared. For each one it prints PASS, FAIL or UNKNOWN with its evidence, followed by what it cannot prove. It exits non-zero unless every active exception passes. A PASS is evidence for a reviewed configuration change. It is not a release approval or a migration review.

The decision logic and SQL are covered offline by `scripts/tenant-exit-readiness-self-check.ts`. That check runs every query against the real migrated schema with fixture rows and asserts the exact Wrangler arguments. The command has not yet run against a live tenant database.

### `legacyRunnerCallbacks`

`BUGSPRAY_ACCEPT_LEGACY_RUNNER_CALLBACKS=1` does two things. The queue consumer accepts runner messages without `tenantId`, and runner callbacks are accepted without `X-Bugspray-Tenant`. Current releases always send both. Runner tokens are random values stored only as `token_hash`, so no column records which format created a job.

What the check proves: it lists every `runner_jobs` and `discovery_sessions` row that is unfinished (`status != 'finished'`, which covers `queued`, `starting` and `running`) or still has an unexpired `token_expires_at`. Two code facts make both conditions necessary:

- Callback verification checks the token hash and expiry but not the job status, so a finished job's token keeps working until it expires.
- Capacity and claim deferral re-send the original message body, so a legacy message can loop while its row is unfinished.

The check also fails if a Worker secret named `BUGSPRAY_ACCEPT_LEGACY_RUNNER_CALLBACKS` exists, because a secret would keep compatibility on after the manifest var is removed.

The results are read like this:

- **PASS:** no such rows exist. No runner token of any format can authenticate a callback or queue delivery.
- **FAIL:** a row in flight predates `--legacy-cutover`.
- **UNKNOWN:** rows are in flight and no cutover was given, or the cutover is younger than the drain window.

Windows: a runner token lives `RUNNER_TOKEN_TTL_SECONDS` (15 minutes) after its latest callback or deferral, and the five-minute cleanup cron then finishes the job. Discovery sessions are bounded by their 2-hour hard expiry. Active jobs refresh their tokens, so the check reads live rows instead of relying on the window alone. The drain window used for the cutover is 2 hours 5 minutes.

What it cannot prove (human judgement):

- The deployed var value. It is a plain var, so check the rendered config of the release that removes it. That release's `vars` must not contain `BUGSPRAY_ACCEPT_LEGACY_RUNNER_CALLBACKS`.
- The correctness of `--legacy-cutover`. It must be the reviewed time the tenant first ran a release that sends tenant-scoped runner messages.
- Queue contents. They are not readable, but a delivery for a finished job is acknowledged without running.
- Work queued after the check. Run the check immediately before the release.

### `directIntegrations`

In this code, "direct" means the tenant Worker holds its own provider app credentials and completes OAuth itself. "Brokered" means the `INTEGRATION_BROKER` binding plus `BUGSPRAY_BROKER_TOKEN`, with provider callbacks verified by the broker's signature.

What the check proves:

- **Manifest:** `integrationBroker.mode` is `broker`.
- **Secret names:** none of the direct-only tenant secrets are set. These are `BUGSPRAY_GITHUB_APP_ID`, `BUGSPRAY_GITHUB_APP_SLUG`, `BUGSPRAY_GITHUB_APP_PRIVATE_KEY`, `BUGSPRAY_SLACK_CLIENT_ID`, `BUGSPRAY_SLACK_CLIENT_SECRET`, `BUGSPRAY_SLACK_SIGNING_SECRET` (it serves the direct Slack actions route), `BUGSPRAY_LINEAR_CLIENT_ID` and `BUGSPRAY_LINEAR_CLIENT_SECRET`. `BUGSPRAY_BROKER_TOKEN` must be set. `BUGSPRAY_GITHUB_WEBHOOK_SECRET` is not a direct indicator, because the broker forwards signed deliveries and the tenant still verifies them.
- **Connection provenance:** `settings` shows which providers are connected. Credential columns are reduced to booleans inside D1. For each connected provider, the latest `CONNECT_*` audit event decides the path:
  - an actor of `github:`, `slack:` or `linear:` means a direct OAuth callback, which is a FAIL;
  - any other actor means a broker callback, which is a PASS.

  A connected GitHub installation with no audit record passes if the broker manifest's `githubWebhook` routes that installation to this tenant. Any other connection without a later connect audit is UNKNOWN. Connect auditing began in July 2026, so older connections have no record.

What it cannot prove (human judgement):

- The broker's own tenant registration and installation routing, which live in the broker database.
- For UNKNOWN connections, that older Slack and Linear tokens were issued by the broker's OAuth apps. Otherwise broker-side refresh and Slack actions fail. Reconnecting through the broker resolves both.
- That the GitHub App webhook URL points at the broker.
- A post-release smoke test of each provider.

### `passwordAuth`

What the check proves:

- the manifest no longer selects `humanAccess.mode: password`;
- `BUGSPRAY_ADMIN_PASSWORD` is not set;
- at least one owner membership exists;
- no unexpired MCP OAuth access or refresh token belongs to the `password-admin:` actor.

What it cannot prove: that Cloudflare Access enforces every tenant route. The release verifier checks live Access claims.

## Exit sequence

1. **Run the check.** Run `pnpm tenant:exit-readiness -- <id>` close to the planned release. Resolve each FAIL. Treat each UNKNOWN as a decision a named owner records in the infrastructure PR; never paper over it with a fabricated review. Repeat until the check passes or the remaining UNKNOWNs are explicitly accepted.
2. **Open the infrastructure PR.** Turn the exception off: set `acceptLegacyRunnerCallbacks: false` and/or `migrationExceptions.<key>: false`, and remove the stale `migrationReviews` entries. Validate the change with `pnpm tenant:config -- <id>` and `pnpm exec tsx scripts/tenant.ts release-check <id> [--migration-only]`. Diff the rendered `vars` against the current config. Removing the legacy flag must drop only `BUGSPRAY_ACCEPT_LEGACY_RUNNER_CALLBACKS`. Releases deploy the rendered vars without `--keep-vars`, so the deploy removes the live var.
3. **Release that change** as a single-tenant migration-only release. Release policy allows `--migration-only` only while `releasePolicy.status` is `migration-only`, so keep that status in this step's PR. Its `reason` and `exitCriteria` should say it is the compatibility-off verification release. No exception reviews are needed once no exception is active.
4. **Verify.** Run `tenant:verify`, run a runner job end to end, re-run the readiness check, and smoke-test the brokered providers.
5. **Set ready.** In a second PR, set `releasePolicy` to `{ "status": "ready" }`. Removing it also works, because a policy-less tenant without exceptions is eligible. The tenant then joins ordinary batches.

If steps 2 and 5 are combined in one PR, the tenant passes only the ordinary release check and fails `--migration-only`. The first compatibility-off deploy then goes out in an ordinary batch with canary verification, not as an isolated migration-only release. Choose that only deliberately.

To roll back, restore the flag together with a genuine current review, and release through the migration-only path.
