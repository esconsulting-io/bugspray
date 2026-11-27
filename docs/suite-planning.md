# Bounded suite planning (SYN-1430)

Bugspray can collect exact-candidate PR evidence, consult the shared workflow catalog, and ask an authorized connected MCP host to propose registered suites. Every plan remains observation-only, `status: blocked`, `executionEvidence: not_run`, `canSkip: false`, and `canAutoMerge: false`. `observation_execution_not_authorized` is an explicit boundary for the separate trusted CI coordinator. No automatic trigger, CI dispatch, execution results, expectation editing or PR-page presentation is introduced.

## Authorized entry points

`plan_pr_suites({ candidate, pr, repository })` is registered on the existing Bugspray MCP server. The caller supplies only a full candidate SHA, positive PR number and selected repository. The tool reads `/api/suite-planning/:candidate?pr=N&repository=owner/name`, behind ordinary local/hosted API authorization. The hosted MCP API adapter uses the same coordinator. Read service tokens and read-only tenant roles may retrieve prepared evidence; there is no planning write or policy-edit endpoint. Unknown query fields and malformed identities fail validation.

`createSuitePlanningCoordinator` obtains scope from configured discovery, persisted candidate inventory and the selected GitHub connection. It verifies the active product and repository binding, then reads separately trusted deployment policy from `BUGSPRAY_SUITE_PLANNING_POLICY` (JSON, at most 16 KiB). The value must match `suitePlanningPolicySchema`: schema/version/revision/scope plus nonempty smoke and fallback IDs and explicit dependency IDs. Its revision is a trusted configuration revision, never inferred from the candidate. Do not load this policy from PR text or a candidate-owned manifest. No policy is supplied or enabled by this PR. Missing/invalid policy, inventory, product, repository or provider returns `status: blocked`, `plan: null`, and a specific configuration/input blocker.

For deployments with policy and evidence-provider configuration, `ready` means only that the bounded **input envelope** is prepared. It is not a test, planning, coverage or merge verdict. Missing catalog references remain in that envelope and in the eventual blocked plan.

## GitHub evidence

`getGitHubSuiteEvidence` uses the existing GitHub App token machinery, scoped to `pull_requests: read` on the selected repository ID. `readSuiteEvidenceProvider` selects the established broker service binding or direct App path. Broker reads authenticate the tenant/installation and audit the evidence read; tokens/private keys never leave the broker. The new reader is separate from the authoritative route-impact file reader.

One collection reads metadata, up to four pages of 25 changed files, then metadata again. Each upstream body is streamed with a 256 KiB cap; the source exchange has a 15-second signal after token acquisition (the existing token request has its own timeout). Base repository ID/name, full base/head commits and open PR state must match. Changes to base/head/title/body during collection fail closed. The bounded source digest covers accepted raw metadata/pages, including omitted oversized patches/body text.

Statuses and former paths survive renames/deletions. Each patch or named acceptance source is at most 3,500 characters; oversized/missing patches, unavailable change counts, truncated-looking patch counts and oversized acceptance text become explicit gaps, never shortened text. Exhausting the 100-file limit marks incomplete retrieval. Aggregate patch overflow removes the patch text with an explicit gap while retaining paths and the source digest. The collector accepts at most 64 KiB of decoded source evidence, creates evidence IDs, and hashes full retained provenance into the planning input. PR text is evidence, not policy. A title/body is not certified to contain adequate acceptance criteria.

The coordinator reads bounded existing gate impact from `pr_runs` for the exact selected repository/PR/head when available, preserving hub barriers and warning text. It labels that older contract as head-bound with an unverified base; absent, invalid or oversized records remain gaps. This read never changes the route/replay contract or infers suite mappings. The coordinator also records the trusted repository/installation binding and the absence of complete suite/cross-service impact evidence. It conservatively adds `unknown_impact` and `missing_service`. Test/CI/manifest/planner paths (including former paths), incomplete retrieval, renames/deletions and other uncertainties cannot weaken smoke, dependencies or fallback. No code-to-workflow mapping or complete static graph is invented; the existing authoritative route table, deterministic replay and advisory explorer remain unchanged.

## Real catalog retrieval and immutable references

`readPlanningCatalog` calls the landed SYN-1427 shared `resolveCurrentWorkflows` service first (batches of 50 lightweight summaries), then `resolveWorkflowDefinitions` with exact workflow/definition pairs (batches of five). One snapshot reads at most 100 unique declared workflows and 20 exact definitions, using at most six batch operations and 24 KiB of retained snapshot JSON. Extra references/definitions or response overflow produce `budget_exhausted` and an omitted count/per-reference state. Unavailable service reads remain explicit. There is no model-controlled retrieval loop or whole-catalog ingestion.

Definitions contain the saved name, behavior, expected result, prerequisites and steps. Video artifact IDs preserve provenance; no video bytes, staged videos or survey drafts are ingested. Product membership, current hierarchy/lifecycle context and returned IDs are checked. Missing and out-of-product references share the catalog's unavailable state. Archived workflows/ancestors remain inactive even though their exact saved definitions are readable. Pinned historical pairs return that saved definition after later edits; they never substitute latest. Invalid pin sets are rejected.

The input retains the full bounded catalog snapshot and exact definition IDs, so expectation/lifecycle changes affect the input digest. `planSuites` removes the old `catalog_resolution_pending_syn_1427` blocker only when a trusted catalog reader supplies an equal scope-bound snapshot. Supplied pairs or an interface-shaped sample do not clear it. A mismatched snapshot is stale; missing/archived/budget-limited references broaden or block. Callers without a real reader retain the pending blocker, and their unverified catalog text is excluded from model context.

## Model and freshness bounds

`runPreparedSuitePlanner` uses the authorized preparation reader, with at most three preparation reads and a 20-second bound on each. It checks freshly collected candidate/inventory/input/policy/catalog identity before and after the single model request. Changed PR acceptance text, diff, inventory, catalog expectations/lifecycle, repository binding or trusted policy rejects the sampled proposal. The model cannot choose a different repository, definition, policy or inventory. Consumers must recheck freshness again when later displaying/consuming a saved plan.

Prompt version `registered-suites-v3` identifies explicit proposal-instance instructions and lossless deduplication of provider text already present under exact evidence IDs. The full prepared input and its identity stay unchanged. `planSuitesWithModel` uses the installed MCP SDK's `sampling/createMessage`: one call, no tools, `includeContext: none`, a 45-second inference deadline and cost/speed preferences. A persistent stdio or other sampling-capable session can supply an authorized host through negotiated capabilities. Stateless hosted sessions that do not retain sampling capability return `sampling_host_unavailable`; no new model platform or credentials are provisioned. Host cost preferences are hints, not a price guarantee, and no live-host/cost claim follows from synthetic checks.

Only registered suite ID/name/description/workflow summaries, trusted policy and bounded evidence/relevant saved expectations enter model context. Runner locators and fixture/environment declarations are excluded. Prompt plus payload must fit 64 KiB and the input's planning allocation, conservatively charged at one unit per UTF-8 byte. Output gets the smaller of 2,048 tokens or remaining allocation; accepted output text must also fit that allocation in bytes and 16 KiB. These are enforced local bounds, not measured provider billing. The host must honor `maxTokens`. No truncation, retry or retrieval/tool loop is allowed. Incomplete/invalid/oversized output, timeout and unavailable hosts retain fallback with safe diagnostic codes; raw provider errors are not recorded. Actual validated host model and prompt versions remain in failure plans when known.

Strict proposal validation rejects extra fields (commands, merge verdicts, expectation edits), invented suite/evidence IDs, duplicate selections, stale identity and malformed scenarios. Deterministic smoke/dependency selections are restored regardless of model omission. Unknown impact or planning/retrieval failure applies the separately configured fallback; unavailable required suite IDs remain blockers. `selectedSuites` records a proposal with reasons/evidence; `observationSuiteIds` always lists the full valid inventory, including unchanged suites. Declarations and advisory scenarios never imply automation, complete coverage, execution or a pass.

## SYN-1432 handoff and remaining acceptance

The tool returns `{ plan, diagnostics, promptVersion }`, or a blocked preparation envelope with no plan. A report consumer should retain the immutable plan ID; identity and input/policy snapshots; selected suite reasons and provenance; full observation inventory; exact definition IDs and saved expectations; provider/catalog gaps; broadening decisions; model/prompt versions; budgets; blockers; and `not_run`. Keep proposed advisory scenarios distinct from executable registered suites. Preserve the original requested candidate when preparation cannot establish enough input to create a plan. Recollect current identity before presenting a plan as current; a new head/base/input/policy/catalog state supersedes it. This PR does not persist/report plans or correlate actual execution. The merged CI delivery library in `suite-ci-delivery.ts` requires a separately trusted `readCurrent` authorization bridge. Keep that bridge blocked until the exact plan is persisted and the request/environment is independently approved; this MCP tool supplies no CI authorization. A persisted-plan/report bridge remains integration work alongside SYN-1432, and SYN-1431–1433 retain actual execution/reporting/pilot acceptance.

`pnpm test:planning` covers real SQLite catalog/registry/coordinator behavior, installed MCP client/server sampling, direct GitHub fetch bounds/races, broker selection, local/hosted HTTP authorization and hosted MCP missing-configuration states. The same catalog/coordinator contract runs against actual local D1 in `pnpm test:catalog`. Synthetic requests, hosts and suite declarations demonstrate implementation behavior only. They do not prove real pilot automation, live host configuration, runtime/cost comparisons or deployed broker availability.

Remaining integration/acceptance includes an exact persisted-plan/current-CI/report bridge, an authorized configured live sampling session and representative real-pilot/full-suite validation with the independently owned CI track. Hosted stateless sampling support remains explicitly unavailable unless an established sampling-capable session is used. No tenant configuration, remote migration, deployment, resource provisioning, test skipping or auto-merge is activated. The held frontend PR SynclyUS/snc-spa#3644 is neither advanced nor assumed landed.


The follow-on [immutable plan/CI bridge](suite-plan-ci-bridge.md) implements server-revalidated persistence and independent CI authorization composition. `plan_pr_suites` remains read-only; `plan_and_save_pr_suites` explicitly persists. Default runtime CI providers and actual pilot approval remain unavailable. See that contract for SYN-1432 stored/current/receipt distinctions.
## Local sampling host

See [Local Workers AI sampling](suite-planning-local-ai.md) for the bounded local
host, existing Wrangler authentication, raw/effective proposal output and live
evaluation boundaries.

## Registered change paths

A suite may declare `changePaths`: exact repository files or directory prefixes ending
in `/**`. After importing the immutable candidate inventory, the planner adds every
matching suite with a `registered_change_match` reason. Modified, added, deleted and
both sides of renamed paths participate. Directory matches require a slash boundary.
These additions survive an empty or unavailable model response and are required by
CI request admission. Smoke, separately trusted dependencies, fallback and existing
uncertainties remain in force.

Declarations identify relevance; they neither prove exhaustive dependency analysis nor
authorize executable files. Syncly generates them from its pinned shared coverage
catalog. Its reviewed standing runner independently rejects selections that omit
mapped suites before sign-in, so changing candidate metadata cannot waive that check.
Other consumers need their own trusted enforcement before treating mappings as gates.

`pnpm exec tsx scripts/audit-shared-selection-self-check.ts` exercises actual registry
import, provider collection and planning with the shared catalog snapshot, ten focused
cases and four recorded historical SPA PR diffs. Synthetic empty/unavailable proposals
prove deterministic selection boundaries, not live model recall or browser results.
The historical commits are recorded in `scripts/fixtures/shared-selection-historical.json`;
refresh the shared catalog fixture when the consumer's canonical mappings change.

The shared catalog fixture is an exact external declaration snapshot. Its repeated
fixture/environment/path data is excluded from code-duplication scanning; production
code and the audit logic remain scanned. Do not normalize the snapshot independently
of the canonical source.
