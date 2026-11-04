# Immutable plan to CI bridge (SYN-1430 / SYN-1431)

The bridge connects the merged real-input planner to immutable scoped plan storage and the existing bounded CI delivery/receipt ledger. It adds no PR/report UI, automatic trigger, model platform or CI runner. The normal Node/Worker runtime has **no CI adapters configured**: dispatch/collection return explicit missing approval/policy/attester/transport blockers. An operator's valid separately sourced approval, real pilot/baseline readiness and trusted adapters are required independently of planning. The frontend baseline PR SynclyUS/snc-spa#3644 remains paused and is not treated as landed.

## Plan collection and storage

`plan_pr_suites` stays read-only. The new `plan_and_save_pr_suites` MCP tool uses the same current-input collector and connected sampling host, then submits only the candidate request, exact identity, expected plan ID and bounded untrusted planner outcome to `POST /api/suite-plans`. No input/policy/catalog snapshot or approval supplied by a client becomes authority. The server recollects real current evidence and trusted policy, checks identity, replays deterministic planning validation against the authorized registry/catalog snapshot, and requires an exact expected plan ID match before writing. Stale submissions return superseded; mismatched results fail explicitly. A saved fallback plan records unavailable sampling or rejected model output without claiming execution.

The body parser caps HTTP submissions at 512 KiB before the general metadata/video parser. The hosted MCP adapter enforces the same raw-string bound, and the service/schema enforce decoded bounds. Extra fields, policies, commands and approvals in the save envelope are rejected. Saving requires a reviewer-or-higher tenant role or appropriate MCP service scope; ordinary read-only access does not permit it. Existing anonymous local preview behavior remains unchanged.

Migration `0048_suite_plans.sql` is additive. `createSuitePlanStore(store, scope)` uses the existing SQL adapter on SQLite and hosted D1. Its compound identity is workspace/repository/product/PR/plan ID. Writes are insert-only; concurrent identical saves resolve to stored/duplicate using an atomic claim. Reads verify the schema, content digest and scope and return a detached deeply frozen snapshot. Canonical planning hashes now omit undefined object properties so a JSON round trip preserves identity. Historical definitions, expectations, reasons, provenance, input/policy versions and blockers are read from that exact stored body, never substituted from current catalog data. Corruption fails explicitly. The bounded list is an index, not validation evidence: at most 30 entries plus `hasMore`; exact historical IDs remain directly readable.

## Trusted delivery composition

`createSuitePlanBridge` accepts scope-bound `prepare`, `readHead`, `readInventory`, SQL store and optional `SuitePlanCiAdapters`. `createSuitePlanRuntime` resolves scope from deployment discovery and the selected connection, and wires the existing real input collector/registry/head providers. `workerSuitePlanRuntime(env, ci?)` exposes the same composition for D1. Omitting `ci` is a genuine unavailable state; there is no default synthetic or silently successful transport. No environment variable or API body can install adapters or authorize a CI command.

A trusted caller may supply existing provider implementations for:

- `readApproval(pr, signal)`: an independently authorized operator/provider record matching `suitePlanApprovalSchema`. This binds plan ID, full planning identity, PR, CI policy digest, complete approved environment, attempt, approval time and expiry. It cannot come from model output, PR text, candidate manifests or the save/dispatch body.
- `readPolicy(signal)`: the existing `suiteCiDeliveryPolicySchema`, including exact approved runner locators, changed services, compatibility evidence, real pilot verification and full baseline status.
- `attest(request, signal)`: the existing trusted environment attestation interface. The bridge never fetches arbitrary candidate URLs with credentials.
- `transport`: the existing `SuiteCiTransport` dispatch/evidence interface. CI owns commands, workflows, credentials and authenticated artifact reads; the bridge passes typed IDs and immutable request data only.

Approvals may last at most five minutes, must be unexpired and no more than five seconds in the future. Reauthorization is explicit; it is not inferred from model confidence or administrator role. The approved plan must exist in the scoped store, current head must match, and freshly recollected input/inventory/planning policy/catalog identity must equal the immutable snapshot. Catalog/required-suite/stale-state blockers cannot be cleared by approval. Planner unavailability/invalid output/budget failures may use the trusted full-observation fallback only after these independent checks. The original plan stays blocked/not_run; it never acquires execution authority or a pass.

The bridge derives required smoke/dependency/fallback IDs and constructs the full-inventory observation request. CI requests include `deliveryPolicyDigest` in addition to the adapter revision; readiness checks reject a policy mutation even under the same revision label. This field is optional only when reading historical pre-bridge artifacts; every request generated by this bridge includes it, and its request ID changes when the approved policy changes. Existing plan/PR/attempt uniqueness prevents silently reactivating a blocked attempt; approve a new bounded attempt. No model or API caller can set the attempt or environment.

Provider reads have 15-second local deadlines. The existing CI coordinator independently rechecks current authorization, full inventory, every runner/fixture/service, changed-service coverage, candidate commits, compatibility and fresh environment attestations before transport. `pilotVerified: false`, baseline `held`/`unavailable`, missing configuration or missing actual suites/fixtures block. Delivery keeps existing atomic reservation, duplicate detection, delivery-unknown handling and no automatic retry. A transport ignoring cancellation can still accept work remotely: ambiguous delivery is never resent automatically.

## Receipt correlation and stale state

`bridge.dispatch(planId, pr)` cannot launch from a saved plan alone. `bridge.collect(planId, pr, requestId)` first verifies the stored plan and ledger association, then delegates authenticated bounded artifact correlation to the existing delivery service. Unknown request/plan/PR associations are not fetched. Before/after environment mismatch, wrong candidate/request/run/repository, unknown outcomes and malformed/skipped/zero-test passes remain rejected, blocked or invalidated through the merged CI contract. First valid receipt wins; identical redelivery is duplicate and conflicting evidence cannot rewrite it.

`SuiteCiActive` now represents explicit superseded state when a real head/current input no longer matches the approved plan. Current authorization is checked again after asynchronous readiness reads. The existing `ciReport(pr)` projection is forwarded without adding another report read-model: stale or invalidated evidence cannot project a current pass. Historical `receipt.suites[].reportedStatus` is historical testimony, not current validity. Missing runtime adapters block current validation while `ciReport` still returns the existing ledger projection, including historical receipt outcomes and digests.

## HTTP/API handoff for SYN-1432

Routes are scoped to current deployment discovery and selected repository/product; clients cannot choose another product. All responses are `no-store`. Missing discovery/connection/configuration returns an explicit unavailable state, not a synthetic empty-green inventory.

| Operation | Contract |
| --- | --- |
| `POST /api/suite-plans` | Strict `saveSuitePlanSchema`; stored/duplicate metadata or blocked/superseded, never CI authorization. |
| `GET /api/suite-plans?pr=N` | Scoped index `{status: available, scope, items: [{planId,candidateCommit,createdAt}], hasMore}`. |
| `GET /api/suite-plans/:id?pr=N` | `{status: stored, scope, plan, createdAt}` or not_found. Stored does not mean current. |
| `GET /api/suite-plans/:id/current?pr=N` | Current, superseded with reason, blocked with concrete dependency blockers, or not_found. Performs real fresh reads. |
| `POST /api/suite-plans/:id/dispatch?pr=N` | Administrator operation with empty body; independent approval/adapters/readiness still required. Agent service tokens cannot invoke it. |
| `POST /api/suite-plans/:id/collect?pr=N` | Administrator operation; strict `{requestId}` body, exact ledger association required. No public result callback or arbitrary artifact URL. |

Read routes use ordinary read access. `createWorkerMcpApiRequest` uses the same dispatch service and tenant roles. Normal runtime factories pass no CI adapters, so write operations cannot activate existing tenants/CI merely because these routes exist.

The landed SYN-1432 report is wired through `suitePlanReportSource(runtime)` in Node and Worker. This trusted source checks the report scope against deployment scope, reads at most 30 exact stored plans, and compares them against one freshly collected current identity without sampling a model. Missing providers return unverified historical plans; changed candidate/identity returns superseded. Its CI reader forwards the existing coordinator projection without dispatch or artifact collection. It preserves the exact stored plan and freshness separately from the CI ledger/projection; preserve both planning-policy identity and independent CI-policy digest, exact definition IDs, full observation IDs, reasons/gaps/broadening, model/prompt provenance and not_run. Do not render a raw receipt's reported success independently as current validity. Do not infer absence of history from unavailable adapters, and do not label a stored plan current without fresh validation. The report read-model/UI and presentation remain the merged SYN-1432 implementation.

## Validation and unfulfilled activation

The same real SQL/catalog/registry/planning/persistence/approval/delivery/receipt contract runs on SQLite and actual local D1. Installed MCP and authenticated HTTP checks cover server persistence, scopes/roles, bounded bodies, concurrent saves/deliveries, blocked attempt reuse, missing approval/adapters, policy/environment/head/input/catalog changes, exact historical definitions and corruption. The test transport, approval and passed outcomes are explicitly synthetic; they establish implementation behavior, not actual pilot suites or live execution.

Remaining live acceptance includes authorized runtime GitHub/model/CI adapters and credentials, genuine operator approvals, verified real suites/fixtures and full baseline (held frontend change is excluded), correct preview/service/compatibility attestations, deployed migrations/code under the existing recovery/Access/container gates, and real pilot/full-suite comparisons. No remote migration, provisioning, manual deployment, CI activation, test skipping or auto-merge is performed by this implementation.
