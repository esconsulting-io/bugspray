import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { createSqliteSuiteRegistryStore } from "./suite-registry-sqlite.js";
import { AUTOMATIC_SETTLED_RETRY_MS, createAutomaticPrFlow, type AutomaticPrProviders } from "./automatic-pr.js";
import { recordsPilotFixture } from "./records-pilot-fixture.js";
import type { GitHubWebhookEvent } from "./github-webhook.js";
import { standingExecutionPolicyV1Schema, standingExecutionPolicyV2Schema, standingAuthorizationSchema } from "../../shared/automatic-pr.js";
import { planSuites, planningDigest } from "./suite-planning.js";
import { readPlanningCatalog } from "./suite-planning-catalog.js";
import type { SuiteCiRequest } from "../../shared/suite-ci.js";
import type { AutomaticPrCheckDetail } from "./automatic-pr-evidence.js";

async function fixture(version2=false) {
  const db = new DatabaseSync(":memory:");
  for (const name of readdirSync(new URL("../../../migrations/", import.meta.url)).filter(n=>n.endsWith(".sql")).sort()) db.exec(readFileSync(new URL(`../../../migrations/${name}`, import.meta.url), "utf8"));
  const store = createSqliteSuiteRegistryStore(db), f = await recordsPilotFixture();
  let time = f.time, planned = 0, dispatched = 0, available = false, failDispatch = false, failPlan = false, partial = false;
  const calls: boolean[] = [], checks: string[] = [];
  const published: {pr:number;state:string;reason?:string;detail?:AutomaticPrCheckDetail}[]=[];
  let environment = f.request.environment, deliveryPolicy = f.control.policy;
  const legacyPolicy = standingExecutionPolicyV1Schema.parse({ ...JSON.parse(readFileSync(new URL("../../../docs/examples/automatic-execution-policy.v1.json", import.meta.url), "utf8")), enabled: true,
    expiresAt: new Date(time+3600000).toISOString(), allowedApiPrs: [5600,5601], defaultApiPr: 5600, dispatcher: { id: 123, login: "synthetic[bot]", type: "Bot" } });
  let policy: ReturnType<typeof standingExecutionPolicyV1Schema.parse> | ReturnType<typeof standingExecutionPolicyV2Schema.parse> = version2 ? standingExecutionPolicyV2Schema.parse({...JSON.parse(readFileSync(new URL("../../../docs/examples/automatic-execution-policy.devnext.v2.json",import.meta.url),"utf8")),enabled:true,expiresAt:new Date(time+3600000).toISOString(),dispatcher:legacyPolicy.dispatcher}) : legacyPolicy;
  const snapshot = { number: f.control.declaration.pr, state: "open", draft: false, base: { ref: "main", repo: { id: 341532874 } }, head: { sha: f.input.candidate.headCommit, repo: { id: 341532874 } } };
  let previewReady = false, dispatchedRequest: SuiteCiRequest | null = null, main = f.control.runnerCommit;
  // Simulated merges to the runner's main, landing at the next matching provider read.
  const merges: { on: "preview" | "readResult"; to: string }[] = [];
  const merge = (on: "preview" | "readResult") => { const i = merges.findIndex(m => m.on === on); if (i >= 0) main = merges.splice(i, 1)[0].to; };
  const providers: AutomaticPrProviders = { installationId: 1,
    readPolicy: async () => ({ policy, runnerCommit: main }), readPr: async () => snapshot,
    plan: async (_pr,_candidate,allowModel) => { planned++; calls.push(allowModel); if (failPlan) { failPlan=false; throw new Error("synthetic interruption"); } return f.plan; },
    isCurrent: async () => true, readInventory: async () => f.inventory,
    preview: async (_pr,_candidate,revision) => { merge("preview"); if (revision !== main) throw new Error("standing_runner_main_changed"); if (!previewReady) return null; return { environment, policy: { ...deliveryPolicy, revision },
      authorization: standingAuthorizationSchema.parse({ kind: "standing-policy", schemaVersion: policy.schemaVersion, policyId: policy.policyId, policyDigest: await planningDigest(policy), declaration: { ...f.control.declaration, approvalReference: `standing-policy:${policy.policyId}:${await planningDigest(policy)}` } }) }; },
    attest: async request => ({ observedAt: new Date(time).toISOString(), expiresAt: new Date(time+60000).toISOString(), ready: true, environment: request.environment }),
    publish: async (pr,_sha,_digest,state,_request,reason,detail) => { checks.push(state); published.push({pr,state,reason,detail}); },
    transport: { dispatch: async request => { dispatched++; dispatchedRequest=request; if (failDispatch) throw new Error("synthetic ambiguous dispatch"); }, readResult: async request => { merge("readResult"); if (request.trustedAdapterRevision !== main) throw new Error("standing_runner_main_changed"); return available ? JSON.stringify({ schemaVersion: 1, requestId: request.requestId, attempt: 1,
      runId: "123", runAttempt: 1, artifactUrl: "https://github.com/synclyus/snc-spa/actions/runs/123", before: request.environment, after: request.environment,
      outcomes: request.suiteIds.slice(0,partial?1:3).map(suiteId=>({ suiteId,status:"passed",tests:1,skipped:0,durationMs:1,detail:"Synthetic offline evidence" })) }) : null; } }
  };
  const flow = createAutomaticPrFlow(store, providers, ()=>time);
  const event: GitHubWebhookEvent = { action: "opened", installationId: 1, repositoryId: 341532874, repository: f.scope.repository, pullRequestNumber: snapshot.number,
    headSha: snapshot.head.sha, pullRequestUrl: "https://github.com/SynclyUS/snc-spa/pull/3660", trigger: "ignored", reason: null, triggerSource: null, triggeredBy: "synthetic" };
  const state = () => String(db.prepare("SELECT state FROM automatic_pr_work WHERE pull_request_number=?").get(snapshot.number)?.state);
  return { db, f, flow, providers, event, snapshot, state, calls, checks, policy, published,
    metrics: ()=>({ planned,dispatched,dispatchedRequest }), preview: ()=>{previewReady=true;}, pendingSelection: ()=>{previewReady=false;}, pair: ()=>{
      environment={...environment,deploymentId:"paired-api-publication",services:environment.services.map(v=>v.service==="api"?{...v,revision:`sha256:${"e".repeat(64)}`,servedCommit:"f".repeat(40)}:v)};
      deliveryPolicy={...deliveryPolicy,compatibility:[{service:"api",revision:`sha256:${"e".repeat(64)}`,evidenceDigest:"f".repeat(64)}]};previewReady=true;
    }, mergeMain: (on?: "preview" | "readResult", to = "c".repeat(40)) => { if (on) merges.push({ on, to }); else main = to; return to; }, result: ()=>{available=true;}, partial: ()=>{partial=true;}, failDispatch: ()=>{failDispatch=true;}, failPlan: ()=>{failPlan=true;}, disable: ()=>{policy={...policy,enabled:false};}, expire: ()=>{time+=3600001;}, advance: ()=>{time+=1000;}, later: (ms: number)=>{time+=ms;} };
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
  // A docs-only change under model_final, with the reviewed policy's nonRuntimePaths, passes with no preview or CI run.
  const withId = async <T extends { id: string }>(plan: T) => { const { id: _id, ...body } = plan; return { ...plan, id: await planningDigest(body) }; };
  const narrowed = async (x: Awaited<ReturnType<typeof fixture>>, paths: string[], narrowing: Record<string, unknown>) =>
    withId({ ...x.f.plan, input: { ...x.f.plan.input, changes: paths.map(path => ({ status: "modified" as const, path })) }, narrowing: { mode: "model_final", applied: false, droppedSuites: [], notApplied: [], ...narrowing } } as typeof x.f.plan);
  const run = async (paths: string[], narrowing: Record<string, unknown> = {}, nonRuntimePaths: string[] | null = ["docs/**", "**/*.md"]) => {
    const x = await fixture(true);
    if (nonRuntimePaths) Object.assign(x.policy, { nonRuntimePaths });
    const plan = await narrowed(x, paths, narrowing);
    x.providers.plan = async () => plan;
    x.preview(); await x.flow.onEvent(x.event, "pull_request"); await x.flow.reconcile();
    return x;
  };
  const docs = await run(["docs/guide.md", "README.md"]);
  try {
    assert.equal(docs.state(), "passed"); assert.equal(docs.metrics().dispatched, 0);
    const pass = docs.published.at(-1)!;
    assert.equal(pass.state, "passed"); assert.equal(pass.detail?.cause, "no_runtime_change");
    assert.equal(pass.detail?.planner?.selected.length, 0); assert.equal(pass.detail?.planner?.narrowing?.nonRuntime, true);
  } finally { docs.db.close(); }
  // Anything else dispatches as before: a code file, shadow mode, a blocked narrowing, no reviewed list.
  for (const [paths, narrowing, list] of [[["docs/guide.md", "src/main.ts"], {}, undefined], [["docs/guide.md"], { mode: "shadow" }, undefined],
    [["docs/guide.md"], { notApplied: ["planner_output_unavailable"] }, undefined], [["docs/guide.md"], {}, null]] as const) {
    const x = await run([...paths], narrowing, list === null ? null : ["docs/**", "**/*.md"]);
    try { assert.equal(x.metrics().dispatched, 1, JSON.stringify([paths, narrowing, list])); assert.ok(!x.checks.includes("passed")); } finally { x.db.close(); }
  }
}
{
  const x = await fixture();
  try { x.disable(); assert.equal((await x.flow.onEvent(x.event,"pull_request")).status,"disabled"); assert.equal(x.metrics().planned,0); } finally {x.db.close();}
}
for (const mutate of [(x:Awaited<ReturnType<typeof fixture>>)=>{x.snapshot.draft=true;}, (x:Awaited<ReturnType<typeof fixture>>)=>{x.snapshot.base.ref="dev";}, (x:Awaited<ReturnType<typeof fixture>>)=>{x.snapshot.head.repo.id=123;}, (x:Awaited<ReturnType<typeof fixture>>)=>{x.snapshot.state="closed";}]) {
  const x=await fixture(); try {mutate(x);assert.equal((await x.flow.onEvent(x.event,"pull_request")).status,"ineligible_or_superseded");await x.flow.reconcile();assert.equal(x.metrics().dispatched,0);}finally{x.db.close();}
}
{
  // A saved plan whose input changed (e.g. acceptance text edited on the same commit) is planned with the model again,
  // up to three model plans per candidate, instead of dropping to the whole trusted fallback.
  const x=await fixture();try{
    await x.flow.onEvent(x.event,"pull_request");await x.flow.reconcile();
    x.providers.isCurrent=async()=>false;await x.flow.reconcile(x.snapshot.number);
    assert.deepEqual(x.calls,[true,true],"a stale plan is replanned with the model");
    const insert=x.db.prepare("INSERT INTO suite_plans (workspace_id,repository,product_id,pull_request_number,plan_id,candidate_commit,plan_json,created_at,record_token) VALUES (?,?,?,?,?,?,?,?,?)");
    for(const i of [1,2,3])insert.run(x.f.scope.workspaceId,x.f.scope.repository,x.f.scope.productId,x.snapshot.number,String(i).repeat(64),x.snapshot.head.sha,JSON.stringify({modelVersion:"synthetic-model"}),new Date(0).toISOString(),`t${i}`);
    await x.flow.reconcile(x.snapshot.number);
    assert.deepEqual(x.calls,[true,true,false],"after three model plans for one candidate, replanning is deterministic");
  }finally{x.db.close();}
}
{
  const x=await fixture();try{x.failPlan();await x.flow.onEvent(x.event,"pull_request");await x.flow.reconcile();x.preview();await x.flow.reconcile(x.snapshot.number);assert.deepEqual(x.calls,[true,false],"interrupted planning cannot reserve a second model call");assert.equal(x.metrics().dispatched,1);}finally{x.db.close();}
}
{
  const x=await fixture();try{x.preview();x.failDispatch();await x.flow.onEvent(x.event,"pull_request");await x.flow.reconcile();await x.flow.reconcile();assert.equal(x.metrics().dispatched,1,"ambiguous delivery must not be resent");assert.equal(x.state(),"collecting");assert.ok(!x.checks.includes("passed"));}finally{x.db.close();}
}
{
  const x=await fixture();try{x.preview();x.result();x.partial();await x.flow.onEvent(x.event,"pull_request");await x.flow.reconcile();assert.equal(x.state(),"failed");assert.ok(!x.checks.includes("passed"));}finally{x.db.close();}
}
{
  const x=await fixture(true);
  try {
    let boundRequest: string | undefined;
    const publish=x.providers.publish;
    x.providers.publish=async(pr,sha,digest,state,request,reason)=>{
      if(state==="pending") boundRequest=request?.requestId;
      if(state==="passed") assert.equal(request?.requestId,boundRequest,"A result must bind the current pending check before completion, including duplicate selector wakeups");
      await publish(pr,sha,digest,state,request,reason);
    };
    x.providers.readSelection=async()=>({commentId:900,backend:{kind:"dev-next",origin:"https://api.next.syncly-dev.net"}});
    x.preview();x.result();await x.flow.onEvent(x.event,"pull_request");await x.flow.reconcile();
    assert.equal(x.state(),"passed");
    const event={...x.event,commentId:900,previewSelectionRequested:true};
    for(let duplicate=0;duplicate<2;duplicate++) {
      await x.flow.onEvent(event,"issue_comment");await x.flow.reconcile();
      assert.equal(x.state(),"passed","Repeated same-selector events recover the current verified result");
      assert.equal(x.metrics().dispatched,1,"Repeated selector events do not execute the immutable request again");
    }
    const count=x.checks.length;await x.flow.reconcile();
    assert.deepEqual(x.checks.slice(count),[],"Routine reconciliation leaves a passed check alone instead of re-verifying it");
  } finally {x.db.close();}
}
{
  const x=await fixture();try{await x.flow.onEvent(x.event,"pull_request");x.snapshot.head.sha="f".repeat(40);await x.flow.reconcile();assert.equal(x.state(),"superseded");assert.equal(x.metrics().dispatched,0);}finally{x.db.close();}
}
{
  const x=await fixture();try{x.expire();assert.equal((await x.flow.onEvent(x.event,"pull_request")).status,"disabled");}finally{x.db.close();}
}
{
  const x=await fixture(true);try{
    x.preview();x.result();await x.flow.onEvent(x.event,"pull_request");await x.flow.reconcile();assert.equal(x.state(),"passed");
    const original=x.metrics().dispatchedRequest!.requestId;
    x.providers.readSelection=async()=>({commentId:77,backend:{kind:"api-pr",apiPr:5601}});x.pendingSelection();
    const selection={...x.event,action:"created",headSha:null,previewSelectionRequested:true,commentId:77};
    await x.flow.onEvent(selection,"issue_comment");assert.equal(x.checks.at(-1),"pending");
    await x.flow.reconcile();assert.equal(x.metrics().dispatched,1,"Pending new pairing cannot reuse default green or dispatch old environment");assert.equal(x.state(),"waiting_preview");
    x.pair();await Promise.all([x.flow.reconcile(),createAutomaticPrFlow((await import("./suite-registry-sqlite.js")).createSqliteSuiteRegistryStore(x.db),x.providers,()=>x.f.time).reconcile()]);assert.equal(x.metrics().dispatched,2);assert.equal(x.state(),"passed");
    assert.notEqual(x.metrics().dispatchedRequest!.requestId,original);assert.equal(x.db.prepare("SELECT COUNT(*) AS n FROM suite_ci_deliveries WHERE receipt_json IS NOT NULL").get()!.n,2);
    await x.flow.onEvent(selection,"issue_comment");await x.flow.reconcile();assert.equal(x.metrics().dispatched,2,"Replayed selection and identical environment cannot duplicate execution");
    const report=await x.flow.report(x.snapshot.number);assert.equal(report!.attempts.filter(r=>r.status==="passed").length,1);assert.equal(report!.attempts.find(r=>r.request.requestId===original)!.status,"superseded");
  }finally{x.db.close();}
}
for (const blocker of ["stale_candidate_input_inventory_or_policy", "current_identity_unavailable"]) {
  const x = await fixture();
  try {
    const plan = x.providers.plan;
    x.providers.plan = async (...args) => ({ ...(await plan(...args))!, blockers: [blocker] });
    x.preview(); await x.flow.onEvent(x.event, "pull_request"); await x.flow.reconcile();
    assert.equal(x.state(), "waiting_plan", "Changed planning inputs must retry without dispatch or a red check");
    assert.equal(x.metrics().dispatched, 0); assert.ok(!x.checks.includes("failed"));
    assert.equal(x.db.prepare("SELECT reason FROM automatic_pr_work").get()!.reason, blocker);
    x.providers.plan = plan; x.result(); await x.flow.reconcile();
    assert.equal(x.state(), "passed"); assert.equal(x.metrics().dispatched, 1);
    assert.deepEqual(x.calls, [true, false], "Retry recollects a fresh plan without reserving another model call");
  } finally { x.db.close(); }
}
{
  const x = await fixture(true);
  try {
    x.policy.expiresAt = null;
    x.providers.plan = async () => ({ ...x.f.plan, blockers: ["stale_candidate_input_inventory_or_policy"] });
    x.preview(); await x.flow.onEvent(x.event, "pull_request"); await x.flow.reconcile();
    x.later(3600001); await x.flow.reconcile();
    assert.equal(x.state(), "blocked"); assert.equal(x.published.at(-1)!.detail?.cause, "automatic_wait_timeout");
    assert.equal(x.metrics().dispatched, 0, "Repeated edits cannot extend the planning deadline");
  } finally { x.db.close(); }
}
{
  const x = await fixture();
  try {
    x.providers.plan = async () => ({ ...x.f.plan, blockers: ["stale_candidate_input_inventory_or_policy", "catalog_unavailable", "Bearer private-value"], selectedSuites: [] });
    x.preview(); await x.flow.onEvent(x.event, "pull_request"); await x.flow.reconcile();
    assert.equal(x.state(), "blocked"); assert.equal(x.metrics().dispatched, 0);
    assert.deepEqual(x.published.at(-1)!.detail?.blockers, ["stale_candidate_input_inventory_or_policy", "catalog_unavailable", "invalid_plan_blocker", "automatic_plan_missing_mandatory_suites"]);
    assert.ok(!JSON.stringify(x.published).includes("private-value"), "Only bounded safe codes are published");
  } finally { x.db.close(); }
}
{
  // A manifest that maps more workflows than the bounded catalog read (120 > CATALOG_PLANNING_LIMITS.workflows):
  // the real reader and planner broaden to the whole trusted fallback, and those catalog blockers must not stop it.
  const ids = Array.from({ length: 120 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`);
  const fx = await recordsPilotFixture();
  const suites = fx.inventory.manifest.suites.map((s, i) => ({ ...s, workflowIds: ids.slice(i * 40, i * 40 + 40) }));
  const inventory = { ...fx.inventory, manifest: { ...fx.inventory.manifest, suites } };
  const catalog = await readPlanningCatalog({
    resolveCurrentWorkflows: async ({ productId, workflowIds }) => ({ productId, items: workflowIds.map(workflowId => ({ workflowId, status: "unavailable" as const })) }),
    resolveWorkflowDefinitions: async () => { throw new Error("No definition read without a resolved summary"); }
  }, inventory);
  assert.equal(catalog.status, "budget_exhausted"); assert.equal(catalog.omittedWorkflowCount, 20);
  const broadened = await planSuites({ input: { ...fx.input, catalog }, policy: fx.plan.policy, readInventory: async () => inventory, readCatalog: async () => catalog,
    planner: { status: "unavailable", reason: "sampling_host_unavailable" } });
  assert.ok(broadened.blockers.includes("catalog_budget_exhausted") && broadened.blockers.includes("catalog_reference_unavailable"), broadened.blockers.join());
  assert.equal(broadened.fallback, true); assert.ok(broadened.decisions.includes("broaden:catalog_gaps"));
  assert.deepEqual(broadened.selectedSuites.map(s => s.suiteId).sort(), [...broadened.policy.fallbackSuiteIds].sort());
  {
    const x = await fixture();
    try {
      x.providers.plan = async () => broadened;
      x.preview(); await x.flow.onEvent(x.event, "pull_request"); await x.flow.reconcile();
      assert.equal(x.metrics().dispatched, 1, "A plan running every trusted fallback suite dispatches despite catalog budget blockers");
      assert.equal(x.state(), "collecting");
      assert.deepEqual([...x.metrics().dispatchedRequest!.selectedSuiteIds].sort(), [...broadened.policy.fallbackSuiteIds].sort());
    } finally { x.db.close(); }
  }
  const dropped = broadened.policy.fallbackSuiteIds.find(id => !broadened.policy.smokeSuiteIds.includes(id))!;
  for (const narrowed of [{ ...broadened, fallback: false }, { ...broadened, selectedSuites: broadened.selectedSuites.filter(s => s.suiteId !== dropped) }]) {
    const x = await fixture();
    try {
      x.providers.plan = async () => narrowed;
      x.preview(); await x.flow.onEvent(x.event, "pull_request"); await x.flow.reconcile();
      assert.equal(x.state(), "blocked", "Catalog gaps still block a plan that does not run the whole trusted fallback");
      assert.equal(x.metrics().dispatched, 0);
      assert.ok(x.published.at(-1)!.detail?.blockers?.includes("catalog_budget_exhausted"));
    } finally { x.db.close(); }
  }
}
for(const failed of [true,false]) {
  const x=await fixture();try{x.preview();x.providers.executionState=async()=>({state:"completed",failed});await x.flow.onEvent(x.event,"pull_request");await x.flow.reconcile();assert.equal(x.state(),"failed","Completed workflow without valid result must finish non-green, including cancellation/failure");assert.equal(x.checks.at(-1),"failed");
    const last=x.published.at(-1)!;assert.equal(last.reason,"ci_failed_or_missing_evidence");assert.equal(last.detail?.cause,failed?"ci_run_failed_or_untrusted":"ci_result_not_readable_after_run_completed","A red check names why it is red");assert.deepEqual(last.detail?.suites?.map(s=>s.suiteId).sort(),[...x.f.request.suiteIds].sort(),"A red check lists every registered suite");}finally{x.db.close();}
}
{
  // A preview that never qualifies must reach a bounded non-green result, not stay in progress forever.
  const x=await fixture();try{x.policy.expiresAt=new Date(x.f.time+86400000).toISOString();
    await x.flow.onEvent(x.event,"pull_request");await x.flow.reconcile();assert.equal(x.state(),"waiting_preview");
    for(let i=0;i<5;i++){x.advance();await x.flow.reconcile();}
    assert.equal(x.state(),"waiting_preview","Repeated passes do not restart or end the wait early");assert.equal(x.checks.at(-1),"pending");
    x.expire();await x.flow.reconcile();
    assert.equal(x.state(),"blocked");assert.deepEqual(x.published.at(-1),{pr:x.snapshot.number,state:"failed",reason:"current_evidence_unavailable_or_invalid",detail:{cause:"automatic_wait_timeout",blockers:["waiting_for_preview"]}});
    x.advance();await x.flow.reconcile();assert.equal(x.state(),"blocked","A still-missing preview stays timed out");assert.notEqual(x.checks.at(-1),"pending","No new in-progress check while still missing");
    assert.equal(x.metrics().dispatched,0);
    x.advance();await x.flow.reconcile();assert.equal(x.metrics().dispatched,0,"The sweep leaves a settled check until its retry is due");
    x.preview();await x.flow.reconcile(x.snapshot.number);assert.equal(x.metrics().dispatched,1,"The preview's wake still runs the suites");assert.equal(x.state(),"collecting");
    assert.equal(x.db.prepare("SELECT waiting_since FROM automatic_pr_work").get()!.waiting_since,null,"Dispatch ends the wait");
  }finally{x.db.close();}
}
{
  // A transient GitHub failure keeps what the check shows instead of replacing it with an unexpected error.
  const x=await fixture();try{x.policy.expiresAt=new Date(x.f.time+86400000).toISOString();
    await x.flow.onEvent(x.event,"pull_request");await x.flow.reconcile();assert.equal(x.state(),"waiting_preview");
    const preview=x.providers.preview;let cause="records_github_rate_limited";x.providers.preview=async()=>{throw new Error(cause);};
    x.advance();await x.flow.reconcile();assert.equal(x.state(),"waiting_preview","A transient failure keeps waiting");assert.equal(x.checks.at(-1),"pending");
    x.expire();await x.flow.reconcile();assert.equal(x.state(),"blocked","The wait deadline still applies");assert.equal(x.published.at(-1)!.detail?.cause,"automatic_wait_timeout");
    for(cause of ["records_github_http_403","records_artifact_not_ready","provider_timeout"]){x.advance();await x.flow.reconcile();assert.equal(x.state(),"blocked");assert.equal(x.published.at(-1)!.detail?.cause,"automatic_wait_timeout",`${cause} does not replace the failure`);}
    cause="synthetic interruption";x.later(AUTOMATIC_SETTLED_RETRY_MS+1);await x.flow.reconcile();assert.equal(x.published.at(-1)!.detail?.cause,"unexpected_error","Uncoded errors still surface");
    x.providers.preview=preview;x.preview();x.later(AUTOMATIC_SETTLED_RETRY_MS+1);await x.flow.reconcile();assert.equal(x.metrics().dispatched,1,"The sweep's settled retry runs the suites once GitHub recovers, even without a wake");
  }finally{x.db.close();}
}
{
  // A transient GitHub failure while the suites run keeps the check pending until the evidence deadline.
  const x=await fixture();try{x.policy.expiresAt=new Date(x.f.time+86400000).toISOString();x.preview();
    await x.flow.onEvent(x.event,"pull_request");await x.flow.reconcile();assert.equal(x.state(),"collecting");
    const executionState=x.providers.executionState;let cause="records_github_http_502";x.providers.executionState=async()=>{throw new Error(cause);};
    for(cause of ["records_github_http_502","records_github_rate_limited","records_artifact_not_ready"]){x.advance();await x.flow.reconcile();assert.ok(["dispatching","collecting"].includes(String(x.state())),`${cause} keeps the suites in flight`);assert.equal(x.checks.at(-1),"pending",`${cause} does not fail the check`);}
    x.providers.executionState=executionState;x.result();x.advance();await x.flow.reconcile();assert.equal(x.state(),"passed","The suites' result still lands once GitHub recovers");assert.equal(x.metrics().dispatched,1);
  }finally{x.db.close();}
  const y=await fixture();try{y.policy.expiresAt=new Date(y.f.time+86400000).toISOString();y.preview();
    await y.flow.onEvent(y.event,"pull_request");await y.flow.reconcile();assert.equal(y.state(),"collecting");
    y.providers.executionState=async()=>{throw new Error("records_github_http_502");};
    y.expire();await y.flow.reconcile();assert.equal(y.state(),"blocked","A GitHub failure past the evidence deadline still fails the check");assert.equal(y.checks.at(-1),"failed");
  }finally{y.db.close();}
}
{
  // A runner merge starts a fresh wait instead of inheriting an old one.
  const x=await fixture();try{x.policy.expiresAt=new Date(x.f.time+86400000).toISOString();x.preview();
    await x.flow.onEvent(x.event,"pull_request");await x.flow.reconcile();assert.equal(x.state(),"collecting");
    x.expire();x.pendingSelection();x.mergeMain("preview");await x.flow.reconcile();assert.equal(x.state(),"waiting_preview");
    x.advance();await x.flow.reconcile();assert.equal(x.state(),"waiting_preview","Re-plan after a runner merge gets its own deadline");
  }finally{x.db.close();}
}
// snc-spa PRs 3635-3640 got a new hour-long pending check after every main merge although their checks had already failed.
for (const failed of [true, false]) {
  const x=await fixture();try{x.policy.expiresAt=new Date(x.f.time+86400000).toISOString();
    await x.flow.onEvent(x.event,"pull_request");await x.flow.reconcile();assert.equal(x.state(),"waiting_preview");
    if (failed) {
      x.expire();await x.flow.reconcile();assert.equal(x.checks.at(-1),"failed");const before=x.checks.length;
      x.mergeMain("preview");await x.flow.reconcile(x.snapshot.number);
      assert.equal(x.state(),"blocked");assert.ok(!x.checks.slice(before).includes("pending"),"A runner merge does not reopen a failed check");
      x.preview();x.result();x.advance();await x.flow.reconcile(x.snapshot.number);assert.equal(x.metrics().dispatched,1,"A failed check still runs once its preview's wake arrives");
    } else {
      x.later(1800000);x.mergeMain("preview");await x.flow.reconcile();assert.equal(x.state(),"waiting_preview");
      x.later(1800001);await x.flow.reconcile();assert.equal(x.state(),"blocked","A runner merge does not extend a wait's deadline");
      assert.equal(x.published.at(-1)?.detail?.cause,"automatic_wait_timeout");
    }
  }finally{x.db.close();}
}
{
  const x=await fixture();try{x.policy.expiresAt=new Date(x.f.time+86400000).toISOString();x.preview();x.providers.executionState=async()=>({state:"pending",failed:false});await x.flow.onEvent(x.event,"pull_request");await x.flow.reconcile();x.expire();await x.flow.reconcile();assert.equal(x.state(),"failed","Ambiguous/no-result request must reach bounded non-green evidence deadline");assert.equal(x.metrics().dispatched,1);}finally{x.db.close();}
}
{
  const x=await fixture();try{
    const inventory=Array.from({length:48},(_,i)=>({...structuredClone(x.snapshot),number:100+i}));
    inventory.slice(0,3).forEach(v=>{v.draft=true;});inventory.slice(3,5).forEach(v=>{v.head.repo.id=123;});
    const pages:number[]=[];x.providers.listOpenPrs=async(page)=>{pages.push(page);return inventory.slice((page-1)*25,page*25);};
    x.providers.readPr=async(pr)=>({...x.snapshot,number:pr});x.providers.plan=async()=>null;x.providers.planningBlockers=()=>["inventory_missing"];
    await x.flow.reconcile();x.advance();await x.flow.reconcile();
    assert.deepEqual(pages,[1,2]);assert.equal(x.db.prepare("SELECT COUNT(*) AS n FROM automatic_pr_work").get()!.n,43,"Backfill actual trusted list snapshots only, excluding draft/fork");
    assert.ok(x.db.prepare("SELECT cycle_completed_at FROM automatic_pr_discovery").get()!.cycle_completed_at);
    assert.ok(x.published.some(r=>r.state==="failed"&&r.reason==="candidate_inventory_missing_or_invalid"),"Old missing manifests get actionable non-green diagnosis");
    x.providers.plan=async(pr)=>pr===99999?x.f.plan:null;x.providers.planningBlockers=(pr)=>pr===99999?[]:["inventory_missing"];x.preview();x.result();
    await x.flow.onEvent({...x.event,pullRequestNumber:99999},"pull_request");await x.flow.reconcile(99999);assert.equal(x.metrics().dispatched,1,"Target wakeup must run new valid PR before rotating old blocked backlog");
  }finally{x.db.close();}
}
{
  const x=await fixture();try{x.policy.expiresAt=new Date(x.f.time+86400000).toISOString();x.preview();x.result();await x.flow.onEvent(x.event,"pull_request");await x.flow.reconcile();x.expire();await x.flow.reconcile();assert.equal(x.state(),"passed","Evidence timeout must not invalidate a verified current passed receipt");assert.equal(x.metrics().dispatched,1);}finally{x.db.close();}
}
{
  const x=await fixture();try{x.providers.workflowPr=async()=>x.snapshot.number;
    assert.equal((await x.flow.onWorkflow({installationId:999,repositoryId:341532874,repository:x.f.scope.repository,runId:30})).status,"ignored");
    const wake={installationId:1,repositoryId:341532874,repository:x.f.scope.repository,runId:30};
    assert.equal((await x.flow.onWorkflow(wake)).status,"scheduled");assert.equal(x.metrics().planned,0,"Signed completion schedules durable work without sampling inline");
    await x.flow.reconcile(x.snapshot.number);await x.flow.onWorkflow(wake);await x.flow.reconcile(x.snapshot.number);assert.equal(x.metrics().planned,1);
  }finally{x.db.close();}
}
{
  // snc-spa PR 3822 sat 16 minutes with a ready preview: settled rows of other PRs filled the sweep and spent
  // GitHub's rate limit re-verifying themselves, and the preview's wake was dropped on a rate-limited read.
  const x=await fixture();try{x.policy.expiresAt=new Date(x.f.time+86400000).toISOString();
    await x.flow.onEvent(x.event,"pull_request");await x.flow.reconcile();assert.equal(x.state(),"waiting_preview");
    const old=new Date(x.f.time-86400000).toISOString();
    for(let i=0;i<12;i++) x.db.prepare("INSERT INTO automatic_pr_work (workspace_id,repository,product_id,pull_request_number,candidate_commit,policy_digest,created_at,updated_at,state,reason) SELECT workspace_id,repository,product_id,?,candidate_commit,policy_digest,?,?,?,'synthetic' FROM automatic_pr_work WHERE pull_request_number=?").run(10+i,old,old,i%2?"failed":"passed",x.snapshot.number);
    const reads:number[]=[];const readPr=x.providers.readPr;x.providers.readPr=async pr=>{reads.push(pr);return readPr(pr);};
    x.preview();x.advance();await x.flow.reconcile();assert.equal(x.metrics().dispatched,1,"In-flight work is not starved by a backlog of settled checks");
    assert.ok(!reads.some(pr=>pr>=10&&pr<22&&pr%2===0),"A passed check is final and never re-verified by the sweep");
    reads.length=0;x.advance();await x.flow.reconcile();assert.ok(!reads.some(pr=>pr>=10&&pr<22),"Settled checks wait for their retry window");
    x.db.prepare("UPDATE automatic_pr_work SET lease_token='other',lease_expires_at=? WHERE pull_request_number=?").run(new Date(x.f.time+86400000*2).toISOString(),x.snapshot.number);
    assert.equal(await x.flow.reconcile(x.snapshot.number),"retry","A wake that finds its PR mid-evaluation asks the queue to come back");
    const readPolicy=x.providers.readPolicy;x.providers.readPolicy=async()=>{throw new Error("records_github_rate_limited");};x.providers.workflowPr=async(_id,run)=>(run as {pr:number}).pr;
    assert.deepEqual(await x.flow.onWorkflow({installationId:1,repositoryId:341532874,repository:x.f.scope.repository,runId:31,run:{pr:x.snapshot.number}}),{status:"scheduled",pullRequestNumber:x.snapshot.number},"A rate-limited GitHub cannot drop a workflow wake");
    x.providers.readPolicy=readPolicy;
  }finally{x.db.close();}
}
{
  // snc-spa PR 3825: main moved during the preview's wake, and the re-plan then sat until the next cron tick.
  const x=await fixture(true);try{
    await x.flow.onEvent(x.event,"pull_request");await x.flow.reconcile();assert.equal(x.state(),"waiting_preview");
    x.preview();x.mergeMain("preview");
    assert.equal(await x.flow.reconcile(x.snapshot.number),"retry","A re-plan inside a wake asks the queue to come straight back");
    assert.equal(await x.flow.reconcile(x.snapshot.number),"done");assert.equal(x.metrics().dispatched,1,"The retried wake dispatches against the new main");
  }finally{x.db.close();}
}
{
  // snc-spa PR 3825 went red 28s after its run finished: the result was read while GitHub still listed the
  // run in progress, and the state read just after it already said completed.
  const x=await fixture();try{let done=false;x.preview();
    x.providers.executionState=async()=>({state:done?"completed":"pending",failed:false});
    const readResult=x.providers.transport.readResult;x.providers.transport.readResult=async(request,signal)=>{if(!done){done=true;return null;}x.result();return readResult(request,signal);};
    await x.flow.onEvent(x.event,"pull_request");await x.flow.reconcile();
    assert.equal(x.state(),"collecting","A run that completes between the two reads is still being collected");assert.ok(!x.checks.includes("failed"));
    await x.flow.reconcile(x.snapshot.number);assert.equal(x.state(),"passed");
  }finally{x.db.close();}
}
for (const on of [undefined, "preview", "readResult"] as const) {
  // snc-spa #3735 merged to main 13s before PR 3731's check went red: a moved runner main is stale work, never a PR failure.
  // Standing-request/v2 admission is what allows a second request for the same plan.
  const x=await fixture(true);try{
    const passed: SuiteCiRequest[]=[];const publish=x.providers.publish;
    x.providers.publish=async(pr,sha,digest,state,request,reason,detail)=>{if(state==="passed")passed.push(request!);await publish(pr,sha,digest,state,request,reason,detail);};
    x.preview();await x.flow.onEvent(x.event,"pull_request");await x.flow.reconcile();assert.equal(x.state(),"collecting");
    const original=x.metrics().dispatchedRequest!;x.result();
    const moved=x.mergeMain(on);await x.flow.reconcile();
    assert.ok(!x.checks.includes("failed"),`A main merge during ${on ?? "collection"} keeps the check pending`);
    if (on) { assert.equal(x.state(),"waiting_preview");assert.equal(x.checks.at(-1),"pending");assert.equal(x.metrics().dispatched,1); await x.flow.reconcile(); }
    assert.equal(x.metrics().dispatched,2,"The next wake re-dispatches against the new main");
    assert.equal(x.metrics().dispatchedRequest!.trustedAdapterRevision,moved);assert.notEqual(x.metrics().dispatchedRequest!.requestId,original.requestId);
    assert.equal(x.state(),"passed");assert.deepEqual(passed.map(r=>r.trustedAdapterRevision),[moved],"Old-runner evidence never publishes success");
    await x.flow.reconcile();assert.equal(x.metrics().dispatched,2,"A settled re-plan does not dispatch again");
    assert.equal((await x.flow.report(x.snapshot.number))!.attempts.find(a=>a.request.requestId===original.requestId)!.status,"superseded");
  }finally{x.db.close();}
}
{
  // The full sweep ends with the after-sweep step (merge-risk revisits); a targeted wake does not run it,
  // and its failure never changes the sweep's result.
  const x = await fixture();
  try {
    const { createSqliteSuiteRegistryStore } = await import("./suite-registry-sqlite.js");
    let swept = 0;
    const flow = createAutomaticPrFlow(createSqliteSuiteRegistryStore(x.db), { ...x.providers, afterSweep: async () => { swept++; } });
    assert.equal(await flow.reconcile(), "done"); assert.equal(swept, 1, "the full sweep runs the after-sweep step once");
    await flow.reconcile(x.snapshot.number); assert.equal(swept, 1, "a targeted wake does not");
    const failing = createAutomaticPrFlow(createSqliteSuiteRegistryStore(x.db), { ...x.providers, afterSweep: async () => { throw new Error("merge_risk_sweep_failed"); } });
    assert.equal(await failing.reconcile(), "done", "an after-sweep failure never changes the sweep's result");
  } finally { x.db.close(); }
}
console.log("Automatic PR orchestration: durable per-environment dedupe, same-SHA selection transition, resumable open-PR discovery, bounded terminal failures, restart fallback, readiness join, scope/eligibility, expiry, supersession, ambiguous delivery, full-three result collection, runner-main moves re-plan instead of failing passed without reopening failed checks or extending waits; synthetic providers, no model or live executions");
