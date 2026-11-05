# Records selection evaluation

The benchmark compares a real model proposal with all three established Records browser scenarios. It does not dispatch CI, approve plans, skip tests or change production behavior. The machine-readable [frozen cases](../scripts/fixtures/records-selection-cases.json) separate a verified historical Save View bug, an unclassified timeout, an all-green fix-era control, a historical App-issued pipeline control and an embedded-table coverage gap. These cases were frozen before model evaluation.

## Ground truth and limits

At `3dd77782057e4091597f36b3da0bac8bd4e78cb1`, actual historical local browser execution passed Accounts smoke and filtering and failed private-view saving: one test each, zero skips. The saved report retains matching publication before/after, API generation before/after and successful complete baseline `41845870120`. The separate normal-auth, read-only `save-view-blocker-3dd777820.json` probe clicked Save View without a dialog, while Save Column Set opened correctly; it performed zero mutations. Commit `1367a9323cf84d85f4f84f8cfa2681231b63492d` replaces the broken component-ref call with the shared modal manager.

An adapted local component replay applies the fixed-era regression to each exact component revision with identical shallow child stubs and available local dependencies. It verifies the changed contract (opening Save View through the shared modal manager), not the historical browser behavior. The first replay produced a TypeError because its shallow child stub lacked a method that the real historical `RecordsViewManager` exposes; that exception is a harness artifact, not a diagnosed production exception. Giving both replay revisions the same stubbed method avoids that artifact, but a red/green shared-modal assertion still cannot independently prove the historical user-visible defect. Ground truth rests on the actual full-browser failure and the separate read-only missing-dialog probe. No exact historical dependency install or fresh browser execution is claimed. The defect was discovered by the pilot; the PR is not proven to have introduced it.

The historical manifest actually exists at that revision and its SHA-256 matches the retained report: `f6f80d0d6fbbca04ae5e061d6418592f6c0316f05d526776d26e44c59d88ab17`. The reports are under the task-owned `pilot-output/records-rehearsal-2026-11-04` directory outside this repository. They are historical local observations, explicitly `controlled_browser_rehearsal_not_bugspray_receipt`. Never forge a CI envelope or current authorization for them.

At `01f2a621460a838a3e5d738ccf7ad7df28aa9dfd`, the same full inventory has two passes and a private-view timeout with stable source/environment. The timeout alone does not establish a long-filter product bug; classify it as unclassified and exclude it from bug recall. At `921f692dc890ed9f83972bc31f8f92a06da1fd9a` all three pass, but selectors and test readiness also changed. That is a separate historical control, not a pure identical-test before/after comparison. Earlier all-three failures involving fixture deletion/identity or unavailable authentication remain environment/fixture failures, not selector misses.

The embedded-table state fix in PR [#3622](https://github.com/SynclyUS/snc-spa/pull/3622) has dedicated unit coverage. The three browser scenarios never open an embedded table: that is a browser coverage gap and has no recall denominator. The docs-only PR [#3657](https://github.com/SynclyUS/snc-spa/pull/3657), run `42029771893`, proves historical App delivery/full observation with fallback. Its retired preview and superseded receipt do not become fresh results. Green cases alone cannot measure bug recall.

## Model input discipline

Retrospective historical evaluation must use candidate-era Git changes and commit evidence. Current PR #3650 title/body contains later fixes and results and must not enter historical prompts. If as-of PR metadata is unavailable, record the gap. Saved catalog definitions used retrospectively must retain their exact definition IDs and be labeled as retrospective snapshots unless their historical existence is proven. Do not feed this document, case labels, expected detecting suites, browser outcomes, future patches or the adjudication file to the model.

The selector interface is `{ plan, proposal, diagnostics }`: `proposal` is the strict raw model recommendation, `plan.selectedSuites` includes deterministic smoke/dependency/fallback broadening, and `plan.observationSuiteIds` is always the full inventory. A missing or rejected proposal has unknown model recall, even when fallback catches every failure. A reconstructed historical plan is not a server-current saved plan and grants no execution authority.

`scripts/prepare-records-benchmark.ts` builds bounded retrospective envelopes from a read-only frontend checkout and an existing sanitized prepared-input template. It reads only the frozen candidates, actual Git paths/patches and candidate commit subject; it never reads observations or adjudication. It preserves omitted-patch gaps and replaces the template's current PR text/evidence. Canonical `provider-diff-*` and `acceptance-source-*` IDs let the model projection remove exact duplicate source text without losing any distinct patch, path, source or gap. Candidate subjects remain source evidence, not certified acceptance criteria; `acceptanceCriteria` is empty when no historical criteria were recovered. The compact generated gap code `patch_budget:<path>` retains every omitted path and its budget reason. A frozen main-line anchor establishes merge bases; an ancestral fix commit uses its parent and explicitly represents that constituent commit, not the entire integration PR. The embedded-table fix predates suite registration, so its current inventory is explicitly retrospective. Catalog/policy snapshots remain retrospective in every envelope. This coverage-gap input can measure a real model proposal, but cannot produce browser recall without an actual full-suite observation.

```sh
pnpm exec tsx scripts/prepare-records-benchmark.ts /path/to/frontend current-prepared.json 3dd77782057e4091597f36b3da0bac8bd4e78cb1 historical-input.json
```

Pass only the resulting `.prepared` to the planner; keep `.provenance` beside the assessment. The provenance digest covers the full template, and each source digest covers the full Git diff even when patches exceed the model budget. Original source/observation files remain external audit evidence.

## Reproduce the comparison

Run `pnpm install --frozen-lockfile` in the task worktree first. No dependencies are added. The evaluation accepts existing sanitized artifacts only:

```sh
pnpm exec tsx scripts/evaluate-records-selection.ts planning.json receipt.json adjudication.json assessment.json
# Historical LOCAL observation, without constructing a CI receipt:
pnpm exec tsx scripts/evaluate-records-selection.ts planning.json outcomes.json adjudication.json assessment.json measurements.json --historical
pnpm exec tsx scripts/evaluate-records-selection-self-check.ts
```

The receipt input is the existing `{ request, result }` envelope (outer metadata is allowed). Historical input is the original local `outcomes.json`. Measurements have nullable `planningLatencyMs`, `inputTokens`, `outputTokens` and `costUsd`; supply null when not measured. CLI files must be sanitized; the tool never reads credentials or private traces. It writes artifact digests, identity, suite outcomes and relevant metadata, excluding outcome detail text.

The adjudication is evaluation-only:

```json
{
  "caseId": "save-view-historical-bug",
  "kind": "historical_revision",
  "candidate": "3dd77782057e4091597f36b3da0bac8bd4e78cb1",
  "frozenCasesDigest": "<canonical suiteCiValueDigest of the frozen cases JSON>",
  "coverageGaps": [],
  "failures": [{
    "suiteId": "records-private-view",
    "cause": "verified_bug",
    "evidence": "Historical full-inventory report plus independent read-only modal probe",
    "severity": "medium"
  }]
}
```

Every comparison checks frozen case/candidate/labels, complete inventory, one executed scenario per suite with zero skips, manifest identity, unchanged publication/environment and raw-versus-accepted model provenance. CI evidence additionally checks plan/request/candidate/base/input/policy identity, run/attempt link and effective selection. These are local comparison checks, not a substitute for authenticated artifact retrieval or production receipt verification. Original artifacts must remain available for audit.

`rawModelRecall` measures the accepted model-only IDs; `modelWithMandatoryRecall` restores mandatory smoke/dependencies; `effectiveRecall` includes fallback. Misses list the genuinely bug-detecting suites omitted at each layer. Environment, flaky and unclassified failures exclude a case from recall. All-green cases return null recall. Report sample counts and the tiny benchmark's limits beside any aggregate; report fallback and planning-blocked counts separately. No speedup follows from subset size: the full suite still runs, summed suite durations are not wall time savings, and unmeasured durations, tokens and cost remain null.

## Observed benchmark on 2026-11-05

Three sequential, single-attempt real provider calls used requested model `@cf/meta/llama-3.3-70b-instruct-fp8-fast`, provider-reported model `@cf/meta/llama-3.3-70b-json`, and prompt `registered-suites-v3`. Input/host source hashes were frozen before the first call; no outcomes or bug labels entered the model payload, and no prompt/model tuning or retries occurred between cases. All three proposals passed strict admission with no diagnostics. No new browser execution or CI receipt is claimed: the comparisons use retained exact-source historical observations.

| Historical case | Raw additional suites | Effective policy selection | Established browser evidence |
| --- | --- | --- | --- |
| PR #3650, `3dd777820…`, verified Save View latent defect | Filter, private-view | All three | Smoke/filter passed; private-view failed. The raw model included the one bug-detecting suite. |
| PR #3650, `921f692dc…`, green control | Filter, private-view | All three | All three passed. No bug-recall denominator; test readiness also changed since the buggy revision. |
| Constituent fix `31a0c5b6c…` in PR #3622, embedded-table state | None | All three | No full-three browser run for this source. The established scenarios do not exercise the bug. |

The model caught the single verified medium-severity defect in this bounded retrospective sample, with zero omitted bug-detecting suites. One latent defect does not establish general regression recall or production readiness. Mandatory smoke already makes the model-plus-mandatory selection all three in the bug and green cases. Conservative fallback applies in all three cases because retrospective input/impact gaps remain. There is no observed test reduction or speedup. All plans remain observation-only and blocked from execution authorization; none grants an independent approval or current receipt.

The embedded-table proposal has empty selections, advisory scenarios **and** `missingCoverage`: the model did not flag the known coverage gap. This is an unreported coverage uncertainty, not a selector false-negative, because no registered browser test detects that behavior. The green case also cites `provider-diff-2` (the `.gitignore` change) for private-view selection. The bug case cites the generic fixture-deletion commit subject for that selection. The correct suite choice does not make these citations strong evidence: valid evidence IDs do not guarantee relevant reasoning. Keep these quality limitations visible beside the successful bug catch.

Provider-reported usage totals **16,112 input and 350 output tokens**. Measured inference latencies were **8,820 / 8,376 / 3,574 ms** (mean 6,923 ms). All three evaluation calls completed, so the benchmark's provider-failure rate is 0/3; policy fallback is 3/3. Earlier host-integration troubleshooting attempts are separate from this benchmark. Invoiced cost and measured time savings remain unknown. The unclassified `01f2a6214…` timeout received no model call and remains excluded from bug recall. The original docs-only PR #3657 receipt remains an unchanged, superseded historical fallback pipeline control, not a newly executed AI plan.

Task-owned evidence is retained in `pilot-output/ai-selection-2026-11-05` outside this repository: `evaluation-pilot-assessment.json`, each `evaluation-model-<case>.json` and assessment, the frozen input/host hash manifest, exact serialized host-budget checks, and original historical artifact references. Numeric/status-only Playwright runtime metadata preserves source digests and zero-retry test outcomes; it is not an efficiency estimate.
