# Automatic registered-suite orchestration

This additive path is disabled by default. It does not deploy, change branch protection, execute browser exploration, or reuse a human pilot approval.

A signed `opened`, `reopened`, `ready_for_review` or `synchronize` delivery schedules eligible same-repository, open, non-draft `SynclyUS/snc-spa` PRs to `main`. Current GitHub PR state and the connected installation are rechecked. Inventory imports retain their existing path. The existing queue wakes the coordinator independently of the frontend preview workflow; the existing scheduled maintenance reconciles waiting work and collects results.

`automatic_pr_work` owns scope/PR/head/policy identity, a bounded lease and a one-time planning reservation. Plans remain immutable in `suite_plans`. An interrupted model reservation recovers with deterministic fallback; it never resamples automatically. The existing CI delivery ledger owns dispatch idempotency and result correlation. An ambiguous dispatch remains reserved and is only collected, never resent. All three registered suites execute initially while the selected proposal is recorded separately. Smoke is mandatory. Backend compatibility evidence does not establish backend-change coverage.

## Reviewed activation contract

The deployment manifest's optional `suiteInventory.automaticPrEnabled` emits `BUGSPRAY_AUTOMATIC_PR_ENABLED=1`. `suiteInventory.hostedAiEnabled` emits `BUGSPRAY_SUITE_HOSTED_AI_ENABLED=1` and the `AI` binding. Both default false. The host uses the existing `@cf/meta/llama-3.3-70b-instruct-fp8-fast` adapter, one reserved call and its existing byte/token/deadline limits. Missing binding, disabled opt-in or model failure uses deterministic safe fallback. No laptop OAuth or new provider credential is involved.

Server and runner independently read `.bugspray/automatic-execution-policy.json` from reviewed frontend `main`. The disabled template is [automatic-execution-policy.v1.json](examples/automatic-execution-policy.v1.json). Enabling requires a reviewed expiry, exact dispatcher Bot identity, approved Search-capable API PR allowlist/default and fixed scope/inventory/fixture identity. The runner binds its actual checkout to current main; no self-referential runner commit is embedded in the policy.

Only an authenticated `pull_request_target` run of the trusted frontend publisher may emit the bounded `bugspray-preview-publication/bugspray-preview.json` artifact after confirmed activation. Its fields are `schemaVersion:1`, `candidate`, `pullRequestNumber`, `previewRunId`, `apiPr`. Server reads authenticated run/artifact metadata, observes canonical HTML bytes and the selected API's current session/generation/image/expiry/capabilities, and requires the exact candidate baseline. It never guesses Dev Next or replaces the user's selected API. Runner independently verifies publication guard logs, the downloaded publication artifact, HTML and API before and after execution.

Existing `.github/workflows/e2e-evals.yml` dispatch receives `profile=records-bugspray`, `request_json` and `standing_policy_json`. The latter carries `{kind:"standing-policy",schemaVersion:1,policyId:"syncly-records-full/v1",policyDigest,declaration}`. The existing immutable SuiteCiRequest schema is unchanged. This explicit authority is separate from manual `approval_run_id`; no human artifact is synthesized. The result envelope is `{schemaVersion:1,authorization,request,result}` in `records-ci-<requestId>/result.json`.

The existing integration broker repeats standing-policy/current-preview/request checks before dispatch. It also independently verifies full matching unskipped results before publishing success for `Bugspray / registered suites`. Pending or missing evidence never produces success; failed/partial/invalidated evidence produces failure. Existing advisory sweep triggers and conclusions remain independent. Registered-suite receipts appear in the existing PR suite report alongside manual history.

## Release prerequisites and rollback

Parent owns reviewed integration, deployment and activation. Required prerequisites include the companion runner/publisher/controller changes, D1 migration `0049_automatic_pr_work.sql`, reviewed enabled policy in frontend main, proven App check producer ID, a ready compatible Search API, existing granted App scopes, and a fresh separately authorized end-to-end execution. This implementation performs no live credentialed runs or permission changes.

Disable the coordinator switch or the reviewed standing policy to prevent new work. Preserve the existing ledgers, artifacts and queue cleanup. Branch-protection activation or rollback requires its own reviewed configuration; missing evidence must never be converted to green.
