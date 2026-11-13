import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { recordsPilotFixture } from "./records-pilot-fixture.js";
import { planningDigest } from "./suite-planning.js";
import { createRecordsPilotAdapters, validateRecordsControl } from "./records-pilot-adapter.js";
import { createSuiteRegistry } from "./suite-registry.js";
import { createSuitePlanBridge } from "./suite-plan-bridge.js";
import { createSqliteSuiteRegistryStore } from "./suite-registry-sqlite.js";
import { readActionsJsonZip, boundedBytes } from "./github-actions-artifact.js";
import { RECORDS_WORKFLOW } from "../../shared/records-pilot.js";
import type { RecordsActions } from "./records-github-actions.js";

const f = await recordsPilotFixture(); let clock = f.time, sends = 0, mode = "normal", head = f.request.identity.candidate.headCommit;
const run = (id: number, title: string, path = RECORDS_WORKFLOW) => ({ id, path, display_title: title, repository: { full_name: "SynclyUS/snc-spa" },
  event: "workflow_dispatch", head_branch: "main", head_sha: f.control.runnerCommit, run_attempt: 1, status: "completed", conclusion: "success", created_at: new Date(f.time).toISOString(),
  actor: { login: "synthetic-operator", type: mode === "bot" ? "Bot" : "User" }, triggering_actor: { type: "User" } });
const resultRun = () => ({...run(30, `Records request ${f.request.requestId}`), conclusion: ["result-deployment-changed", "workflow-failed"].includes(mode) ? "failure" : "success"});
const result = () => ({ schemaVersion: 1, requestId: f.request.requestId, attempt: 1, runId: mode === "wrong-run" ? "999" : "30", runAttempt: 1,
  artifactUrl: "https://github.com/SynclyUS/snc-spa/actions/runs/30/attempts/1", before: f.request.environment,
  after: mode === "result-deployment-changed" ? { ...f.request.environment, deploymentId: "replacement" } : f.request.environment,
  outcomes: f.request.suiteIds.map(suiteId => ({ suiteId, status: "passed", tests: 1, skipped: 0, durationMs: 123, detail: "Synthetic network test only" })) });
const actions: RecordsActions = async op => {
  if (op.kind === "main") return { object: { sha: mode === "runner-changed" ? "f".repeat(40) : f.control.runnerCommit } };
  if (op.kind === "baseline") return { workflow_runs: [{ ...run(40, "Synthetic baseline", ".github/workflows/pr-build-main.yml"), head_sha: f.control.declaration.candidate, conclusion: mode === "baseline-failed" ? "failure" : "success" }] };
  if (op.kind === "runs") return { workflow_runs: [run(20, `Records approve PR ${f.control.declaration.pr}`), ...(sends ? [resultRun(), ...(mode === "duplicate-runs" ? [{ ...resultRun(), id: 31 }] : [])] : [])] };
  if (op.kind === "run") return op.runId === 20 ? run(20, `Records approve PR ${f.control.declaration.pr}`) : op.runId === 10 ? { path: ".github/workflows/pr-preview-deploy.yml", status: "completed", conclusion: "success", run_attempt: 1 } : resultRun();
  if (op.kind === "artifacts") return { artifacts: [{ id: op.runId + 1, name: op.runId === 20 ? "records-pilot-approval" : `records-ci-${f.request.requestId}`, expired: false, size_in_bytes: 10000 }] };
  if (op.kind === "artifact") return { text: JSON.stringify(op.runId === 20 ? f.control : { schemaVersion: 1, approvalRunId: 20, request: f.request, result: result() }) };
  assert.equal(op.kind, "dispatch"); sends++; return { accepted: true };
};
const fetcher: typeof fetch = async (url, init) => {
  assert.equal(init?.redirect, "manual", "Workers supports manual redirect rejection");
  const api = String(url).endsWith("syncly-preview.json");
  if ((api && mode === "api-redirect") || (!api && mode === "html-redirect")) return new Response(null, { status: 302, headers: { Location: "https://foreign.example/rejected" } });
  return api ? Response.json({ schema_version: 1, repository: "SynclyUS/api", pr: f.control.declaration.apiPr,
  available: true, latest_ready: true, status: "READY", failure: null, requested: { sha: f.control.declaration.apiCandidate, generation_id: "synthetic-generation" },
  session_id: f.control.preview.api.sessionId, expires_at: f.control.preview.api.expiresAt, deployed: mode === "deployment-changed" ? { ...f.control.preview.api.deployed, generation_id: "replacement" } : f.control.preview.api.deployed }) : new Response(mode === "html-changed" ? "changed" : "synthetic HTML");
};
const adapters = () => createRecordsPilotAdapters({ scope: f.scope, actions, now: () => clock, fetch: fetcher })!;
assert.equal(createRecordsPilotAdapters({ scope: { ...f.scope, workspaceId: "another" }, actions }), undefined);
const db = new DatabaseSync(":memory:");
try {
  for (const name of readdirSync(new URL("../../../migrations/", import.meta.url)).filter(n => n.endsWith(".sql")).sort()) db.exec(readFileSync(new URL(`../../../migrations/${name}`, import.meta.url), "utf8"));
  const registry = createSuiteRegistry(createSqliteSuiteRegistryStore(db), {scope:f.scope,canImport:true});
  await registry.importManifest(f.input.inventory, JSON.stringify(f.inventory.manifest));
  const bridge = () => createSuitePlanBridge({ scope: f.scope, store: createSqliteSuiteRegistryStore(db), prepare: async () => ({ status: "ready", input: f.input, policy: f.planningPolicy, inventory: f.inventory }), readHead: async () => head,
    readInventory: registry.read, ci: adapters(), now: () => clock });
  await bridge().plans.saveTrusted(f.control.declaration.pr, f.plan);
  assert.equal((await bridge().dispatch(f.plan.id, f.control.declaration.pr)).status, "delivered");
  assert.equal((await bridge().dispatch(f.plan.id, f.control.declaration.pr)).status, "duplicate"); assert.equal(sends, 1);
  const collected = await bridge().collect(f.plan.id, f.control.declaration.pr, f.request.requestId);
  assert.equal(collected.status, "recorded");
  assert.equal((await bridge().collect(f.plan.id, f.control.declaration.pr, f.request.requestId)).status, "duplicate");
  assert.equal((await bridge().ciReport(f.control.declaration.pr)).attempts[0].status, "passed");
  for (const next of ["html-changed", "deployment-changed", "baseline-failed", "api-redirect", "html-redirect"]) {
    mode = next; assert.equal((await bridge().ciReport(f.control.declaration.pr)).attempts[0].status, next === "baseline-failed" ? "blocked" : "invalidated", next);
  }
  for (const next of ["wrong-run", "duplicate-runs", "bot", "runner-changed"]) {
    mode = next; assert.equal((await bridge().collect(f.plan.id, f.control.declaration.pr, f.request.requestId)).status, "blocked", next);
  }
  mode = "result-deployment-changed";
  const stale = JSON.parse((await adapters().transport.readResult(f.request, new AbortController().signal))!);
  assert.notEqual(stale.after.deploymentId, f.request.environment.deploymentId, "a failed workflow can still report actual invalidated evidence");
  mode = "workflow-failed";
  await assert.rejects(adapters().transport.readResult(f.request, new AbortController().signal), /run_mismatch/, "a failed workflow cannot yield current all-passed evidence");
  mode = "normal"; head = "f".repeat(40);
  assert.equal((await bridge().ciReport(f.control.declaration.pr)).attempts[0].status, "superseded");
  head = f.request.identity.candidate.headCommit; clock += 300000;
  assert.equal((await bridge().dispatch(f.plan.id, f.control.declaration.pr)).status, "blocked"); assert.equal(sends, 1);
  await assert.rejects(validateRecordsControl({ ...f.control, policy: { ...f.control.policy, pilotVerified: false } }, f.scope, f.time));
  // The approving runner binds the standing job its own manifest names: records-preview, or registered-suites
  // after the rename. Either is admitted; any other job, or a mix, is not.
  const renamed = await recordsPilotFixture(f.time, "registered-suites");
  assert.ok(renamed.control.policy.runners.every(r => r.runner.job === "registered-suites"));
  await validateRecordsControl(f.control, f.scope, f.time);
  await validateRecordsControl(renamed.control, renamed.scope, renamed.time);
  const rebound = async (runners: typeof renamed.control.policy.runners) => {
    const policy = { ...renamed.control.policy, runners };
    return { ...renamed.control, policy, approval: { ...renamed.control.approval, policyDigest: await planningDigest(policy) } };
  };
  for (const job of ["preview-rehearsal", "synthetic"]) await assert.rejects(validateRecordsControl(await rebound(renamed.control.policy.runners.map(r => ({ ...r, runner: { ...r.runner, job } }))), renamed.scope, renamed.time), /records_control_identity_mismatch/);
  await assert.rejects(validateRecordsControl(await rebound(renamed.control.policy.runners.map((r, i) => i ? { ...r, runner: { ...r.runner, job: "records-preview" } } : r)), renamed.scope, renamed.time), /records_immutable_binding_changed/);
} finally { db.close(); }
const zip = (variant: string) => new Uint8Array(execFileSync("python3", ["-c", `import io,zipfile,sys
b=io.BytesIO()
with zipfile.ZipFile(b,'w',zipfile.ZIP_DEFLATED) as z:
 z.writestr('result.json' if sys.argv[1]!='path' else '../result.json','{"synthetic":true}' if sys.argv[1]!='large' else 'x'*10000)
 if sys.argv[1]=='many':z.writestr('other.json','{}')
sys.stdout.buffer.write(b.getvalue())`, variant]));
assert.equal(readActionsJsonZip(zip("normal"), "result.json", 1000), '{"synthetic":true}');
for (const mode of ["path", "large", "many"]) assert.throws(() => readActionsJsonZip(zip(mode), "result.json", 1000));
await assert.rejects(boundedBytes(new Response("x".repeat(1001)), 1000));
console.log("Records provider: synthetic authenticated Actions/approval/SQL bridge, all-three receipt, duplicates, source/deployment/baseline changes, bounds and expiry passed; no live CI claimed");
