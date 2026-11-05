import assert from "node:assert/strict";
import { createAutomaticRecordsProvider } from "./automatic-pr-records.js";
import { recordsPilotFixture } from "./records-pilot-fixture.js";
import { readFileSync } from "node:fs";
import { suiteCiRequestId } from "./suite-ci.js";
import type { RecordsActions } from "./records-github-actions.js";
import type { SuiteCiRequest } from "../../shared/suite-ci.js";
const f = await recordsPilotFixture();
let enabled = true, stale = false, wrongActor = false, duplicate = false, outcome: "passed" | "failed" = "passed", markerSha = f.input.candidate.headCommit;
let publicationEvent: string | undefined = "pull_request_target", publicationArtifactReads = 0;
let dispatched = 0, checks = 0, request: SuiteCiRequest;
let authorization: unknown;
const p = { ...JSON.parse(readFileSync(new URL("../../../docs/examples/automatic-execution-policy.v1.json", import.meta.url), "utf8")), enabled: true, expiresAt: new Date(f.time+3600000).toISOString(), allowedApiPrs: [5600], defaultApiPr: 5600, dispatcher: { id: 123, login: "synthetic[bot]", type: "Bot" } };
const actor = p.dispatcher;
const run = { id: 30,path: ".github/workflows/e2e-evals.yml",event:"workflow_dispatch",head_sha:f.control.runnerCommit,head_branch:"main",display_title:"",status:"completed",conclusion:"success",run_attempt:1,repository:{id:341532874,full_name:"SynclyUS/snc-spa"},actor,triggering_actor:actor };
const actions: RecordsActions = async operation => {
  switch(operation.kind) {
    case "standing-policy": return { encoding: "base64", content: Buffer.from(JSON.stringify({...p,enabled})).toString("base64") };
    case "main": return {object:{sha:f.control.runnerCommit}};
    case "pr": return {number:f.control.declaration.pr,state:"open",draft:false,base:{ref:"main",repo:{id:341532874}},head:{sha:stale?"f".repeat(40):f.input.candidate.headCommit,repo:{id:341532874}}};
    case "preview-runs": return {workflow_runs:[{...run,event:publicationEvent,id:10,path:".github/workflows/pr-preview-deploy.yml",display_title:`SPA preview automatic PR ${f.control.declaration.pr}`} ]};
    case "baseline": return {workflow_runs:[{...run,path:".github/workflows/pr-build-main.yml",head_sha:f.input.candidate.headCommit}]};
    case "artifacts": return {artifacts: operation.runId===10 ? [{id:11,name:`spa-preview-${f.control.declaration.pr}-10`,expired:false,size_in_bytes:123},{id:12,name:"bugspray-preview-publication",expired:false,size_in_bytes:123}] : [{id:31,name:`records-ci-${request.requestId}`,expired:false,size_in_bytes:1000}]};
    case "artifact": if (operation.runId===10) publicationArtifactReads++; return {text:JSON.stringify(operation.file==="bugspray-preview.json"? {schemaVersion:1,candidate:markerSha,pullRequestNumber:f.control.declaration.pr,previewRunId:10,apiPr:5600} : {schemaVersion:1,authorization,request,result:{schemaVersion:1,requestId:request.requestId,attempt:1,runId:"30",runAttempt:1,artifactUrl:"https://github.com/SynclyUS/snc-spa/actions/runs/30/attempts/1",before:request.environment,after:request.environment,outcomes:request.suiteIds.map(suiteId=>({suiteId,status:outcome,tests:1,skipped:0,durationMs:1,detail:"Synthetic provider result"}))}})};
    case "dispatch-standing": dispatched++;return{accepted:true};
    case "suite-check": checks++;return{accepted:true};
    case "runs": return {workflow_runs:Array.from({length:duplicate?2:1},(_,i)=>({...run,id:30+i,display_title:`Records request ${request.requestId}`,actor:wrongActor?{...actor,id:999}:actor}))};
    default: throw new Error("unexpected synthetic operation");
  }
};
const provider = createAutomaticRecordsProvider({actions,now:()=>f.time,fetch:async(input)=>String(input).includes(".well-known")? Response.json({schema_version:1,repository:"SynclyUS/api",pr:5600,available:true,latest_ready:true,status:"READY",failure:null,requested:{sha:f.control.declaration.apiCandidate,generation_id:"synthetic-generation"},deployed:f.control.preview.api.deployed,expires_at:f.control.preview.api.expiresAt,session_id:f.control.preview.api.sessionId}):new Response("synthetic HTML")});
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
outcome="failed";await assert.rejects(provider.publish(request.pullRequestNumber,f.input.candidate.headCommit,value.authorization.policyDigest,"passed",request));assert.equal(checks,1);outcome="passed";
wrongActor=true;await assert.rejects(provider.transport.readResult(request));wrongActor=false;
duplicate=true;await assert.rejects(provider.transport.readResult(request));duplicate=false;
markerSha="f".repeat(40);await assert.rejects(provider.transport.dispatch(request, new AbortController().signal));markerSha=f.input.candidate.headCommit;
stale=true;await assert.rejects(provider.transport.dispatch(request, new AbortController().signal));stale=false;
enabled=false;await assert.rejects(provider.transport.dispatch(request, new AbortController().signal));assert.equal(dispatched,1);
console.log("Automatic Records provider: independent main policy, pull_request_target-only publisher attestation, selected API, fresh baseline, full result/actor binding, failed evidence cannot publish success passed; no network/model/live execution");
