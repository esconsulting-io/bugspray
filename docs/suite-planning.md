# Suite-selection foundation (SYN-1430)

This increment supplies a strict v1 shared contract and deterministic planner service, independent of registry import orchestration. It contributes to SYN-1430 without completing it. No UI, webhook, model call, catalog resolver, CI dispatch, execution or results storage is added. Existing static route authority, finding replay and advisory exploration are unchanged.

`apps/shared/suite-planning.ts` owns executable input, trusted policy, proposal and plan schemas. `apps/server/src/suite-planning.ts` exports `suitePlanningIdentity(input, policy)` and `planSuites({ input, policy, readInventory, planner })`. Use the scope-bound registry service's `read` as `readInventory`; it verifies the persisted original manifest digest. The trusted caller must establish the current PR base/head, scope, exact inventory binding/ID and impact evidence. Never take trusted policy or impact completeness from PR text, candidate manifest or model output.

1. Collect bounded input: complete candidate base/head commits, exact manifest path/digest and inventory ID, old/new diff paths, acceptance criteria, static evidence IDs/summaries, uncertainties, any exact workflow/definition pairs, and budgets.
2. Load policy separately from trusted configuration at its recorded revision. It supplies nonempty mandatory smoke, explicit dependencies and a nonempty conservative fallback. Include the full fast frontend baseline in trusted required selections for a pilot. There is no default repository mapping here.
3. Compute identity with `suitePlanningIdentity`. An external planner can propose registered IDs, reasons, input evidence IDs, missing coverage and advisory scenarios using that exact identity and model/prompt versions. Supply its parsed JSON as `{ status: "available", output }`, or explicitly use `unavailable` / `budget_exhausted`. The foundation does not invoke a model or enforce a live model's token usage. Budgets are recorded bounds for the future bounded adapter, not measured spending.
4. Call `planSuites` against the actual scope-bound registry reader. It does not filter inventory to changed tests. Unknown IDs/evidence, extra fields (including commands/merge verdicts), malformed or stale output reject the entire proposal and retain trusted selections/fallback. Mandatory selections are added regardless of model omission. Missing required IDs remain blockers and are never fabricated.

Example integration shape (caller supplies real trusted values):

```ts
const identity = await suitePlanningIdentity(input, trustedPolicy);
// A future bounded adapter receives candidate evidence + registered summaries and identity.
const plan = await planSuites({
  input,
  policy: trustedPolicy,
  readInventory: registry.read,
  planner: { status: "unavailable" }
});
```

All v1 plans currently have `status: blocked` and `catalog_resolution_pending_syn_1427`. Even supplied exact definition pairs remain unverified reference evidence: they never simulate live catalog resolution or substitute the current definition. Missing mappings/definitions and acceptance sources are explicit gaps. SYN-1427 must provide real bounded retrieval and membership/lifecycle verification before a later increment can remove this blocker. A full inventory is not proof of complete coverage.

Catalog uncertainty always applies the configured fallback in this increment. Shared dependencies, hub barriers, unknown impact, missing mappings/services, incomplete retrieval, policy changes, unavailable planners and exhausted budgets also produce explicit broadening decisions. Renames/deletions conservatively broaden because head-only analysis cannot establish former consumers. The future collector must mark selector/test/CI policy changes and use trusted policy; a proposal cannot clear those flags. This module does not infer cross-service compatibility or authorize execution of registry runner locators.

Plans retain input/policy snapshots, canonical SHA-256 input/policy/plan identity, structured reason provenance (trusted smoke/dependency/fallback or planner), evidence, exact references, budgets and accepted advisory scenarios. Invalid proposals retain bounded validation issues; schema-valid rejected proposals retain model/prompt versions. Returned plans are deeply frozen, detached schema-parsed snapshots with deterministic IDs; persisting them is outside this increment. Changing candidate, manifest, input evidence/budget, trusted policy or proposal changes identity. Callers must recompute against the current candidate before consuming any plan.

`selectedSuites` records the conservative proposal. `observationSuiteIds` always enumerates the full valid candidate inventory, including unchanged suites. It is a comparison baseline, not dispatch authorization. Stale/unavailable inventory supplies no suite IDs and explicit blockers. `canSkip` and `canAutoMerge` are always false; `executionEvidence` is always `not_run`. No plan says tests passed or merging is safe. Advisory scenarios have descriptions/evidence only and are not registered executable tests or exploration-route authorization.

Run `pnpm test:planning` for isolated SQLite-backed synthetic checks, also included in `pnpm test`. Fixtures are illustrative declarations, not real Syncly tests or verified catalog definitions. Checks cover malformed/unknown output, stale candidate/digest/ID/scope, attempted mandatory omission, unchanged-suite selection, fallback, former-path uncertainty, missing mappings/definitions, policy changes, unavailable inventory/planner and immutable deterministic output.

Remaining SYN-1430 acceptance: bounded low-cost model adapter and summary/detail retrieval, live SYN-1427 integration, trusted coordinator/impact-policy wiring and representative real pilot validation. Dispatch, result reporting and full-suite observation comparison belong to SYN-1431–1433. No test skipping or auto-merge is enabled by this foundation.

PR presentation wiring remains follow-up under SYN-1432. It must display proposed/selected suites separately from execution/passed evidence and retain stale/superseded candidate context. The immutable plan identity supports that comparison but does not itself track which PR head is current. Suite inventory list/detail and derived catalog reverse links stay under SYN-1429/SYN-1427.
