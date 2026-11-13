import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { requireSharedFixtureCleanup, requireReadonlySharedFixtureCleanup } from "./shared-fixture-evidence.js";
import { sharedRecordsDeclarationSchema } from "../../shared/devnext-default.js";
import { createAutomaticRecordsProvider } from "./automatic-pr-records.js";
import { recordsPilotFixture } from "./records-pilot-fixture.js";
import { readFileSync } from "node:fs";
import { suiteCiRequestId } from "./suite-ci.js";
import type { RecordsActions } from "./records-github-actions.js";
import type { SuiteCiRequest } from "../../shared/suite-ci.js";
import { RECORDS_STANDING_SUITES } from "../../shared/records-pilot.js";
import { standingExecutionPolicySchema } from "../../shared/automatic-pr.js";
import { planningDigest } from "./suite-planning.js";
const f = await recordsPilotFixture();
let explicitPair = false, pairedExpiry = f.control.preview.api.expiresAt, proofReads = 0;
let defaultMode = false, proofUnavailable = false, proofChanged = false, proofStale = false, fixturesMissing = false;
let enabled = true, stale = false, wrongActor = false, duplicate = false, outcome: "passed" | "failed" = "passed", markerSha = f.input.candidate.headCommit;
let publicationEvent: string | undefined = "pull_request_target", publicationArtifactReads = 0, publicationExpired = false, refreshInFlight = false, previewConclusion = "success";
let dispatched = 0, checks = 0, request: SuiteCiRequest;
let authorization: unknown, fixtureOverride: unknown;
// The runner commit's manifest: its standing job (per suite, to test disagreement) and repository.
let mainJobs: Record<string, string> = {}, mainJob = "records-preview", mainRepository = f.inventory.manifest.repository, manifestReads = 0;
const mainManifest = () => ({ ...f.inventory.manifest, repository: mainRepository, suites: f.inventory.manifest.suites.map(s => ({ ...s, runner: { ...s.runner, job: mainJobs[s.id] ?? mainJob } })) });
let p = { ...JSON.parse(readFileSync(new URL("../../../docs/examples/automatic-execution-policy.v1.json", import.meta.url), "utf8")), enabled: true, expiresAt: new Date(f.time+3600000).toISOString(), allowedApiPrs: [5600], defaultApiPr: 5600, dispatcher: { id: 123, login: "synthetic[bot]", type: "Bot" } };
const actor = p.dispatcher;
const run = { id: 30,path: ".github/workflows/e2e-evals.yml",event:"workflow_dispatch",head_sha:f.control.runnerCommit,head_branch:"main",display_title:"",status:"completed",conclusion:"success",run_attempt:1,created_at:new Date(f.time).toISOString(),repository:{id:341532874,full_name:"SynclyUS/snc-spa"},actor,triggering_actor:actor };
const actions: RecordsActions = async operation => {
  switch(operation.kind) {
    case "standing-policy": return { encoding: "base64", content: Buffer.from(JSON.stringify({...p,enabled})).toString("base64") };
    case "main": return {object:{sha:f.control.runnerCommit}};
    case "standing-manifest": assert.equal(operation.commit,f.control.runnerCommit,"The manifest is read at the exact runner commit"); manifestReads++; return { encoding: "base64", content: Buffer.from(JSON.stringify(mainManifest())).toString("base64") };
    case "run": return operation.runId===10?{...run,id:10,path:".github/workflows/pr-preview-deploy.yml",event:"pull_request_target",display_title:`SPA preview automatic PR ${f.control.declaration.pr}`}:{...run,id:operation.runId,path:operation.runId===999?".github/workflows/unrelated.yml":run.path,display_title:`Records request ${request.requestId}`};
    case "selection": return {commentId:1,backend:(defaultMode&&!explicitPair)?{kind:"dev-next",origin:"https://api.next.syncly-dev.net"}:{kind:"api-pr",apiPr:5600,origin:"https://api-pr-5600.syncly-dev.net"}};
    case "pr": return {number:f.control.declaration.pr,state:"open",draft:false,base:{ref:"main",repo:{id:341532874}},head:{sha:stale?"f".repeat(40):f.input.candidate.headCommit,repo:{id:341532874}}};
    case "preview-runs": return {workflow_runs:[...(refreshInFlight?[{...run,id:20,event:"pull_request_target",head_sha:f.input.candidate.headCommit,status:"in_progress",conclusion:null,path:".github/workflows/pr-preview-deploy.yml",display_title:`SPA preview refresh PR ${f.control.declaration.pr}`}]:[]),{...run,event:publicationEvent,id:10,head_sha:f.input.candidate.headCommit,conclusion:previewConclusion,path:".github/workflows/pr-preview-deploy.yml",display_title:`SPA preview automatic PR ${f.control.declaration.pr}`},
      // A skipped comment request from an older main: GitHub returns it only when asked for that older commit.
      {...run,id:40,event:"issue_comment",head_sha:"e".repeat(40),conclusion:"skipped",path:".github/workflows/pr-preview-deploy.yml",display_title:`SPA preview request PR ${f.control.declaration.pr}`}].filter(r=>r.head_sha===operation.headSha)};
    case "baseline": return {workflow_runs:[{...run,path:".github/workflows/pr-build-main.yml",head_sha:f.input.candidate.headCommit}]};
    case "artifacts": return {artifacts: operation.runId===10 ? publicationExpired ? [] : [{id:11,name:`spa-preview-${f.control.declaration.pr}-10`,expired:false,size_in_bytes:123},{id:12,name:"bugspray-preview-publication",expired:false,size_in_bytes:123}] : [{id:31,name:`records-ci-${request.requestId}`,expired:false,size_in_bytes:1000}]};
    case "artifact": if (operation.runId===10) publicationArtifactReads++; return {text:JSON.stringify(operation.file==="bugspray-preview.json"? {schemaVersion:defaultMode?2:1,candidate:markerSha,pullRequestNumber:f.control.declaration.pr,previewRunId:10,...(defaultMode?{backend:explicitPair?{kind:"api-pr",apiPr:5600,origin:"https://api-pr-5600.syncly-dev.net"}:{kind:"dev-next",origin:"https://api.next.syncly-dev.net"}}:{apiPr:5600})} : {schemaVersion:1,authorization,request,...(defaultMode&&!fixturesMissing?{fixtures:fixtureOverride??fixtures}:{}),result:{schemaVersion:1,requestId:request.requestId,attempt:1,runId:"30",runAttempt:1,artifactUrl:"https://github.com/SynclyUS/snc-spa/actions/runs/30/attempts/1",before:request.environment,after:request.environment,outcomes:request.suiteIds.map(suiteId=>({suiteId,status:outcome,tests:1,skipped:0,durationMs:1,detail:"Synthetic provider result"}))}})};
    case "dispatch-standing": dispatched++;return{accepted:true};
    case "suite-check": checks++;return{accepted:true};
    case "runs": return {workflow_runs:Array.from({length:duplicate?2:1},(_,i)=>({...run,id:30+i,display_title:`Records request ${request.requestId}`,actor:wrongActor?{...actor,id:999}:actor}))};
    default: throw new Error("unexpected synthetic operation");
  }
};
const fixtures = { schemaVersion: 2, profile: "uuid-owned-private-views-readonly-accounts/v1", receipts: f.request.suiteIds.map(suiteId=>{
  const leaseId=randomUUID(),prefix=`Syncly Pilot ${leaseId}`;
  const resources=[{kind:"column-config",id:randomUUID(),name:`${prefix} layout`,accessType:"private",cleanup:"deleted"},
    ...Array.from({length:suiteId==="records-private-view"?2:1},(_,i)=>({kind:"view",id:randomUUID(),name:`${prefix} view${i}`,accessType:"private",cleanup:"deleted"}))];
  return {suiteId,leaseId,prefix,identity:{tenant:"syncly",userId:f.control.declaration.userId},crmWriteback:{crm:"salesforce",enabled:true},selection:{mode:"existing-accounts-read-only",sampleSize:2,scopeCount:2,selectionDigest:"a".repeat(64),beforeDigest:"a".repeat(64),afterDigest:"a".repeat(64)},writeBoundary:"private-view-only/v1",journalPersisted:true,status:"cleaned",resources};
}) };
// Historical native receipts retain their strict disconnected-CRM and account ownership contract.
const nativeFixtures = { schemaVersion:1,profile:"uuid-owned-records/v1",receipts:fixtures.receipts.map(({selection:_selection,writeBoundary:_boundary,...receipt})=>({
  ...receipt,crmWriteback:{crm:null,enabled:false},resources:[...receipt.resources,...Array.from({length:2},()=>({kind:"account",id:randomUUID(),name:`${receipt.prefix} historical native account`,cleanup:"deleted"}))]
}))};
const fixtureIdentity={tenant:"syncly",userId:f.control.declaration.userId};
requireSharedFixtureCleanup(nativeFixtures,fixtureIdentity);
assert.throws(()=>requireSharedFixtureCleanup(fixtures,fixtureIdentity));
assert.throws(()=>requireReadonlySharedFixtureCleanup(nativeFixtures,fixtureIdentity));
// Receipts must cover the selection; extra cleaned receipts from a full-inventory runner remain admissible.
const smokeOnly={...fixtures,receipts:fixtures.receipts.filter(r=>r.suiteId==="syncly-smoke")};
requireReadonlySharedFixtureCleanup(smokeOnly,fixtureIdentity,["syncly-smoke"]);
requireReadonlySharedFixtureCleanup(fixtures,fixtureIdentity,["syncly-smoke"]);
assert.throws(()=>requireReadonlySharedFixtureCleanup(smokeOnly,fixtureIdentity,["syncly-smoke","records-filter"]),/shared_fixture_inventory_incomplete/);
assert.throws(()=>requireReadonlySharedFixtureCleanup(smokeOnly,fixtureIdentity),/shared_fixture_inventory_incomplete/);
const connectedNative=structuredClone(nativeFixtures);Object.assign(connectedNative.receipts[0].crmWriteback,{crm:"salesforce",enabled:true});
assert.throws(()=>requireSharedFixtureCleanup(connectedNative,fixtureIdentity),"Old native profile never admits active CRM");
for (const crmWriteback of [{crm:null,enabled:false},{crm:"salesforce",enabled:true},{crm:"salesforce",enabled:false},{crm:"hubspot",enabled:true}]) {
  const observed=structuredClone(fixtures);Object.assign(observed.receipts[0].crmWriteback,crmWriteback);
  requireReadonlySharedFixtureCleanup(observed,fixtureIdentity);
}
const providerOptions: Parameters<typeof createAutomaticRecordsProvider>[0] = {actions,now:()=>f.time,fetch:async(input)=>String(input).endsWith("/syncly-deployment.json") ? (proofReads++, proofUnavailable ? new Response(null,{status:503}) : Response.json({schemaVersion:1,kind:"dev-next",origin:"https://api.next.syncly-dev.net",repository:"SynclyUS/api",servedCommit:proofChanged?"f".repeat(40):f.control.declaration.apiCandidate,proof:"runtime-deployment-environment",deployedAt:new Date(f.time-120000).toISOString(),observedAt:new Date(f.time-(proofStale?120000:0)).toISOString()})) : String(input).endsWith("/health") ? Response.json({message:"OK",redis:"PONG"}) : String(input).includes(".well-known")? Response.json({schema_version:1,repository:"SynclyUS/api",pr:5600,available:true,latest_ready:true,status:"READY",failure:null,requested:{sha:f.control.declaration.apiCandidate,generation_id:"synthetic-generation"},deployed:f.control.preview.api.deployed,expires_at:pairedExpiry,session_id:f.control.preview.api.sessionId}):new Response("synthetic HTML")};
const provider = createAutomaticRecordsProvider(providerOptions);
const value = await provider.preview(f.control.declaration.pr,f.input.candidate.headCommit,f.control.runnerCommit);assert.ok(value);
const {requestId:_,...original}=f.request;
const body={...original,environment:value.environment,deliveryPolicyDigest:await (await import("./suite-planning.js")).planningDigest(value.policy)};
authorization=value.authorization;
request={...body,requestId:await suiteCiRequestId(body)};
await provider.transport.dispatch(request, new AbortController().signal);assert.equal(dispatched,1);
assert.ok(await provider.transport.readResult(request));
await provider.publish(request.pullRequestNumber,f.input.candidate.headCommit,value.authorization.policyDigest,"passed",request);assert.equal(checks,1);
// Same trusted-looking title/path/repository/artifact must not authorize a PR-controlled run.
for (const event of ["pull_request", "workflow_dispatch", undefined]) {
  publicationEvent=event;
  const before=publicationArtifactReads;
  await assert.rejects(provider.preview(request.pullRequestNumber,f.input.candidate.headCommit,f.control.runnerCommit));
  await assert.rejects(provider.transport.dispatch(request,new AbortController().signal));
  await assert.rejects(provider.publish(request.pullRequestNumber,f.input.candidate.headCommit,value.authorization.policyDigest,"passed",request));
  assert.equal(publicationArtifactReads,before,"Reject untrusted or missing event before reading its plausible artifact");
  assert.equal(dispatched,1,"Untrusted publication must not launch CI");
  assert.equal(checks,1,"Untrusted publication must not publish success");
}
publicationEvent="pull_request_target";
// Expired publication artifacts and a failed deployment of this commit both fail with a code, never wait an hour;
// a newer refresh still running is waited for instead.
for (const [expired, conclusion, code] of [[true, "success", "standing_preview_publication_expired"], [false, "failure", "standing_preview_failed"]] as const) {
  publicationExpired=expired;previewConclusion=conclusion;
  await assert.rejects(provider.preview(request.pullRequestNumber,f.input.candidate.headCommit,f.control.runnerCommit),new RegExp(`^Error: ${code}$`));
  refreshInFlight=true;
  assert.equal(await provider.preview(request.pullRequestNumber,f.input.candidate.headCommit,f.control.runnerCommit),null,"A newer refresh still running is waited for");
  publicationExpired=false;refreshInFlight=false;previewConclusion="success";
}
outcome="failed";await assert.rejects(provider.publish(request.pullRequestNumber,f.input.candidate.headCommit,value.authorization.policyDigest,"passed",request));assert.equal(checks,1);outcome="passed";
wrongActor=true;await assert.rejects(provider.transport.readResult(request));wrongActor=false;
duplicate=true;await assert.rejects(provider.transport.readResult(request));duplicate=false;
markerSha="f".repeat(40);await assert.rejects(provider.transport.dispatch(request, new AbortController().signal));markerSha=f.input.candidate.headCommit;
stale=true;await assert.rejects(provider.transport.dispatch(request, new AbortController().signal));stale=false;
// Shared default uses actual served image/source proof and UUID-owned cleanup, never an API PR.
p={...JSON.parse(readFileSync(new URL("../../../docs/examples/automatic-execution-policy.devnext.v2.json",import.meta.url),"utf8")),enabled:true,expiresAt:new Date(f.time+3600000).toISOString(),dispatcher:actor};
defaultMode=true;
const shared=await provider.preview(request.pullRequestNumber,f.input.candidate.headCommit,f.control.runnerCommit); assert.ok(shared);
assert.equal(shared.authorization.schemaVersion,2);
assert.equal("apiPr" in shared.authorization.declaration,false);
assert.equal("apiCandidate" in shared.authorization.declaration,false);
assert.equal(shared.environment.services[1].servedCommit,f.control.declaration.apiCandidate);
assert.equal(shared.authorization.declaration.fixtureProfile,"shared-dev-next-existing-records/v1");
assert.deepEqual(shared.environment.fixtures,[{id:"records-preview-api-crud",version:"v1"},{id:"shared-dev-next-existing-records",version:"v1"}]);
assert.match(shared.environment.services[1].revision,/^[a-f0-9]{64}$/);
const {requestId:_old,...oldBody}=request;
const sharedBody={...oldBody,environment:shared.environment,deliveryPolicyDigest:await (await import("./suite-planning.js")).planningDigest(shared.policy)};
request={...sharedBody,requestId:await suiteCiRequestId(sharedBody)};authorization=shared.authorization;
await provider.transport.dispatch(request,new AbortController().signal);assert.equal(dispatched,2);
await provider.publish(request.pullRequestNumber,f.input.candidate.headCommit,shared.authorization.policyDigest,"passed",request);assert.equal(checks,2);
const cancelled=new AbortController();cancelled.abort();
await assert.rejects(provider.transport.dispatch(request,cancelled.signal),{name:"AbortError"});
assert.equal(dispatched,2,"Even successful preview verification cannot dispatch after caller cancellation");
fixturesMissing=true;await assert.rejects(provider.transport.readResult(request));fixturesMissing=false;
fixtureOverride=nativeFixtures;await assert.rejects(provider.transport.readResult(request),"Historical native evidence cannot pass the existing-records collector");fixtureOverride=undefined;
for(const bad of ["failed","unknown"]) {fixtures.receipts[0].status=bad;await assert.rejects(provider.transport.readResult(request));}fixtures.receipts[0].status="cleaned";
proofUnavailable=true;await assert.rejects(provider.transport.dispatch(request,new AbortController().signal));proofUnavailable=false;
proofChanged=true;await assert.rejects(provider.transport.dispatch(request,new AbortController().signal));proofChanged=false;
proofStale=true;await assert.rejects(provider.transport.dispatch(request,new AbortController().signal));proofStale=false;
assert.equal(dispatched,2);assert.equal(checks,2);
requireReadonlySharedFixtureCleanup(fixtures,{tenant:"syncly",userId:f.control.declaration.userId});
for(const mutate of [
 (r:any)=>{r.receipts[0].resources[0].name="not-owned";}, (r:any)=>{r.receipts[0].resources[0].cleanup="unknown";},
 (r:any)=>{r.receipts[0].resources[1].id=r.receipts[0].resources[0].id;}, (r:any)=>{r.receipts[0].journalPersisted=false;},
 (r:any)=>{r.receipts[0].crmWriteback={crm:null,enabled:true};}, (r:any)=>{r.receipts[0].identity.userId="other-user";},
 (r:any)=>{r.receipts[0].resources.pop();},
 (r:any)=>{r.receipts[0].resources.push({kind:"account",id:randomUUID(),name:`${r.receipts[0].prefix} account`,cleanup:"deleted"});},
 (r:any)=>{r.receipts[0].selection.afterDigest="b".repeat(64);}, (r:any)=>{r.receipts[0].selection.scopeCount=3;},
 (r:any)=>{r.receipts[0].selection.recordIds=[randomUUID()];}, (r:any)=>{r.receipts[0].writeBoundary="account-write-allowed";},
 (r:any)=>{r.receipts.pop();}, (r:any)=>{r.receipts[1].suiteId=r.receipts[0].suiteId;},
 (r:any)=>{r.receipts[1].leaseId=r.receipts[0].leaseId;r.receipts[1].prefix=r.receipts[0].prefix;},
 (r:any)=>{r.receipts[0].resources[0].accessType="public";}, (r:any)=>{r.receipts[0].resources[0].cleanup="not_created";},
 (r:any)=>{r.receipts[0].selection.sampleSize=1;}, (r:any)=>{r.receipts[0].selection.beforeDigest="A".repeat(64);},
 (r:any)=>{r.receipts[0].accountNames=["must never upload existing names"];},
 (r:any)=>{r.schemaVersion=1;}, (r:any)=>{r.profile="uuid-owned-records/v1";}
]) {const changed=structuredClone(fixtures);mutate(changed);assert.throws(()=>requireReadonlySharedFixtureCleanup(changed,{tenant:"syncly",userId:f.control.declaration.userId}));}
assert.equal(sharedRecordsDeclarationSchema.safeParse({...shared.authorization.declaration,apiPr:5600}).success,false);
// Lease names carry the E2E Test marker before the lease ID; the bare historical label stays admissible.
const marked=structuredClone(fixtures);
for(const r of marked.receipts){const prefix=`E2E Test Syncly Pilot ${r.leaseId}`;for(const x of r.resources)x.name=x.name.replace(r.prefix,prefix);r.prefix=prefix;}
requireReadonlySharedFixtureCleanup(marked,fixtureIdentity);
const unmarked=structuredClone(marked);unmarked.receipts[0].prefix=`E2E Test ${unmarked.receipts[0].leaseId}`;
for(const x of unmarked.receipts[0].resources)x.name=x.name.replace(marked.receipts[0].prefix,unmarked.receipts[0].prefix);
assert.throws(()=>requireReadonlySharedFixtureCleanup(unmarked,fixtureIdentity),/shared_fixture_identity_or_cleanup_invalid/);
// Promoted suites prove cleanup with fixed-shape run-owned receipts: counts only, no names or record IDs.
const promoted=["syncly-smoke","tasks-completion-persistence","dashboard-layout-persistence"];
const runOwned=(suiteId:string)=>({schemaVersion:1,suiteId,runId:randomUUID(),namePrefix:"E2E Test",identity:{...fixtureIdentity},crmWriteback:{crm:"salesforce",enabled:true},ready:true,reserved:2,cleaned:2,status:"cleaned"});
const withRunOwned={...fixtures,runOwned:[...Array.from({length:3},()=>runOwned("tasks-completion-persistence")),runOwned("dashboard-layout-persistence")]};
requireReadonlySharedFixtureCleanup(withRunOwned,fixtureIdentity,promoted);
requireReadonlySharedFixtureCleanup(withRunOwned,fixtureIdentity);
assert.throws(()=>requireReadonlySharedFixtureCleanup(fixtures,fixtureIdentity,promoted),/shared_fixture_inventory_incomplete/);
assert.throws(()=>requireReadonlySharedFixtureCleanup({...withRunOwned,runOwned:withRunOwned.runOwned.slice(0,3)},fixtureIdentity,promoted),/shared_fixture_inventory_incomplete/);
for(const mutate of [
 (r:any)=>{r.ready=false;}, (r:any)=>{r.cleaned=1;}, (r:any)=>{r.reserved=0;r.cleaned=0;}, (r:any)=>{r.status="unknown";},
 (r:any)=>{r.identity.userId="other-user";}, (r:any)=>{r.namePrefix="Syncly Pilot";}, (r:any)=>{r.suiteId="syncly-smoke";},
 (r:any)=>{r.suiteId="dashboard-delete";}, (r:any)=>{r.crmWriteback={crm:null,enabled:true};}, (r:any)=>{r.recordIds=[randomUUID()];}
]) {const changed=structuredClone(withRunOwned);mutate(changed.runOwned[0]);assert.throws(()=>requireReadonlySharedFixtureCleanup(changed,fixtureIdentity,promoted));}
{const changed=structuredClone(withRunOwned);changed.runOwned[1].runId=changed.runOwned[0].runId;assert.throws(()=>requireReadonlySharedFixtureCleanup(changed,fixtureIdentity,promoted));}
// A main policy observing all nine binds nine standing-job runners; requests must carry exactly that inventory.
const threeSuitePolicy=p;
assert.equal(standingExecutionPolicySchema.safeParse({...p,observationSuiteIds:[...RECORDS_STANDING_SUITES].reverse()}).success,false);
assert.equal(standingExecutionPolicySchema.safeParse({...p,observationSuiteIds:RECORDS_STANDING_SUITES.slice(0,5)}).success,false);
assert.equal(standingExecutionPolicySchema.safeParse({...JSON.parse(readFileSync(new URL("../../../docs/examples/automatic-execution-policy.v1.json",import.meta.url),"utf8")),observationSuiteIds:RECORDS_STANDING_SUITES}).success,false,"Only the continuous v2 policy may widen observation");
p={...p,observationSuiteIds:[...RECORDS_STANDING_SUITES]};
const nine=await provider.preview(request.pullRequestNumber,f.input.candidate.headCommit,f.control.runnerCommit);assert.ok(nine);
assert.deepEqual(nine.policy.runners.map(r=>r.suiteId),RECORDS_STANDING_SUITES);
assert.ok(nine.policy.runners.every(r=>r.runner.job==="records-preview"&&r.runner.suite===r.suiteId));
await assert.rejects(provider.transport.dispatch(request,new AbortController().signal),"A three-suite request is stale once main observes nine");
const {requestId:_three,...threeBody}=request;
const nineBody={...threeBody,suiteIds:[...RECORDS_STANDING_SUITES],selectedSuiteIds:promoted,environment:nine.environment,deliveryPolicyDigest:await planningDigest(nine.policy)};
for (const selectedSuiteIds of [[...promoted,"dashboard-delete"],["syncly-smoke","syncly-smoke"],["tasks-completion-persistence"]]) {
  const b={...nineBody,selectedSuiteIds};await assert.rejects(provider.transport.dispatch({...b,requestId:await suiteCiRequestId(b)},new AbortController().signal));
}
request={...nineBody,requestId:await suiteCiRequestId(nineBody)};authorization=nine.authorization;
await provider.transport.dispatch(request,new AbortController().signal);assert.equal(dispatched,3);
await assert.rejects(provider.transport.readResult(request),/shared_fixture_inventory_incomplete/,"Promoted selections need run-owned cleanup receipts");
fixtureOverride=withRunOwned;assert.ok(await provider.transport.readResult(request));
await provider.publish(request.pullRequestNumber,f.input.candidate.headCommit,nine.authorization.policyDigest,"passed",request);assert.equal(checks,3);
fixtureOverride=undefined;p=threeSuitePolicy;
assert.equal(manifestReads,1,"A runner commit's manifest is read once per provider");
// The standing job is renamed records-preview -> registered-suites. Bindings follow the runner commit's manifest,
// so the tenant, the broker and the runner agree on either name; a request bound to the other name is refused.
{
  mainJob="registered-suites";
  const renamed=createAutomaticRecordsProvider(providerOptions);
  const next=await renamed.preview(f.control.declaration.pr,f.input.candidate.headCommit,f.control.runnerCommit);assert.ok(next);
  assert.ok(next.policy.runners.every(r=>r.runner.job==="registered-suites"&&r.runner.workflow===".github/workflows/e2e-evals.yml"&&r.runner.suite===r.suiteId));
  assert.deepEqual(next.policy.runners.map(r=>r.suiteId),value.policy.runners.map(r=>r.suiteId));
  assert.notEqual(await planningDigest(next.policy),await planningDigest(value.policy));
  const staleBody={...original,environment:next.environment,deliveryPolicyDigest:await planningDigest(value.policy)};
  await assert.rejects(renamed.transport.dispatch({...staleBody,requestId:await suiteCiRequestId(staleBody)},new AbortController().signal),/standing_policy_or_selection_changed/,"A records-preview binding is stale once the manifest names registered-suites");
  const renamedBody={...original,environment:next.environment,deliveryPolicyDigest:await planningDigest(next.policy)};
  const previous=authorization;authorization=next.authorization;
  await renamed.transport.dispatch({...renamedBody,requestId:await suiteCiRequestId(renamedBody)},new AbortController().signal);assert.equal(dispatched,4);
  authorization=previous;
  // The original three must name one accepted standing job; anything else refuses before dispatch.
  for (const [jobs,job,repository] of [[{"records-filter":"records-preview"},"registered-suites",mainRepository],[{},"preview-rehearsal",mainRepository],[{},"synthetic",mainRepository],[{"syncly-smoke":"records-preview "},"records-preview",mainRepository],[{},"registered-suites","synclyus/other-app"]] as const) {
    mainJobs={...jobs};mainJob=job;mainRepository=repository;
    await assert.rejects(createAutomaticRecordsProvider(providerOptions).preview(f.control.declaration.pr,f.input.candidate.headCommit,f.control.runnerCommit),/standing_runner_job_not_approved|standing_manifest_repository|ZodError|invalid/i);
  }
  // A refused manifest is not cached: the same provider reads it again once main is fixed.
  mainJobs={};mainJob="synthetic";mainRepository=f.inventory.manifest.repository;
  const retried=createAutomaticRecordsProvider(providerOptions);
  await assert.rejects(retried.preview(f.control.declaration.pr,f.input.candidate.headCommit,f.control.runnerCommit),/standing_runner_job_not_approved/);
  mainJob="registered-suites";assert.ok(await retried.preview(f.control.declaration.pr,f.input.candidate.headCommit,f.control.runnerCommit));
  mainJob="records-preview";
}
explicitPair=true;
const proofCount=proofReads;
const paired=await provider.preview(request.pullRequestNumber,f.input.candidate.headCommit,f.control.runnerCommit,true);assert.ok(paired);
assert.equal(paired.authorization.schemaVersion,2);assert.equal(paired.authorization.declaration.schemaVersion,3);
pairedExpiry=Math.floor(f.time/1000)+719;
await assert.rejects(provider.preview(request.pullRequestNumber,f.input.candidate.headCommit,f.control.runnerCommit,true),/remaining_lifetime/);
assert.ok(await provider.preview(request.pullRequestNumber,f.input.candidate.headCommit,f.control.runnerCommit,false),"Collection can finish an already dispatched unexpired pair without demanding a new 12-minute budget");
pairedExpiry=Math.floor(f.time/1000)-1;await assert.rejects(provider.preview(request.pullRequestNumber,f.input.candidate.headCommit,f.control.runnerCommit,false));
assert.equal(proofReads,proofCount,"Expired explicit pairing never falls back to Dev Next");
assert.deepEqual(await provider.workflowReference(10),{pullRequestNumber:f.control.declaration.pr});
assert.deepEqual(await provider.workflowReference(30),{requestId:request.requestId});
assert.equal(await provider.workflowReference(999),null);
run.conclusion="cancelled";assert.deepEqual(await provider.executionState(request),{state:"completed",failed:true});run.conclusion="success";
enabled=false;await assert.rejects(provider.transport.dispatch(request, new AbortController().signal));assert.equal(dispatched,4);
console.log("Automatic Records provider: independent main policy, pull_request_target-only publisher attestation, selected API/shared Dev Next, fresh source/baseline, read-only existing-account selection, private-only cleanup evidence, strict historical native separation, full result/actor binding, failed evidence cannot publish success passed; no network/model/live execution");
