import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { directRecordsActions, recordsActionsOperationSchema } from "./records-github-actions.js";
import { recordsPilotFixture } from "./records-pilot-fixture.js";
import { AUTOMATIC_PR_CHECK } from "../../shared/automatic-pr.js";
const f=await recordsPilotFixture(), {privateKey}=generateKeyPairSync("rsa",{modulusLength:2048});
const actions=directRecordsActions({appId:"123",slug:"synthetic",privateKey:privateKey.export({type:"pkcs8",format:"pem"}).toString(),apiUrl:"https://synthetic-checks.invalid",webhookSecret:""},1,{id:341532874,fullName:"SynclyUS/snc-spa"});
const base={kind:"suite-check" as const,pr:f.request.pullRequestNumber,candidate:f.input.candidate.headCommit,policyDigest:"a".repeat(64)};
const externalId=`automatic-pr:v1:${base.pr}:${base.candidate}:${base.policyDigest}`;
type Check={id:number;name:string;external_id:string;status:string;conclusion:string|null;app:{id:number};output?:{summary:string;text?:string};details_url?:string};
let nextId=10, posts=0, patches=0, losePost=false, hidePost=false, retainBadCreate=false;
let checks:Check[]=[];
const seed=(conclusion:string)=>{checks=[{id:nextId++,name:AUTOMATIC_PR_CHECK,external_id:externalId,status:"completed",conclusion,app:{id:123}}];};
const original=globalThis.fetch;
globalThis.fetch=async(input,init)=>{
 const url=new URL(String(input));assert.equal(url.origin,"https://synthetic-checks.invalid");
 if(url.pathname.endsWith("/access_tokens"))return Response.json({token:"synthetic-checks-token"});
 assert.equal(new Headers(init?.headers).get("Authorization"),"Bearer synthetic-checks-token");
 if(url.pathname.endsWith("/check-runs")&&(!init?.method||init.method==="GET")){
  assert.equal(url.searchParams.get("app_id"),"123");assert.equal(url.searchParams.get("filter"),"latest");assert.equal(url.searchParams.get("per_page"),"100");
  return Response.json({check_runs:hidePost?[]:[...checks].reverse()});
 }
 const body=JSON.parse(String(init?.body));assert.equal(body.name,AUTOMATIC_PR_CHECK);assert.equal(body.conclusion===null,false,"Null conclusion is not a documented update parameter");
 if(init?.method==="POST"){
  posts++;const check:Check={...body,id:nextId++,app:{id:123},conclusion:body.conclusion??null};
  if(retainBadCreate){check.status="completed";check.conclusion="success";}
  checks.push(check);
  if(losePost){losePost=false;throw new Error("Synthetic response lost after acceptance");}
  return Response.json(check,{status:201});
 }
 assert.equal(init?.method,"PATCH");patches++;
 const check=checks.find(c=>c.id===Number(url.pathname.split("/").at(-1)))!;assert.ok(check);
 // Faithful observed behavior: omitted conclusion retains terminal completion even when
 // the caller asks for in_progress. Updating output alone cannot clear a prior success.
 const retained=check.status==="completed"&&body.status==="in_progress"&&!Object.hasOwn(body,"conclusion");
 Object.assign(check,body);if(retained){check.status="completed";check.conclusion=check.conclusion??"success";}
 return Response.json(check);
};
const publish=(state:"pending"|"passed"|"failed",request?:typeof f.request)=>actions({...base,state,...(request?{request}:{})},new AbortController().signal);
try{
 for(const terminal of ["success","failure"]){
  seed(terminal);const before=posts,old=checks[0];await publish("pending");
  assert.equal(posts,before+1);assert.equal(old.status,"completed");assert.equal(old.conclusion,terminal);
  assert.equal(checks.at(-1)!.status,"in_progress");assert.equal(checks.at(-1)!.conclusion,null);
  await publish("pending");assert.equal(posts,before+1,"duplicate unbound pending wakeup reuses current generation");
  await publish("pending",f.request);const bound=checks.at(-1)!;
  assert.equal(bound.external_id,`${externalId}:request:${f.request.requestId}`);
  await publish("passed",f.request);assert.equal(bound.conclusion,"success");
  await publish("pending",f.request);assert.equal(posts,before+1,"same verified immutable result is not reopened");
 }
 for (const count of [1, 2]) {
  seed("success");
  const request = { ...f.request, selectedSuiteIds: f.request.suiteIds.slice(0, count) };
  await publish("pending", request); await publish("passed", request);
  assert.match(checks.at(-1)!.output!.summary, new RegExp(`${count} selected suite${count === 1 ? "" : "s"} passed`));
  assert.ok(!checks.at(-1)!.output!.summary.includes("All three"));
 }
 seed("success");checks.push({...checks[0],id:999,app:{id:999}});await publish("pending");assert.notEqual(checks.at(-1)!.app.id,999,"foreign App identity is ignored even if server-side filtering fails");
 await publish("pending",f.request);await publish("passed",f.request);await publish("pending");
 const current=checks.at(-1)!;
 await assert.rejects(publish("passed",f.request),/superseded/);assert.equal(current.status,"in_progress","late old success cannot complete the new pending generation");
 const nextRequest={...f.request,requestId:"b".repeat(64)};
 await publish("pending",nextRequest);await assert.rejects(publish("passed",f.request),/superseded/);
 await publish("failed",nextRequest);assert.equal(checks.at(-1)!.conclusion,"failure");
 // A red check must say which step refused, not only that something did.
 const runUrl=`https://github.com/SynclyUS/snc-spa/actions/runs/42623011231/attempts/1`;
 await actions({...base,state:"failed",reason:"current_evidence_unavailable_or_invalid",detail:{cause:"standing_binding_changed",blockers:["ci_readiness_unavailable"],suites:[{suiteId:"syncly-smoke",status:"passed"}],runUrl},request:nextRequest},new AbortController().signal);
 const explained=checks.at(-1)!;assert.equal((explained.output as {title?:string}).title,"The preview or API changed while the suites were running","Title says what happened, not a code");
 assert.match(explained.output!.summary,/^### No usable test result for this commit\n\nThis is \*\*not a test failure\*\*\. Not caused by this PR: something changed while the suites were running\./,"Summary leads with whose problem it is");assert.match(explained.output!.summary,/\*\*Next step:\*\*/);
 assert.match(explained.output!.summary,/`standing_binding_changed`/);assert.match(explained.output!.summary,/`ci_readiness_unavailable`/);assert.match(explained.output!.summary,/\| `syncly-smoke` \| ✅ passed \|/);
 assert.equal(explained.details_url,runUrl,"Details link opens the exact suite run, not the Bugspray homepage");
 const reportUrl=`https://syncly.bugspray.io/automatic-checks/${base.pr}/${base.candidate}`;
 await actions({...base,state:"failed",reason:"current_evidence_unavailable_or_invalid",detail:{cause:"standing_runner_main_changed",runUrl,reportUrl},request:nextRequest},new AbortController().signal);
 const linked=checks.at(-1)!;assert.equal(linked.details_url,runUrl,"Details opens the public run even when the tenant has a report page");
 assert.match(linked.output!.summary,/Your PR's tests did not fail/);assert.ok(linked.output!.summary.includes(`_Optional, for Bugspray account holders:_ [timeline and history on Bugspray](${reportUrl})`),"The Bugspray report is an optional extra");
 await actions({...base,state:"failed",reason:"baseline_missing_or_failed"},new AbortController().signal);
 assert.equal((checks.at(-1)!.output as {title?:string}).title,"PR Build Check failed for this commit");assert.match(checks.at(-1)!.output!.summary,/^\*\*Caused by this PR\.\*\*/);
 assert.throws(()=>recordsActionsOperationSchema.parse({...base,state:"failed",detail:{reportUrl:"https://evil.example/automatic-checks/1/"+"a".repeat(40)}}),"Only bugspray.io report pages are linked");
 assert.throws(()=>recordsActionsOperationSchema.parse({...base,state:"failed",detail:{cause:"Bearer ghs_secret https://evil.example"}}),"Free text never reaches a public check");
 assert.throws(()=>recordsActionsOperationSchema.parse({...base,state:"failed",detail:{runUrl:"https://evil.example/actions/runs/1"}}),"Only the Records run URL is linked");
 seed("success");losePost=true;const beforeLost=posts;await publish("pending");assert.equal(posts,beforeLost+1,"lost POST response is recovered by readback without another POST");
 seed("success");losePost=true;hidePost=true;const beforeUnknown=posts;
 await assert.rejects(publish("pending"),/create_unknown/);assert.equal(posts,beforeUnknown+1,"unknown creation does not repeat POST in the same operation");hidePost=false;
 await publish("pending");assert.equal(posts,beforeUnknown+1,"next wakeup observes accepted creation before mutating");
 seed("success");retainBadCreate=true;await assert.rejects(publish("pending"),/state_not_applied/);retainBadCreate=false;
 assert.ok(patches>0);
}finally{globalThis.fetch=original;}
console.log("Registered check generations: retained terminal mock, same-SHA pending isolation, exact request/App binding, stale result rejection, bounded duplicate/unknown POST recovery passed; no live writes");
