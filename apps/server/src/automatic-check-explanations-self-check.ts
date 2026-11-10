import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { explainAutomaticCheckCode } from "../../shared/automatic-check-explanations.js";

// Every code the automatic gate can throw or publish must read as a sentence, not "unrecognised".
const sources = ["automatic-pr.ts", "automatic-pr-records.ts", "records-github-actions.ts", "suite-ci-delivery.ts", "shared-fixture-evidence.ts", "github-actions-artifact.ts"]
  .map(file => readFileSync(new URL(`./${file}`, import.meta.url), "utf8")).join("\n");
const codes = new Set([...sources.matchAll(/(?:new Error|AutomaticPrEvidenceError)\("([a-z0-9_]+)"\)/g)].map(m => m[1]));
for (const blocker of sources.matchAll(/blockers: \["([a-z0-9_]+)"\]/g)) codes.add(blocker[1]);
for (const extra of ["baseline_missing_or_failed", "candidate_inventory_missing_or_invalid", "ci_run_failed_or_untrusted", "ci_evidence_timeout", "ci_result_not_readable_after_run_completed",
  "attempt_failed", "attempt_partial", "attempt_blocked", "attempt_invalidated", "attempt_not_run", "attempt_missing", "unexpected_error", "invalid_provider_response", "provider_timeout",
  "records_github_http_502", "records_github_rate_limited", "records_github_http_404", "ci_dispatch_blocked", "ci_dispatch_delivery_unknown", "automatic_wait_timeout", "waiting_for_plan", "waiting_for_preview", "waiting_for_selection"]) codes.add(extra);
assert.ok(codes.size > 60, `expected the full code inventory, found ${codes.size}`);
const unexplained = [...codes].filter(code => explainAutomaticCheckCode(code).title === "Unrecognised Bugspray result");
assert.deepEqual(unexplained, [], "every gate code has a plain-language explanation");

const race = explainAutomaticCheckCode("current_evidence_unavailable_or_invalid:standing_runner_main_changed");
assert.equal(race.code, "standing_runner_main_changed", "stored reason:cause resolves to the cause");
assert.equal(race.category, "moved_on"); assert.match(race.happened, /did not fail/);
assert.equal(explainAutomaticCheckCode("attempt_failed").category, "your_pr");
assert.equal(explainAutomaticCheckCode("baseline_missing_or_failed").category, "your_pr");
assert.equal(explainAutomaticCheckCode("records_github_http_503").category, "environment");
assert.equal(explainAutomaticCheckCode("totally_new_code").title, "Unrecognised Bugspray result", "unknown codes stay visible rather than guessed");
console.log(`automatic check explanations: ${codes.size} gate codes explained`);
