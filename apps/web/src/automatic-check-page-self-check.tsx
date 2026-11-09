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
console.log("automatic check page renders plain-language verdicts");
