# CI delivery and evidence handoff (SYN-1431)

This extends the merged #388 artifact verifier with a provider-neutral delivery coordinator, strict readiness checks and a scope-bound SQL coordination ledger. It does **not** activate a tenant or supply a real GitHub dispatch/result or deployment-attestation adapter. The current merged planner still returns blocked plans; `prepareSuiteCiHandoff(actualPlan)` still returns no request. Never treat the synthetic transport tests as catalog/planner integration, real runner eligibility or pilot completion.

Frontend [snc-spa#3644](https://github.com/SynclyUS/snc-spa/pull/3644) is explicitly **on hold by the user**. It is not advanced by this change. Full-baseline pilot acceptance remains blocked. The catalog's authored procedures, including the populated workflow steps, are expectations, not executable tests.

## Authorized caller boundary

`createSuiteCiDelivery` in `apps/server/src/suite-ci-delivery.ts` takes a trusted fixed workspace/product/repository scope and the existing `SuiteRegistryStore`. It uses the same prepared SQL and atomic batch adapters as inventory storage. `0047_suite_ci_deliveries.sql` is additive and idempotent; Node initializes it at normal startup. Tests apply it to disposable SQLite and actual local D1 only. No remote migration is performed.

The deployment/coordinator must provide:

- `readCurrent(pr, signal)`: independently authorize the current plan and scope and return its active request ID, full planning identity, required selections, full observation IDs, expected environment and trusted adapter revision; or return `blocked` with reasons. A caller cannot make an existing blocked plan available by dropping its blockers. Real SYN-1430 authorization/persistence wiring remains separate.
- `readInventory(binding)`: the actual scope-bound registry reader, which verifies the original manifest digest. No latest snapshot substitution.
- `readPolicy(signal)`: separately trusted CI configuration at the recorded adapter revision. It records real pilot verification, full-baseline status, changed services, exact approved runner locators and revision-specific baseline compatibility evidence digests. Candidate manifests and PR text cannot establish these approvals.
- `attest(request, signal)`: an authorized environment/deployment provider, returning observed and expiry timestamps, readiness and the exact service/fixture/deployment snapshot. There is no HTTP fetch to the request's origin in this layer; do not fetch arbitrary candidate URLs with credentials. Provider provenance and environment authorization must be verified by the adapter, not inferred from this envelope.
- `transport.dispatch(request, signal)` and `transport.readResult(request, signal)`: CI-owned dispatch by IDs and authenticated bounded artifact retrieval. Commands, credentials, workflow execution and merge policy remain in trusted CI. There is no public callback, endpoint, browser framework, production provider factory or automatic webhook/queue registration here.

All remote/provider operations have a 15-second local deadline with an abort signal where supported. Adapters must enforce their own bounded upstream reads and cancellation. A provider that ignores abort may complete after the deadline; ambiguous delivery is never automatically retried.

## Readiness and dispatch

Before reservation and again immediately before a transport call, the coordinator checks the active request, exact plan/base/head/inventory/input/policy identity and nonempty mandatory selections. It verifies the entire inventory is in the observation request, each exact manifest runner locator is approved, all declared fixture versions and services are present, every changed service is candidate-bound, and baseline revisions have trusted compatibility evidence. It requires `pilotVerified` and `fullBaselineStatus: verified`; `held` or `unavailable` blocks. The current real pilot cannot supply these approvals.

Attestations must be ready, at most one minute old, no more than five seconds in the future, and unexpired with a validity window no longer than five minutes. The snapshot must exactly match the approved origin/deployment, service repositories/revisions/served commits/source roles and fixture versions. These are local acceptance bounds, not platform limits. The underlying envelope remains capped at 256 KiB, 100 suites and three explicit attempts. Service `candidate` roles must include the exact repository candidate; frontend-only evidence cannot satisfy a backend candidate. This verifies supplied trusted provenance; it does not manufacture it.

A valid authorized request with preflight blockers is retained as blocked/not-run with its reasons and no CI artifact. It cannot be implicitly relaunched if configuration later changes; approve a new request/attempt. A SQL insert atomically claims the request ID, with a unique plan/PR/attempt constraint. Only the random claim owner may call the transport. Concurrent or redelivered calls return the persisted delivery state; a restarted service uses the same ledger. An exception or timeout becomes `delivery_unknown`, since remote acceptance may already have occurred. A crash leaves `reserved`; neither state is automatically resent. CI must deduplicate the request ID too. A separately approved retry gets a new request ID and bounded attempt. This is conservative at-most-once invocation per recorded request, not a guarantee of remote exactly-once execution or eventual delivery.

The active candidate is rechecked after reservation and after dispatch. A superseding request/head is reported as superseded; unavailable post-delivery freshness remains delivery-unknown. There is no automatic cancellation of an already running remote job in this increment. Such work cannot satisfy a newer candidate, and provider-specific cancellation/reconciliation remains follow-up.

## Actual evidence and SYN-1432 contract

`collect(requestId)` can read only a request reserved within the factory's authorized scope. It retrieves structured evidence through the injected authenticated provider, validates the #388 correlation contract and checks current identity again after asynchronous readiness reads. Wrong request/run links, unknown suites or malformed payloads are rejected. Before-run mismatches block; after-run mismatches invalidate. Missing outcomes remain `not_run`/partial; zero-test or skipped-test passes fail schema validation. Blocked or partial attempts are immutable snapshots; retry explicitly rather than rewriting them.

The ledger retains the request, delivery state, canonical result digest, artifact URL/run identity and a bounded outcome summary with its own integrity digest. It does not copy raw logs, traces or catalog definitions. CI artifacts retain detailed evidence. The first valid receipt wins atomically. Identical redelivery is duplicate; a different payload conflicts, including under concurrent delivery. Result digests identify evidence bytes semantically (canonical set ordering), not cryptographic proof of CI identity; authenticated provider provenance is still mandatory.

`report(pr)` returns at most 30 attempts with explicit `hasMore`, full request identities and delivery states. Its `status` and projected `suites[].status` reflect **current validity**, including blocked, superseded, invalidated and not-run states. `receipt.suites[].reportedStatus` preserves what the runner reported historically and must never be rendered independently as current validation success. Freshness/readiness is re-evaluated when reporting, so an old successful artifact cannot satisfy a fresh commit or changed preview. `canSkip` and `canAutoMerge` remain false. The request's plan ID must resolve to the exact persisted plan and historical definition references supplied by SYN-1430; do not load latest expectations as a substitute.

SYN-1432 may consume this projection alongside the exact immutable plan, but must keep suite execution, deterministic replay and advisory exploration separate. No PR UI or new results dashboard is implemented here. Scope checks apply to every ledger read/write. Corrupt stored summaries fail explicitly.

## Remaining activation prerequisites

Real registered browser suites, repeatable isolated fixture versions, fixed executable smoke, full baseline approval (frontend track held), valid catalog-backed plans/current authorization, approved preview and changed-service compatibility, authorized direct/brokered CI transport plus environment-attestation adapters, real credentials, provider cancellation/reconciliation and actual pilot observation/regression evidence remain incomplete. The shared SQL contract tests use clearly labeled synthetic data and injected transports, not CI launches. Hosted backup/recovery and container/Access readiness gates remain unchanged. See [readiness evidence](suite-pilot-readiness.md).

## Registered suites and local preflight (ES-1103)

The registered-suites provider can satisfy a PR delivery after readiness checks
and before workflow dispatch. It reads the default branch policy, verifies the
open same-repository PR and both merge parents, and hashes the configured
manifest bytes at that merge commit. The [receipt store](preflight-receipts.md)
checks repository, tree, digest, age and current policy. Every selected suite ID
must be an eligible, passing check name. Missing evidence, a lookup error or an
older broker leaves dispatch enabled. Forks and push events remain outside this
automatic PR flow.

Migration 0075 adds `delivery_status='satisfied_by_receipt'` to
`suite_ci_deliveries`. The `preflight_json` column stores receipt ID, GitHub
identity, recording time, merged tree and manifest path and digest. Read
`request_json.selectedSuiteIds` for the covered selection. The CI artifact
columns stay null and the CI report shows no run. The corresponding
`automatic_pr_work` row records a published pass with reason
`satisfied_by_receipt`. The broker confirms the exact decision with the tenant
via a signed callback and rechecks GitHub before publication. Apply the migration
before enabling the tenant code and allow the broker to reach
`/api/integrations/broker/suite-preflight` on the tenant origin.

AgentFlow currently emits group names `stack-suites` and `other-suites`
with a separate list of suite IDs that can vary by run. Group names alone
cannot prove coverage. Reuse requires individual suite IDs as receipt check
names and explicit eligibility in the repository policy.
