import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { createSqliteSuiteRegistryStore } from "./suite-registry-sqlite.js";
import { createAutomaticPrFlow, type AutomaticPrProviders } from "./automatic-pr.js";
import { recordsPilotFixture } from "./records-pilot-fixture.js";
import type { GitHubWebhookEvent } from "./github-webhook.js";
import { standingExecutionPolicySchema } from "../../shared/automatic-pr.js";
import { planningDigest } from "./suite-planning.js";
import type { SuiteCiRequest } from "../../shared/suite-ci.js";

async function fixture() {
  const db = new DatabaseSync(":memory:");
  for (const name of readdirSync(new URL("../../../migrations/", import.meta.url)).filter(n=>n.endsWith(".sql")).sort()) db.exec(readFileSync(new URL(`../../../migrations/${name}`, import.meta.url), "utf8"));
  const store = createSqliteSuiteRegistryStore(db), f = await recordsPilotFixture();
  let time = f.time, planned = 0, dispatched = 0, available = false, failDispatch = false, failPlan = false, partial = false;
  const calls: boolean[] = [], checks: string[] = [];
  let policy = standingExecutionPolicySchema.parse({ ...JSON.parse(readFileSync(new URL("../../../docs/examples/automatic-execution-policy.v1.json", import.meta.url), "utf8")), enabled: true,
    expiresAt: new Date(time+3600000).toISOString(), allowedApiPrs: [5600], defaultApiPr: 5600, dispatcher: { id: 123, login: "synthetic[bot]", type: "Bot" } });
  const snapshot = { number: f.control.declaration.pr, state: "open", draft: false, base: { ref: "main", repo: { id: 341532874 } }, head: { sha: f.input.candidate.headCommit, repo: { id: 341532874 } } };
  let previewReady = false, dispatchedRequest: SuiteCiRequest | null = null;
  const providers: AutomaticPrProviders = { installationId: 1,
    readPolicy: async () => ({ policy, runnerCommit: f.control.runnerCommit }), readPr: async () => snapshot,
    plan: async (_pr,_candidate,allowModel) => { planned++; calls.push(allowModel); if (failPlan) { failPlan=false; throw new Error("synthetic interruption"); } return f.plan; },
    isCurrent: async () => true, readInventory: async () => f.inventory,
    preview: async () => { if (!previewReady) return null; return { environment: f.request.environment, policy: f.control.policy,
      authorization: { kind: "standing-policy", schemaVersion: 1, policyId: policy.policyId, policyDigest: await planningDigest(policy), declaration: { ...f.control.declaration, approvalReference: `standing-policy:${policy.policyId}:${await planningDigest(policy)}` } } }; },
    attest: async request => ({ observedAt: new Date(time).toISOString(), expiresAt: new Date(time+60000).toISOString(), ready: true, environment: request.environment }),
    publish: async (_pr,_sha,_digest,state) => { checks.push(state); },
    transport: { dispatch: async request => { dispatched++; dispatchedRequest=request; if (failDispatch) throw new Error("synthetic ambiguous dispatch"); }, readResult: async request => available ? JSON.stringify({ schemaVersion: 1, requestId: request.requestId, attempt: 1,
      runId: "123", runAttempt: 1, artifactUrl: "https://github.com/synclyus/snc-spa/actions/runs/123", before: request.environment, after: request.environment,
      outcomes: request.suiteIds.slice(0,partial?1:3).map(suiteId=>({ suiteId,status:"passed",tests:1,skipped:0,durationMs:1,detail:"Synthetic offline evidence" })) }) : null }
  };
  const flow = createAutomaticPrFlow(store, providers, ()=>time);
  const event: GitHubWebhookEvent = { action: "opened", installationId: 1, repositoryId: 341532874, repository: f.scope.repository, pullRequestNumber: snapshot.number,
    headSha: snapshot.head.sha, pullRequestUrl: "https://github.com/SynclyUS/snc-spa/pull/3660", trigger: "ignored", reason: null, triggerSource: null, triggeredBy: "synthetic" };
  const state = () => String(db.prepare("SELECT state FROM automatic_pr_work").get()?.state);
  return { db, f, flow, providers, event, snapshot, state, calls, checks, policy,
    metrics: ()=>({ planned,dispatched,dispatchedRequest }), preview: ()=>{previewReady=true;}, result: ()=>{available=true;}, partial: ()=>{partial=true;}, failDispatch: ()=>{failDispatch=true;}, failPlan: ()=>{failPlan=true;}, disable: ()=>{policy={...policy,enabled:false};}, expire: ()=>{time+=3600001;}, advance: ()=>{time+=1000;} };
}
{
  const x = await fixture();
  try {
    for (const action of ["opened","reopened","ready_for_review","synchronize"]) assert.equal((await x.flow.onEvent({...x.event,action},"pull_request")).status,"scheduled");
    await Promise.all([x.flow.reconcile(), createAutomaticPrFlow((await import("./suite-registry-sqlite.js")).createSqliteSuiteRegistryStore(x.db),x.providers).reconcile()]);
    assert.equal(x.metrics().planned,1); assert.equal(x.metrics().dispatched,0); assert.equal(x.state(),"waiting_preview");
    x.preview(); await x.flow.reconcile(); assert.equal(x.metrics().dispatched,1); assert.equal(x.state(),"collecting");
    await x.flow.onEvent(x.event,"pull_request"); await x.flow.reconcile(); assert.equal(x.metrics().dispatched,1); assert.equal(x.metrics().planned,1);
    x.result(); await x.flow.reconcile(); assert.equal(x.state(),"passed"); assert.equal(x.checks.at(-1),"passed");
    assert.equal(x.metrics().dispatchedRequest?.suiteIds.length,3); assert.ok(x.metrics().dispatchedRequest?.selectedSuiteIds.includes("syncly-smoke"));
    x.snapshot.head.sha="f".repeat(40); assert.equal((await x.flow.report(x.snapshot.number))?.attempts[0].status,"superseded");
  } finally { x.db.close(); }
}
{
  const x = await fixture();
  try { x.disable(); assert.equal((await x.flow.onEvent(x.event,"pull_request")).status,"disabled"); assert.equal(x.metrics().planned,0); } finally {x.db.close();}
}
for (const mutate of [(x:Awaited<ReturnType<typeof fixture>>)=>{x.snapshot.draft=true;}, (x:Awaited<ReturnType<typeof fixture>>)=>{x.snapshot.base.ref="dev";}, (x:Awaited<ReturnType<typeof fixture>>)=>{x.snapshot.head.repo.id=123;}, (x:Awaited<ReturnType<typeof fixture>>)=>{x.snapshot.state="closed";}]) {
  const x=await fixture(); try {mutate(x);assert.equal((await x.flow.onEvent(x.event,"pull_request")).status,"ineligible_or_superseded");await x.flow.reconcile();assert.equal(x.metrics().dispatched,0);}finally{x.db.close();}
}
{
  const x=await fixture();try{x.failPlan();await x.flow.onEvent(x.event,"pull_request");await x.flow.reconcile();x.preview();await x.flow.reconcile();assert.deepEqual(x.calls,[true,false],"interrupted planning cannot reserve a second model call");assert.equal(x.metrics().dispatched,1);}finally{x.db.close();}
}
{
  const x=await fixture();try{x.preview();x.failDispatch();await x.flow.onEvent(x.event,"pull_request");await x.flow.reconcile();await x.flow.reconcile();assert.equal(x.metrics().dispatched,1,"ambiguous delivery must not be resent");assert.equal(x.state(),"collecting");assert.ok(!x.checks.includes("passed"));}finally{x.db.close();}
}
{
  const x=await fixture();try{x.preview();x.result();x.partial();await x.flow.onEvent(x.event,"pull_request");await x.flow.reconcile();assert.equal(x.state(),"failed");assert.ok(!x.checks.includes("passed"));}finally{x.db.close();}
}
{
  const x=await fixture();try{await x.flow.onEvent(x.event,"pull_request");x.snapshot.head.sha="f".repeat(40);await x.flow.reconcile();assert.equal(x.state(),"superseded");assert.equal(x.metrics().dispatched,0);}finally{x.db.close();}
}
{
  const x=await fixture();try{x.expire();assert.equal((await x.flow.onEvent(x.event,"pull_request")).status,"disabled");}finally{x.db.close();}
}
console.log("Automatic PR orchestration: durable dedupe, restart fallback, readiness join, scope/eligibility, expiry, supersession, ambiguous delivery, full-three result collection passed; synthetic providers, no model or live executions");
