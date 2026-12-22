import assert from "node:assert/strict";
import { test } from "node:test";
import { once } from "node:events";
import express from "express";
import { DatabaseSync } from "node:sqlite";
import { registerFindingPrReviewRoutes } from "./finding-pr-review.js";
import { createSqliteSuiteRegistryStore } from "./suite-registry-sqlite.js";
import { encryptJson } from "./cloudflare-storage.js";
import { githubUserReview, reviewSubmissionSchema } from "./github-user-review.js";
import { mergeRiskAppConfig } from "./merge-risk-fixture.js";

const sha = "a".repeat(40);
test("personal OAuth binds encrypted cookies, CSRF state and reviewer to the Bugspray actor", async () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE findings(id TEXT, archived_at TEXT); CREATE TABLE repro_runs(id TEXT, finding_id TEXT, verification_pull_request_url TEXT); CREATE TABLE settings(id INTEGER, github_installation_id INTEGER); CREATE TABLE audit_events(id TEXT, actor TEXT, action TEXT, target TEXT, status INTEGER, created_at TEXT);
    INSERT INTO findings VALUES('f',NULL); INSERT INTO repro_runs VALUES('r','f','https://github.com/northstar/portal/pull/1'); INSERT INTO settings VALUES(1,77);`);
  let actor = "alex", role = "admin", approvals = 0, service = false;
  const app = express(); app.use(express.json(), (_req,res,next) => {res.locals.bugsprayIdentity={id:actor,role}; res.locals.bugsprayServiceToken=service ? { id:"service" } : undefined; next();});
  registerFindingPrReviewRoutes(app,{store:createSqliteSuiteRegistryStore(db),origin:"http://localhost",key:Buffer.alloc(32,1).toString("base64url"),perform:async operation=>{
    if(operation.kind==="config")return {clientId:"app-client"};
    if(operation.kind==="exchange") {assert.equal(operation.verifier.length,64);return {token:"private-review-token",expiresIn:3600};}
    if(operation.kind==="user")return {login:"alex-github"};
    if(operation.kind==="context")return {login:operation.login,headSha:sha,isAuthor:false};
    if (operation.kind !== "submit") throw new Error("Unexpected operation");
    approvals++;assert.equal(operation.sha,sha);assert.equal(operation.login,"alex-github");assert.equal(operation.installationId,77);return {login:operation.login,reviewUrl:"https://github.com/northstar/portal/pull/1#pullrequestreview-1"};
  }});
  app.use((error: {status?:number;message:string},_req:express.Request,res:express.Response,_next:express.NextFunction)=>res.status(error.status||400).json({error:error.message}));
  const server=app.listen(0,"127.0.0.1");await once(server,"listening");const base=`http://127.0.0.1:${(server.address() as {port:number}).port}`;
  const cookie=(response:Response)=>response.headers.getSetCookie().map(c=>c.split(";")[0]).join("; ");
  try {
    const start=await fetch(base+"/api/github-review/connect",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({returnTo:"/next/findings/1"})});
    const auth=new URL((await start.json() as {url:string}).url);assert.equal(auth.searchParams.get("redirect_uri"),"http://localhost/api/github-review/callback");assert.equal(auth.searchParams.get("code_challenge_method"),"S256");const flow=cookie(start);assert.ok(!flow.includes("alex"));
    const callback=base+"/api/github-review/callback?code=code&state="+auth.searchParams.get("state");
    assert.equal((await fetch(callback.replace("state=","state=wrong"),{headers:{Cookie:flow},redirect:"manual"})).status,401);
    actor="someone-else";assert.equal((await fetch(callback,{headers:{Cookie:flow},redirect:"manual"})).status,401);actor="alex";
    const connected=await fetch(callback,{headers:{Cookie:flow},redirect:"manual"});assert.equal(connected.status,303);const session=cookie(connected);assert.ok(!session.includes("private-review-token"));assert.match(connected.headers.get("set-cookie")!,/HttpOnly/);
    async function approve(reviewer="alex-github", review={event:"APPROVE",body:""}) {return fetch(base+"/api/repro-runs/r/review-pull-request",{method:"POST",headers:{Cookie:session,"Content-Type":"application/json"},body:JSON.stringify({expectedHeadSha:sha,reviewer,review,expectedPullRequestUrl:"https://github.com/northstar/portal/pull/1"})});}
    service=true;assert.equal((await approve()).status,403);service=false;
    const foreign = await encryptJson(Buffer.alloc(32,1).toString("base64url"), { origin:"https://other.example", actor:"alex", token:"private-review-token", login:"alex-github", expires:Date.now()+60000 });
    const foreignResponse = await fetch(base+"/api/repro-runs/r/review-pull-request",{method:"POST",headers:{Cookie:`bugspray_github_reviewer=${foreign}`,"Content-Type":"application/json"},body:JSON.stringify({expectedHeadSha:sha,reviewer:"alex-github",expectedPullRequestUrl:"https://github.com/northstar/portal/pull/1"})});
    assert.equal(foreignResponse.status,409);
    const disconnected=await fetch(base+"/api/github-review/session");assert.deepEqual(await disconnected.json(),{login:null});
    role="read_only";assert.equal((await approve()).status,403);role="reviewer";
    actor="other";assert.equal((await approve()).status,409);actor="alex";
    assert.equal((await approve("wrong-user")).status,409);assert.equal(approvals,0);
    db.exec("UPDATE repro_runs SET verification_pull_request_url='https://github.com/northstar/portal/pull/2'");
    assert.equal((await approve()).status,409);assert.equal(approvals,0);
    db.exec("UPDATE repro_runs SET verification_pull_request_url='https://github.com/northstar/portal/pull/1'");
    const context=await fetch(base+"/api/repro-runs/r/pull-request-review-context",{headers:{Cookie:session}});assert.deepEqual(await context.json(),{login:"alex-github",headSha:sha,isAuthor:false});
    assert.equal((await approve("alex-github",{event:"COMMENT",body:"  "})).status,400);
    assert.equal((await approve("alex-github",{event:"REQUEST_CHANGES",body:""})).status,400);
    const approved=await approve();assert.equal(approved.status,200);assert.ok(!(await approved.text()).includes("private-review-token"));assert.equal(approvals,1);
    assert.equal((await approve("alex-github",{event:"COMMENT",body:"The account filter workflow is clear."})).status,200);
    assert.equal((await approve("alex-github",{event:"REQUEST_CHANGES",body:"Please retain the filter after returning to the account list."})).status,200);
    assert.equal(approvals,3);
    assert.equal((await fetch(base+"/api/github-review/connect",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({returnTo:"https://evil.test"})})).status,400);
  }finally{server.close();db.close();}
});

test("GitHub reviews use the human token, all review outcomes and refuse stale heads or author decisions",async()=>{
  const original=globalThis.fetch;let head=sha,author="author",posted:unknown,revoked=false;
  const app=mergeRiskAppConfig();
  globalThis.fetch=async(input,init)=>{
    const url=String(input);
    if(url === "https://github.com/login/oauth/access_token") { assert.equal((init?.headers as Record<string,string>).Accept,"application/json"); return Response.json({access_token:"oauth-human-token",expires_in:3600}); }
    if(url.endsWith("/access_tokens"))return Response.json({token:"installation-token"});
    if(url.includes("/installation/repositories"))return Response.json({repositories:[{id:42,full_name:"northstar/portal",private:true}]});
    assert.equal((init?.headers as Record<string,string>).Authorization,"Bearer human-token");
    if(url.endsWith("/user"))return revoked?Response.json({message:"Bad credentials"},{status:401}):Response.json({login:"alex"});
    if(url.endsWith("/reviews")){posted=JSON.parse(String(init?.body));const event=(posted as {event:string}).event;return Response.json({state:event==="COMMENT"?"COMMENTED":event==="REQUEST_CHANGES"?"CHANGES_REQUESTED":"APPROVED",commit_id:sha,user:{login:"alex"},html_url:"https://github.com/northstar/portal/pull/1#pullrequestreview-1"});}
    return Response.json({state:"open",draft:false,head:{sha:head},user:{login:author}});
  };
  const config={clientId:"client",clientSecret:"secret",apiUrl:app.apiUrl,app};
  const operation={kind:"submit" as const,review:{event:"APPROVE" as const,body:""},installationId:77,token:"human-token",login:"alex",url:"https://github.com/northstar/portal/pull/1",sha};
  try{
    head="b".repeat(40);await assert.rejects(githubUserReview(config,operation),/commit changed/);assert.equal(posted,undefined);
    head=sha;author="alex";await assert.rejects(githubUserReview(config,operation),/only leave a comment/);assert.equal(posted,undefined);
    assert.equal((await githubUserReview(config,{...operation,kind:"context"})).isAuthor,true);
    await assert.rejects(githubUserReview(config,{...operation,review:{event:"REQUEST_CHANGES",body:"Please add a regression check."}}),/only leave a comment/);
    await githubUserReview(config,{...operation,review:{event:"COMMENT",body:"Author implementation notes."}});
    assert.deepEqual(posted,{event:"COMMENT",body:"Author implementation notes.",commit_id:sha});
    author="author";
    assert.equal((await githubUserReview(config,{...operation,kind:"context"})).isAuthor,false);
    for(const event of ["COMMENT","APPROVE","REQUEST_CHANGES"] as const) {
      const body=event==="APPROVE"?"":"Please preserve the selected account filter.";
      await githubUserReview(config,{...operation,review:{event,body}});
      assert.deepEqual(posted,{event,body,commit_id:sha});
    }
    for(const event of ["COMMENT","REQUEST_CHANGES"] as const) await assert.rejects(githubUserReview(config,{...operation,review:{event,body:"  "}}),/Invalid GitHub review request/);
    revoked=true;
    await assert.rejects(githubUserReview(config,operation),error=>{assert.equal((error as {status:number}).status,409);return true;});
    assert.equal(reviewSubmissionSchema.safeParse({event:"APPROVE",body:"x".repeat(8001)}).success,false);
    revoked=false;
    assert.equal((await githubUserReview(config,{kind:"exchange",code:"authorization-code",verifier:"a".repeat(64),redirectUri:"http://localhost/api/github-review/callback"})).token,"oauth-human-token");
    const markdown="    const filter = 'active';\n";
    await githubUserReview(config,{...operation,review:{event:"COMMENT",body:markdown}});
    assert.equal((posted as {body:string}).body,markdown);
  }finally{globalThis.fetch=original;}
});
