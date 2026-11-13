import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { createSqliteSuiteRegistryStore } from "./suite-registry-sqlite.js";
import { createAutomaticPrFlow } from "./automatic-pr.js";
import { createAutomaticRecordsProvider } from "./automatic-pr-records.js";
import { recordsPilotFixture } from "./records-pilot-fixture.js";
import type { RecordsActions, RecordsActionsOperation } from "./records-github-actions.js";

// The real flow over the real Records provider, counting broker calls per pass. Every verification
// still runs; repeated identical evidence reads inside one pass are what this budget catches.
const f = await recordsPilotFixture();
const db = new DatabaseSync(":memory:");
for (const name of readdirSync(new URL("../../../migrations/", import.meta.url)).filter(n=>n.endsWith(".sql")).sort()) db.exec(readFileSync(new URL(`../../../migrations/${name}`, import.meta.url), "utf8"));
const store = createSqliteSuiteRegistryStore(db), pr = f.control.declaration.pr, candidate = f.input.candidate.headCommit;
const policy = { ...JSON.parse(readFileSync(new URL("../../../docs/examples/automatic-execution-policy.v1.json", import.meta.url), "utf8")), enabled: true, expiresAt: new Date(f.time+3600000).toISOString(), allowedApiPrs: [5600], defaultApiPr: 5600, dispatcher: { id: 123, login: "synthetic[bot]", type: "Bot" } };
const actor = policy.dispatcher;
const run = { id: 30, path: ".github/workflows/e2e-evals.yml", event: "workflow_dispatch", head_sha: f.control.runnerCommit, head_branch: "main", display_title: "", status: "in_progress", conclusion: null as string | null, run_attempt: 1, created_at: new Date(f.time).toISOString(), repository: { id: 341532874, full_name: "SynclyUS/snc-spa" }, actor, triggering_actor: actor };
let main = f.control.runnerCommit, dispatched: Extract<RecordsActionsOperation, {kind:"dispatch-standing"}> | null = null;
// Simulated merge to the runner's main, landing on the Nth `main` read from now.
let mergeAfter = Infinity;
const calls: string[] = [], evidence: string[] = [], checks: string[] = [], fetches: string[] = [];
// Each broker call and fetch takes LATENCY_MS, so a pass's duration measures its serial depth.
const LATENCY_MS = 20, latency = () => new Promise(resolve => setTimeout(resolve, LATENCY_MS));
const actions: RecordsActions = async operation => {
  calls.push(operation.kind); await latency();
  if (["preview-runs", "selection", "artifacts", "artifact", "baseline", "runs"].includes(operation.kind)) evidence.push(JSON.stringify(operation));
  switch (operation.kind) {
    case "standing-policy": return { encoding: "base64", content: Buffer.from(JSON.stringify(policy)).toString("base64") };
    case "standing-manifest": return { encoding: "base64", content: Buffer.from(JSON.stringify(f.inventory.manifest)).toString("base64") };
    case "main": if (--mergeAfter <= 0) main = "c".repeat(40); return { object: { sha: main } };
    case "pr": return { number: pr, state: "open", draft: false, base: { ref: "main", repo: { id: 341532874 } }, head: { sha: candidate, repo: { id: 341532874 } } };
    case "selection": return { commentId: 1, backend: { kind: "api-pr", apiPr: 5600, origin: "https://api-pr-5600.syncly-dev.net" } };
    case "preview-runs": return { workflow_runs: [{ ...run, id: 10, event: "pull_request_target", head_sha: candidate, status: "completed", conclusion: "success", path: ".github/workflows/pr-preview-deploy.yml", display_title: `SPA preview automatic PR ${pr}` }].filter(r => r.head_sha === operation.headSha) };
    case "baseline": return { workflow_runs: [{ ...run, status: "completed", conclusion: "success", path: ".github/workflows/pr-build-main.yml", head_sha: candidate }] };
    case "artifacts": return { artifacts: operation.runId === 10 ? [{ id: 11, name: `spa-preview-${pr}-10`, expired: false, size_in_bytes: 123 }, { id: 12, name: "bugspray-preview-publication", expired: false, size_in_bytes: 123 }] : [{ id: 31, name: `records-ci-${dispatched!.request.requestId}`, expired: false, size_in_bytes: 1000 }] };
    case "artifact": {
      if (operation.runId === 10) return { text: JSON.stringify({ schemaVersion: 1, candidate, pullRequestNumber: pr, previewRunId: 10, apiPr: 5600 }) };
      const request = dispatched!.request;
      return { text: JSON.stringify({ schemaVersion: 1, authorization: dispatched!.authorization, request, result: { schemaVersion: 1, requestId: request.requestId, attempt: 1, runId: "30", runAttempt: 1,
        artifactUrl: "https://github.com/SynclyUS/snc-spa/actions/runs/30/attempts/1", before: request.environment, after: request.environment,
        outcomes: request.suiteIds.map(suiteId => ({ suiteId, status: "passed", tests: 1, skipped: 0, durationMs: 1, detail: "Synthetic provider result" })) } }) };
    }
    case "runs": return { workflow_runs: dispatched ? [{ ...run, display_title: `Records request ${dispatched.request.requestId}` }] : [] };
    case "dispatch-standing": dispatched = operation; return { accepted: true };
    case "suite-check": checks.push(operation.state); return { accepted: true };
    default: throw new Error(`unexpected synthetic operation ${operation.kind}`);
  }
};
const fetcher: typeof fetch = async input => {
  const url = String(input); fetches.push(url); await latency();
  return url.includes(".well-known") ? Response.json({ schema_version: 1, repository: "SynclyUS/api", pr: 5600, available: true, latest_ready: true, status: "READY", failure: null,
    requested: { sha: f.control.declaration.apiCandidate, generation_id: "synthetic-generation" }, deployed: f.control.preview.api.deployed, expires_at: f.control.preview.api.expiresAt, session_id: f.control.preview.api.sessionId }) : new Response("synthetic HTML");
};
const provider = createAutomaticRecordsProvider({ actions, now: () => f.time, fetch: fetcher });
const flow = createAutomaticPrFlow(store, { ...provider, installationId: 1, readInventory: async () => f.inventory,
  plan: async () => f.plan, isCurrent: async () => true }, () => f.time);
const state = () => String(db.prepare("SELECT state FROM automatic_pr_work WHERE pull_request_number=?").get(pr)?.state);
const count = (kinds: string[]) => Object.fromEntries([...new Set(kinds)].sort().map(k => [k, kinds.filter(v => v === k).length]));
async function pass() {
  calls.length = 0; fetches.length = 0; evidence.length = 0;
  const started = performance.now();
  assert.equal(await flow.reconcile(pr), "done");
  const serialDepth = Math.round((performance.now() - started) / LATENCY_MS);
  const reads = calls.filter(k => k !== "suite-check" && k !== "dispatch-standing");
  return { reads: reads.length, serialDepth, byKind: count(reads), fetches: fetches.length, mostRepeatedEvidence: Math.max(...Object.values(count(evidence))) };
}

assert.equal((await flow.onEvent({ action: "opened", installationId: 1, repositoryId: 341532874, repository: f.scope.repository, pullRequestNumber: pr, headSha: candidate,
  pullRequestUrl: `https://github.com/SynclyUS/snc-spa/pull/${pr}`, trigger: "ignored", reason: null, triggerSource: null, triggeredBy: "synthetic" }, "pull_request")).status, "scheduled");
const dispatch = await pass();
assert.ok(dispatched, "the dispatch pass launches the suite run"); assert.equal(state(), "collecting");
run.status = "completed"; run.conclusion = "success";
const collect = await pass();
assert.equal(state(), "passed"); assert.equal(checks.at(-1), "passed");
console.log("Automatic PR broker reads per pass", JSON.stringify({ dispatch, collect }));
// Budgets: before the per-pass sharing the dispatch and collect passes made 120 and 136 reads.
assert.ok(dispatch.reads <= 70, `dispatch pass made ${dispatch.reads} broker reads`);
assert.ok(collect.reads <= 80, `collect pass made ${collect.reads} broker reads`);
// Shared evidence: an identical lookup is read once per stretch between writes and first-hand barriers,
// (dispatch: before the pending check, after it, the dispatch verification, after the dispatch; collect: the
// same without the dispatch). Before sharing, one lookup was repeated 18 and 20 times.
assert.ok(dispatch.mostRepeatedEvidence <= 4 && collect.mostRepeatedEvidence <= 3, "identical evidence reads are shared within a pass");

// What must stay first-hand inside a pass: main, the PR head and the standing policy are read for
// every verification, and the served preview (HTML, API manifest) is fetched every time too.
for (const kind of ["main", "pr", "standing-policy"]) assert.ok((collect.byKind[kind] ?? 0) >= 4, `${kind} is re-read at each verification`);
assert.ok(collect.fetches >= 8, "every verification re-observes the served preview");

// A merge to main in the middle of the collect pass (after its first verification) still stops the
// passed check: the publish verification reads main itself.
{
  const before = checks.length;
  db.prepare("UPDATE automatic_pr_work SET state='collecting'").run();
  mergeAfter = 3;
  await flow.reconcile(pr);
  assert.ok(!checks.slice(before).includes("passed"), "a mid-pass merge never publishes success");
  assert.notEqual(state(), "passed");
  mergeAfter = Infinity; main = f.control.runnerCommit;
}
db.close();
console.log("Automatic PR reads: one pass reuses identical evidence reads; main, PR head, policy and the served preview stay first-hand at every verification");
