# Automatic registered-suite orchestration

This additive path is disabled by default. It does not deploy, change branch protection, execute browser exploration, or reuse a human pilot approval.

For deployments that explicitly enable the legacy Records pilot, a signed `opened`, `reopened`, `ready_for_review` or `synchronize` delivery schedules eligible same-repository, open, non-draft PRs to `main`. Current GitHub PR state and the connected installation are rechecked. Inventory imports retain their existing path. The existing queue wakes the coordinator independently of the frontend preview workflow; the existing scheduled maintenance reconciles waiting work and collects results.

`automatic_pr_work` owns scope/PR/head/policy identity, a bounded lease and a one-time planning reservation. Plans remain immutable in `suite_plans`. An interrupted model reservation recovers with deterministic fallback; it never resamples automatically. The existing CI delivery ledger owns dispatch idempotency and result correlation. An ambiguous dispatch remains reserved and is only collected, never resent. CI executes only the plan's selected suites: trusted smoke, explicit dependencies, the trusted fallback when the plan broadens, and the planner's picks. Unselected inventory is reported as `not_run` and does not affect the verdict. Smoke is mandatory. Backend compatibility evidence does not establish backend-change coverage.

## Reviewed activation contract

A PR title or description edit changes the planning identity even when the head
commit stays the same. A stale identity or temporarily unavailable identity read
returns the work to `waiting_plan`, retains its original waiting deadline, and
recollects inputs on the next pass without another model reservation. It never
dispatches the stale plan. Missing mandatory suites, inventory mismatches and
other disallowed blockers still fail closed. Rejection reports preserve up to
20 unique, bounded diagnostic codes; free-form provider text is redacted.
Success summaries count the selected suites in the verified request rather than
assuming the historical three-suite inventory.

The deployment manifest's optional `suiteInventory.automaticPrEnabled` emits `BUGSPRAY_AUTOMATIC_PR_ENABLED=1`. `suiteInventory.hostedAiEnabled` emits `BUGSPRAY_SUITE_HOSTED_AI_ENABLED=1` and the `AI` binding. Both default false. The host uses the existing `@cf/meta/llama-3.3-70b-instruct-fp8-fast` adapter, one reserved call and its existing byte/token/deadline limits. Missing binding, disabled opt-in or model failure uses deterministic safe fallback. No laptop OAuth or new provider credential is involved.

For the legacy pilot, set `suiteInventory.recordsPilotEnabled` alongside `automaticPrEnabled` and add a records-pilot entry to the private broker allow-list as described in [deployment](deployment.md#preserve-features-enabled-by-earlier-releases). Server and runner independently read `.bugspray/automatic-execution-policy.json` from reviewed frontend `main`. The disabled template is [automatic-execution-policy.v1.json](examples/automatic-execution-policy.v1.json). Enabling requires a reviewed expiry, exact dispatcher Bot identity, approved Search-capable API PR allowlist/default and fixed scope/inventory/fixture identity. The runner binds its actual checkout to current main.

Only an authenticated `pull_request_target` run of the trusted frontend publisher may emit the bounded `bugspray-preview-publication/bugspray-preview.json` artifact after confirmed activation. Its fields are `schemaVersion:1`, `candidate`, `pullRequestNumber`, `previewRunId`, `apiPr`. Server reads authenticated run/artifact metadata, observes canonical HTML bytes and the selected API's current session/generation/image/expiry/capabilities, and requires the exact candidate baseline. It never guesses Dev Next or replaces the user's selected API. Runner independently verifies publication guard logs, the downloaded publication artifact, HTML and API before and after execution.

Existing `.github/workflows/e2e-evals.yml` dispatch receives `profile=records-bugspray`, `request_json` and `standing_policy_json`. The latter carries `{kind:"standing-policy",schemaVersion:1,policyId:"syncly-records-full/v1",policyDigest,declaration}`. The existing immutable SuiteCiRequest schema is unchanged. This explicit authority is separate from manual `approval_run_id`; no human artifact is synthesized. The result envelope is `{schemaVersion:1,authorization,request,result}` in `records-ci-<requestId>/result.json`.

The existing integration broker repeats standing-policy/current-preview/request checks before dispatch. It also independently verifies full matching unskipped results before publishing success for `Bugspray / registered suites`. Pending or missing evidence never produces success; failed/partial/invalidated evidence produces failure. Existing advisory sweep triggers and conclusions remain independent. Registered-suite receipts appear in the existing PR suite report alongside manual history.

## Release prerequisites and rollback

Parent owns reviewed integration, deployment and activation. Required prerequisites include the companion runner/publisher/controller changes, D1 migration `0049_automatic_pr_work.sql`, reviewed enabled policy in frontend main, proven App check producer ID, a ready compatible Search API, existing granted App scopes, and a fresh separately authorized end-to-end execution. This implementation performs no live credentialed runs or permission changes.

Disable the coordinator switch or the reviewed standing policy to prevent new work. Preserve the existing ledgers, artifacts and queue cleanup. Branch-protection activation or rollback requires its own reviewed configuration; missing evidence must never be converted to green.


## Dev Next default and continuous v2 policy

The v2 policy example is [automatic-execution-policy.devnext.v2.json](examples/automatic-execution-policy.devnext.v2.json). It keeps existing Dev Next as the default and permits an actually authorized ready API PR selection without per-PR policy edits (`allowedApiPrs: "selected-ready"`). It provisions no backend. Enabled v2 with null expiresAt is continuous until the reviewed policy/config disables it; an explicit expiry is enforced. Legacy policies and exact human approvals keep their bounded semantics.

Dev Next proof is the ordinary read-only `/.well-known/syncly-deployment.json` endpoint on its fixed API origin. It reports actual release environment metadata, not image-byte attestation or cluster-wide convergence. Fresh observedAt is checked and then excluded from stable seven-field identity. Stable deployment digest is the API service revision; servedCommit is the actual reported release SHA. The default `shared-dev-next-existing-records/v1` profile reads two existing authorized accounts and owns only private UUID-leased views and column configs. Actual dedicated-user identity and CRM observation, stable read-selection commitments, the reviewed runner's `private-view-only/v1` write boundary, and complete cleanup receipts are mandatory. CRM-enabled tenants are allowed only through that read-only account path. The old native profile remains disconnected-CRM only; it cannot authorize the new mode. Missing/unknown/foreign cleanup cannot pass. Explicit API PRs keep existing origin/source/session/generation/seed/Search/expiry proof and require 720 seconds remaining before a new dispatch; collection may finish an already dispatched unexpired request without a new 720-second budget.

Migration0050 preserves all delivery and receipt fields and retains the original manual/legacy plan-attempt ceiling under plan-attempt/v1. Only trusted v2 standing composition uses standing-request/v2, whose primary request identity deduplicates a complete immutable plan/environment/attempt. A same-SHA new backend/publication/source gets a distinct request; identical events and ambiguous dispatch never blindly retry. Historical requests stay linked and current reports supersede older environments.

Pull-request, authorized exact selection comments and authenticated workflow completions wake the existing queue. Default success is withdrawn when a new authorized selection is pending. Ignored/unprivileged comments do not supply controller publication evidence. Already-open main PRs are discovered through authenticated snapshots,25/page with a resumable cursor; the existing cron processes10 items per tick. New event targets run first. Missing old-head manifests receive an actionable update-branch failure and are parked until that candidate changes; user branches are never rewritten. Baseline/evidence failures and cancelled/completed workflows without valid result remain non-green. An unresolved evidence request reaches failure after one hour; an already verified current passed receipt is not subject to that timeout.

Before enabling the required context globally, parent must confirm discovery completed and every eligible existing PR has scheduled or actionable blocked work, then prove real pass/fail/latest-selection behavior. App subscriptions include pull_request,issue_comment,workflow_run under existing permissions. Check-state publication, automatic collection and cleanup/source gates are independent of optional exploration.


Default shared receipts use fixture envelope version2/profile `uuid-owned-private-views-readonly-accounts/v1`. Every suite requires exactly two stable read-only selections (`sampleSize:2`, `scopeCount:2`, identical lowercase64hex selection/before/after digests), a unique UUID lease, actual identity and CRM observation, and only private owned resources. Smoke/filter each require one view and one column config; private-view requires two views and one config. Every owned resource must be deleted; accounts, incomplete/extra resources and failed/unknown cleanup are rejected. The commitments come from the trusted authenticated main runner's actual selection and assertions; they are not independent cryptographic proof of no writes. Existing account names, IDs and private digest keys must never appear in uploaded evidence. The runner enforces the mutation boundary and sanitizes output before transmission. Paired preview fixtures retain their original fresh-account lifecycle and declaration3 contract.

## Promoted rehearsal suites

The reviewed main v2 policy's `observationSuiteIds` is either the original three Records suites or, in this exact order, those three plus six reviewed opt-in rehearsal suites: `records-account-detail`, `records-opportunity-detail`, `tasks-completion-persistence`, `records-column-set-persistence`, `dashboard-layout-persistence`, `workflow-draft-persistence`. The v1 policy stays three-only. The automatic projection keeps exactly the Records-workflow declarations (the standing job, `registered-suites` or its former name `records-preview`, or `preview-rehearsal`) whose IDs the policy observes, so the planner sees all nine and plan and policy inventories always match. The import, manifest digest and inventory identity are unchanged. Smoke stays mandatory; the planner may select any subset of the rest.

Every observed suite is bound to the one standing job. Delivery-policy runner bindings and the request's `suiteIds` follow the policy order; a selection outside it, a duplicate, or a selection without smoke is refused before dispatch and before publication. The runner on main executes promoted suites from its reviewed files with their rehearsal fixtures, against the same Dev Next or selected API PR environment. Only on Dev Next does it accept a connected CRM with writeback; isolated API PRs keep the disconnected-CRM requirement.

### Standing job name

The standing job in `.github/workflows/e2e-evals.yml` runs whichever registered suites the planner selects, so it is being renamed from `records-preview` to `registered-suites`. Bugspray accepts both names. It does not hard-code either: before binding runners, the tenant and the broker each read `.bugspray/suites.json` at the exact runner commit (the reviewed main SHA the request is bound to) and use the job the original three suites declare there. Those three must all name the same accepted standing job, or the preview is refused (`standing_runner_job_not_approved`). The runner on that commit builds the same bindings from its own reviewed files, so the request's delivery-policy digest agrees on either side of the rename. The human-approval pilot accepts an approval bound to either name, as long as all three of its runners name the same one.

Rollout: release Bugspray (broker first, then tenant workers, since the tenant's provider asks the broker for the new `standing-manifest` read) before the snc-spa PR that renames the job and its manifest declarations merges. Until then the manifest still says `records-preview` and nothing changes. A pull request's own manifest may still use the other name (its head predates the rename, or main has not renamed yet): when readiness matches the candidate manifest against the policy, `records-preview` and `registered-suites` count as the same job for Records-workflow suites in `synclyus/snc-spa`, so such a PR is not refused. Only the job name is aliased; workflow, suite and every other job (including `preview-rehearsal`) must match exactly, and requests and policies always carry the runner commit's declared name. Fixture IDs (`records-preview-api-crud/v1`), the `records-preview` workflow profile and the `records-preview-observation` artifact keep their names.

Promoted suites own records beyond private views (Accounts, Opportunities, Tasks, dashboards and cards, workflow drafts and triggers). Their result envelope adds `fixtures.runOwned`: one fixed-shape receipt per test with suite, run UUID, the `E2E Test` name marker, actual identity and CRM observation, `ready`, and reserved/cleaned counts. A pass needs every selected promoted suite to have receipts, all ready and fully cleaned, with unique run IDs and the dedicated identity. Lease prefixes are `E2E Test Syncly Pilot <lease>`; the bare historical `Syncly Pilot <lease>` stays admissible for runners that predate the marker.

## Model-led suite selection

By default the planner's model can only **add** registered suites: every suite whose manifest `changePaths` match a changed file runs, plus the trusted smoke and dependency suites. The trusted **fallback** suites run only on real doubt about the plan (`fallbackDoubts` in `suite-planning.ts`): the model did not answer validly, the catalog could not be read, the change renames or deletes files, the changed-file list was cut off (over 1,000 files), a hub barrier or shared dependency, or a change that can reach every suite (dependencies and lockfiles, `.github/`, `.bugspray/`, Docker, test-runner config). The uncertainties every plan carries (`unknown_impact`, `missing_service`), missing ticket acceptance criteria, patches too large to quote and test-file changes are recorded as `noted:` decisions and do not broaden. Broad `changePaths` (shared component or data directories) therefore run most suites for one-line changes.

The planning policy's optional `selection` lets the model narrow that set:

```json
"selection": { "mode": "shadow", "protectedPaths": ["package.json", "src/router/**", ".bugspray/**"] }
```

- `additive` (the default when `selection` is absent): unchanged behaviour.
- `shadow`: the model may return `exclusions`, path-matched suites it judges the diff cannot affect, each with a reason and diff evidence. The plan records them in `narrowing.droppedSuites` and the check shows "would have dropped", but every suite still runs. Use it to compare the model's calls with real outcomes before trusting them.
- `model_final`: excluded suites are removed from the selection and listed as **Dropped** with the model's reason on the check.

Narrowing fails closed. It never removes trusted smoke, dependency or fallback suites, or a suite the model itself selected, and it is skipped entirely (`narrowing.notApplied` says why) when: the model did not answer validly, the catalog is unavailable, the change has renames or deletions, change retrieval was incomplete, a per-change uncertainty such as `hub_barrier` is present, or any changed path matches `protectedPaths`. The coordinator's standing `unknown_impact`/`missing_service` and the `policy_change` filename heuristic (any test file, `.github`, `package.json`) do not stop narrowing; `protectedPaths` is the explicit list for that. Patterns are an exact file, `directory/**` or `**/*.ext`.

**Changes that need no suite.** The reviewed standing policy on `main` (schema v2) may list `nonRuntimePaths`. Under `model_final`, when narrowing was allowed, the model selected nothing, and every changed path matches that list, the flow publishes a passing check ("No registered suites needed") without waiting for a preview or dispatching CI. That is the only pass without a suite run: the provider, in the tenant and again in the broker, reads GitHub's own diff of the exact candidate (`main...<sha>`) and refuses unless every file, including a rename's former path, matches the reviewed list. A truncated diff (300+ files) or a missing list refuses.

Rollout: deploy the broker first (the check detail and the `candidate-files` read are new broker contract), then the tenant; only then add `selection` to the tenant manifest or `nonRuntimePaths` to the repository policy, since older code rejects both keys.

## Registered suites for any repository

The flow above is not Syncly-specific: only its provider is. A tenant can run its own repository's registered suites through the same `automatic_pr_work` / `suite_plans` / `suite_ci_deliveries` ledger and the same `Bugspray / registered suites` check, using the registered-suites provider (`apps/server/src/registered-suites.ts`). The Syncly pilot keeps its standing v1/v2 policy, preview qualification and human-approval path unchanged; a tenant without a registered-suites policy keeps that path.

**Authority is split between two reviewed manifests**, neither of which tenant users can edit:

- Tenant manifest `suiteInventory.automaticPrPolicy` (rendered to `BUGSPRAY_AUTOMATIC_PR_POLICY`): a schema-v3 policy. Template: [automatic-execution-policy.registered-suites.v3.json](examples/automatic-execution-policy.registered-suites.v3.json). It names the repository and id, base branch, runner workflow/ref/job, trigger actions (`opened`, `reopened`, `ready_for_review`, `synchronize`, `labeled`) and optional `requiredLabels`, observed and mandatory suite ids, the App `dispatcher` bot, `serviceId`/`fixtures` the workflow provides, `resultMode` and wait/evidence deadlines. Its scope must equal the tenant id, its `suiteInventory.productId`, the `planningPolicy` repository and the repository selected in Settings, or the flow stays off.
- Broker manifest `automaticPr` (rendered to `BUGSPRAY_AUTOMATIC_PR_TENANTS`) binds `{ tenantId, mode: "registered-suites", installationId, repositoryId, repository, workflow, ref }`. The broker takes the repository, workflow and ref from this entry, re-reads the PR head and runner ref before every dispatch, dispatches a request at most once, and publishes success only after reading a completed, successful, App-dispatched, first-attempt run of that workflow for that exact request (and a full pass in its report when one is uploaded). An absent list authorizes no tenant. On the tenant Worker, an explicit registered-suites policy takes precedence over the legacy standing policy. An invalid policy disables automatic checks for that repository.

**Workflow contract.** The workflow lives on the runner ref (normally the default branch) and takes the same inputs as the Syncly runner:

```yaml
on:
  workflow_dispatch:
    inputs:
      profile: { required: true, type: string }              # always "bugspray"
      request_json: { required: true, type: string }         # the immutable SuiteCiRequest
      standing_policy_json: { required: true, type: string } # { kind: "registered-suites", policyId, policyDigest }
run-name: Bugspray request ${{ fromJSON(inputs.request_json).requestId }}
```

The request carries the PR number, candidate `identity.candidate.headCommit`, every observed `suiteIds` entry (one dispatch per request, because the delivery ledger is one request per dispatch; fan out with a matrix) and the expected `environment`. That environment has no public origin: `origin: "runner-local"`, one `source: "candidate"` service (the policy `serviceId`) at the candidate commit, and the policy fixtures. The workflow checks out the candidate, starts the stack on its own runner, and uploads artifact `bugspray-ci-<requestId>` containing `result.json` in `suiteCiResultSchema` shape (`apps/shared/suite-ci.ts`): `runId`/`runAttempt` of this run, `artifactUrl` `https://github.com/<repo>/actions/runs/<runId>/attempts/<runAttempt>`, and `before`/`after` environments as observed, with `servedCommit` read from the running app. Anything other than the requested environment invalidates the evidence. A pass needs executed tests and no skips.

With `resultMode: "artifact"` the result is required. With `"conclusion"` it is optional and, when absent, the run conclusion stands in for every suite. Only `success` can pass: cancelled, skipped, neutral, timed-out, re-run or foreign-actor runs, a result that claims a pass for a failed run, or missing evidence after the deadline are failures. Results are pulled through the GitHub App; there is no inbound callback.

Each suite in `.bugspray/suites.json` must use runner `{ provider: "github-actions", workflow: <policy workflow>, job: <policy job>, suite: <its id> }`, and any `environment` entry must name the policy `serviceId` with `revision: "candidate"`. Suites the policy does not observe are not dispatched.

**Bugspray gates itself.** The ES Consulting tenant runs this repository's own registered suites on every PR, as a second repository beside its primary one (tenant manifest `suiteInventory.repositories`, rendered to `BUGSPRAY_SUITE_REPOSITORIES`). The suites are in [`.bugspray/suites.json`](../.bugspray/suites.json), and `.github/workflows/bugspray-suites.yml` runs them with the harness in `scripts/registered-suites.ts`. Each suite runs the package scripts it names from the candidate checkout, and `smoke` is mandatory. To add a check, add it to `REGISTERED_SUITES` and the manifest together; `scripts/registered-suites-self-check.ts` fails when they drift apart.

The PR quality gate's route analysis needs a Vue router manifest (`src/router/routes.ts`). On a repository without one, the gate concludes **neutral — Route analysis not applicable** at once instead of queueing an analysis container.
