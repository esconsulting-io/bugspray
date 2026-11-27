import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { AutomaticCheckReport, type AutomaticCheck } from "./automatic-check-page.js";

const base: AutomaticCheck = { pullRequestNumber: 3731, candidate: "caee438b8beb684d64129095de810605265c841d", repository: "synclyus/snc-spa", state: "blocked",
  reason: "current_evidence_unavailable_or_invalid:standing_runner_main_changed", createdAt: "2026-11-09T15:41:23Z", updatedAt: "2026-11-09T15:49:02Z", requestId: null, attempt: null, attemptError: null };
const render = (check: AutomaticCheck) => renderToStaticMarkup(<MemoryRouter><AutomaticCheckReport check={check} /></MemoryRouter>);

let html = render(base);
assert.match(html, /snc-spa main changed while the suites were running/, "leads with what happened");
assert.match(html, /Not caused by this PR/); assert.match(html, /What to do:/);
assert.match(html, /href="https:\/\/github.com\/synclyus\/snc-spa\/pull\/3731"/);
assert.match(html, /standing_runner_main_changed/, "the raw code stays available under technical details");

html = render({ ...base, state: "failed", reason: "attempt_failed", requestId: "r".repeat(64), attempt: { status: "failed", deliveryStatus: "delivered", runUrl: "https://github.com/SynclyUS/snc-spa/actions/runs/1/attempts/1",
  blockers: ["ci_readiness_unavailable"], suites: [{ suiteId: "syncly-smoke", status: "passed" }, { suiteId: "records-filter", status: "failed" }] } });
assert.match(html, /A registered suite failed/); assert.match(html, /Caused by this PR/);
assert.match(html, /records-filter/); assert.match(html, /Suite run logs/);
assert.match(html, /Why the result was not accepted/); assert.match(html, /Bugspray could not read the current state/);

html = render({ ...base, state: "collecting", reason: null });
assert.match(html, /Still running/); assert.doesNotMatch(html, /Not caused by this PR|Caused by this PR/);
html = render({ ...base, state: "waiting_plan", reason: "stale_candidate_input_inventory_or_policy" });
assert.match(html, /Refreshing the test plan/); assert.match(html, /automatically recollects current inputs/);
assert.doesNotMatch(html, /Bugspray configuration|>Failed</);
html = render({ ...base, state: "passed", reason: null, attempt: { status: "passed", deliveryStatus: "delivered", runUrl: null, blockers: [],
  suites: [{ suiteId: "syncly-smoke", status: "passed" }, { suiteId: "records-filter", status: "not_run" }] } });
assert.match(html, /1 selected suite passed/); assert.doesNotMatch(html, /Every registered suite ran|All registered suites passed/);
// History: every suite run for this commit with its snc-spa run, and the other commits on the PR.
const r1 = "1".repeat(64), r2 = "2".repeat(64), older = "a".repeat(40);
const history: NonNullable<AutomaticCheck["history"]> = { workflowUrl: "https://github.com/SynclyUS/snc-spa/actions/workflows/e2e-evals.yml", workflowName: "Evaluations browser E2E", unavailable: ["ci_report:standing_policy_disabled"],
  requests: [
    { requestId: r2, candidate: base.candidate, createdAt: "2026-11-09T15:20:00Z", runTitle: `Records request ${r2}`, status: "failed", blockers: [], suites: [{ suiteId: "records-filter", status: "failed" }],
      run: { runId: 42623011231, status: "completed", conclusion: "failure", url: "https://github.com/SynclyUS/snc-spa/actions/runs/42623011231" } },
    { requestId: r1, candidate: base.candidate, createdAt: "2026-11-09T15:00:00Z", runTitle: `Records request ${r1}`, blockers: [], suites: [], run: { runId: 1, status: "completed", conclusion: null, url: "javascript:alert(1)" } },
    { requestId: "9".repeat(64), candidate: older, createdAt: "2026-11-09T13:00:00Z", runTitle: `Records request ${"9".repeat(64)}`, blockers: [], suites: [] }],
  commits: [{ candidate: older, state: "superseded", reason: "candidate_or_eligibility_changed", updatedAt: "2026-11-09T14:00:00Z" }] };
html = render({ ...base, state: "failed", reason: "attempt_failed", requestId: r2, attempt: { status: "failed", deliveryStatus: "delivered", runUrl: null, blockers: [], suites: [] }, history });
assert.match(html, /Suite runs for this commit/); assert.match(html, /Run 42623011231 · failure/);
assert.match(html, /Suite run logs/, "the headline links the run found by dispatch title when there is no receipt");
assert.ok(html.includes(`Records request ${r1}`), "a request without a run names the title to look for");
assert.doesNotMatch(html, /javascript:/, "an unsafe run URL is never rendered");
assert.match(html, /records-bugspray/); assert.match(html, /ci_report:standing_policy_disabled/);
assert.match(html, /Other commits on this PR/); assert.match(html, /A newer commit replaced this one/); assert.doesNotMatch(html, /Unrecognised Bugspray result/, "replaced commits are not explained as failures"); assert.ok(html.includes(`/automatic-checks/3731/${older}`)); assert.match(html, /Replaced/);
html = render({ ...base, attempt: { status: "failed", deliveryStatus: "delivered", runUrl: "https://evil.example/actions/runs/1", blockers: [], suites: [] } });
assert.doesNotMatch(html, /evil\.example/, "only snc-spa run links are rendered");
console.log("automatic check page renders plain-language verdicts, suite run history and safe run links");
