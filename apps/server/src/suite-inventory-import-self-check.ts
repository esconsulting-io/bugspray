import { createWorkerApp } from "./worker-app.js";
import { createAccessControl } from "./access.js";
import { tenantRoleAllowsRequest } from "./tenant-authorization.js";
import { checkAutomaticInventoryStore } from "./suite-inventory-import-contract.js";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFile, readdir } from "node:fs/promises";
import { generateKeyPairSync } from "node:crypto";
import express from "express";
import { once } from "node:events";
import { createCandidateInventoryImports, type InventoryProvider } from "./suite-inventory-import.js";
import { createSqliteSuiteRegistryStore } from "./suite-registry-sqlite.js";
import { createD1SuiteRegistryStore } from "./suite-registry-d1.js";
import { getGitHubManifestBlob, type GitHubManifestBlob } from "./github-app.js";
import { classifyGitHubWebhookEvent, githubWebhookSignature } from "./github-webhook.js";
import { receiveGitHubWebhook } from "./pr-gate.js";
import { registerInventoryReadRoute, registerLocalInventoryWebhook } from "./suite-inventory-routes.js";
import type { BugsprayBindings, SqlValue } from "./cloudflare-storage.js";
import { readInventoryProvider } from "./suite-inventory-provider.js";

const database = new DatabaseSync(":memory:");
for (const file of (await readdir(new URL("../../../migrations/", import.meta.url))).filter(f => f.endsWith(".sql")).sort()) database.exec(await readFile(new URL(`../../../migrations/${file}`, import.meta.url), "utf8"));
const store = createSqliteSuiteRegistryStore(database);
const productId = "11111111-1111-4111-8111-111111111111";
database.prepare("INSERT INTO products (id,name,name_key,version,author,created_at,updated_at) VALUES (?,?,?,1,'check','now','now')").run(productId,"Synthetic", "synthetic");
database.exec("UPDATE settings SET github_installation_id=123,github_repository_id=456,github_repository='example/synthetic-app' WHERE id=1");
const a = "a".repeat(40), b = "b".repeat(40), c = "c".repeat(40);
const manifest = await readFile(new URL("../../../docs/examples/suite-manifest.v1.json", import.meta.url), "utf8");
let head = a, reads = 0, unavailable = false;
let blob: GitHubManifestBlob = { status: "found", text: manifest };
const provider: InventoryProvider = {
  async getPullRequestHead() { if (unavailable) throw new Error("provider offline"); return { headSha: head }; },
  async readManifest(repo, candidate, path) { assert.equal(repo.id,456); assert.equal(candidate,head); assert.equal(path,".bugspray/suites.json"); reads++; return blob; }
};
const config = { workspaceId: "synthetic", productId };
const imports = createCandidateInventoryImports({ store, config, provider: async () => provider });
function payload(action = "opened", candidate = head) { return { action, installation: { id:123 }, repository: { id:456,full_name:"example/synthetic-app" }, pull_request: { number:7,html_url:"https://github.com/example/synthetic-app/pull/7",head: { sha:candidate } } }; }
function event(action = "opened", candidate = head) { return classifyGitHubWebhookEvent("pull_request",payload(action,candidate))!; }
assert.equal(event().trigger,"ignored", "opening PRs must not start expensive gate testing");
assert.equal((await imports.onEvent(event("labeled"),"pull_request")).status,"not_triggered");
assert.equal((await imports.onEvent(event(),"issue_comment")).status,"not_triggered");
assert.equal((await imports.onEvent({ ...event(), repositoryId:999 },"pull_request")).status,"ignored");
assert.equal(reads,0);
assert.equal(tenantRoleAllowsRequest("read_only","GET","/api/suite-inventories"),true);
assert.equal(tenantRoleAllowsRequest("read_only","POST","/api/suite-inventories"),false);
assert.equal((await imports.read(a,7,"other/repository")).status,"scope_mismatch");
const first = await imports.onEvent(event(),"pull_request");
assert.equal(first.status,"ready");
assert.equal((await imports.read(a,7)).inventory?.manifest.suites.length,2);
await Promise.all([imports.onEvent(event(),"pull_request"),imports.onEvent(event(),"pull_request")]);
assert.equal(reads,1,"ready retries reuse exact inventory");
assert.equal(database.prepare("SELECT COUNT(*) n FROM suite_inventory_snapshots").get()?.n,1);
head=b;
assert.equal((await imports.read(a,7)).freshness,"superseded");
assert.equal((await imports.onEvent(event("synchronize",a),"pull_request")).status,"superseded");
assert.equal(reads,1,"old events never fetch a newer mutable manifest");
assert.equal((await imports.onEvent(event("synchronize"),"pull_request")).status,"ready");
assert.notEqual((await imports.read(b,7)).inventory?.id,(await imports.read(a,7)).inventory?.id,"unchanged manifest creates candidate-bound snapshots");
head=c; unavailable=true;
assert.equal((await imports.onEvent(event(),"pull_request")).status,"provider_unavailable");
unavailable=false;
assert.equal((await imports.onEvent(event(),"pull_request")).status,"ready","transient failure recovers on retry");
for (const [index, bad] of ["{broken", JSON.stringify({ ...JSON.parse(manifest), suites:[JSON.parse(manifest).suites[0],JSON.parse(manifest).suites[0]] }), manifest.replace(productId,"22222222-2222-4222-8222-222222222222"),manifest.replace("example/synthetic-app","wrong/repository")].entries()) {
  head=String(index+1).repeat(40); blob={status:"found",text:bad};
  assert.equal((await imports.onEvent(event(),"pull_request")).status,"invalid");
  assert.equal(database.prepare("SELECT manifest_text FROM suite_inventory_imports WHERE candidate_commit=?").get(head)?.manifest_text,bad,"rejected original bytes retained");
}
head="d".repeat(40);blob={status:"missing",reason:"No manifest"};
assert.equal((await imports.onEvent(event(),"pull_request")).status,"missing");
assert.equal((await imports.read("e".repeat(40),7)).status,"not_imported");
assert.equal((await imports.read(a,8)).status,"not_imported");
const other = createCandidateInventoryImports({store,config:{...config,workspaceId:"other"},provider:async()=>provider});
assert.equal((await other.read(a,7)).status,"not_imported");
assert.equal((await other.list()).candidates.length,0);
assert.equal((await createCandidateInventoryImports({store,config:{},provider:async()=>null}).list()).status,"disabled");
assert.equal((await createCandidateInventoryImports({store,config:{...config,productId:"bad"},provider:async()=>null}).list()).status,"configuration_error");

// A push arriving during the blob read cannot turn old inventory into new-candidate evidence.
let advanced=false;
const moving=createCandidateInventoryImports({store,config,provider:async()=>({
  getPullRequestHead:async()=>({headSha:(advanced?"8":"9").repeat(40)}),
  readManifest:async()=>{advanced=true;return {status:"found",text:manifest};}
})});
const moved=await moving.onEvent(event("synchronize","9".repeat(40)),"pull_request");
assert.equal(moved.status,"ready");assert.equal(moved.freshness,"superseded");
assert.equal((await moving.read("9".repeat(40),7)).inventory?.candidateCommit,"9".repeat(40));
head="8".repeat(40);blob={status:"found",text:manifest};
const brokenStore=createCandidateInventoryImports({store:{all:store.all,batch:async()=>{throw new Error("synthetic database failure");}},config,provider:async()=>provider});
await assert.rejects(()=>brokenStore.onEvent(event(),"pull_request"),/synthetic database failure/,"persistence errors must not be mislabeled as invalid manifests or provider outages");

// The same orchestration through the D1 adapter and hosted signature/delivery pipeline.
function bound(sql:string, values:SqlValue[]) { const stmt=database.prepare(sql);return { first:async()=>stmt.get(...values)||null, all:async()=>({results:stmt.all(...values)}),run:async()=>({meta:{changes:Number(stmt.run(...values).changes)}}) }; }
const d1={prepare:(sql:string)=>({bind:(...values:SqlValue[])=>bound(sql,values)}),batch:async(commands:{run:()=>Promise<unknown>}[])=>{const results=[];for(const command of commands)results.push(await command.run());return results;}} as unknown as D1Database;
assert.equal((await createCandidateInventoryImports({store:createD1SuiteRegistryStore(d1),config,provider:async()=>provider}).read(a,7)).inventory?.id,(await imports.read(a,7)).inventory?.id);
const key=generateKeyPairSync("rsa",{modulusLength:2048}).privateKey.export({type:"pkcs8",format:"pem"}).toString();
const env={DB:d1,BUGSPRAY_TENANT_ID:"synthetic",BUGSPRAY_SUITE_PRODUCT_ID:productId,BUGSPRAY_GITHUB_WEBHOOK_SECRET:"synthetic-webhook-secret",BUGSPRAY_GITHUB_APP_ID:"321",BUGSPRAY_GITHUB_APP_SLUG:"bugspray",BUGSPRAY_GITHUB_APP_PRIVATE_KEY:key,GITHUB_API_URL:"https://github.synthetic"} as BugsprayBindings;
const originalFetch=globalThis.fetch;
let mode="file", tokens:Record<string,unknown>[]=[], providerReads=0;
head="f".repeat(40);
globalThis.fetch=async(input,init)=>{
  const url=new URL(String(input));
  if(url.pathname==="/app/installations/123/access_tokens") { tokens.push(JSON.parse(String(init?.body)));return Response.json({token:"synthetic-token"}); }
  assert.equal(new Headers(init?.headers).get("authorization"),"Bearer synthetic-token");
  if(url.pathname.endsWith("/pulls/7"))return Response.json({head:{sha:head},html_url:"https://github.com/example/synthetic-app/pull/7"});
  if(url.pathname.endsWith(`/git/trees/${head}`))return Response.json({tree:mode==="missing"?[]:[{path:".bugspray",type:"tree",mode:"040000",sha:b}]});
  if(url.pathname.endsWith(`/git/trees/${b}`))return Response.json({tree:[{path:"suites.json",type:"blob",mode:mode==="symlink"?"120000":"100644",sha:c,size:mode==="oversize"?300000:Buffer.byteLength(manifest)}],truncated:mode==="truncated"});
  if(url.pathname.endsWith(`/git/blobs/${c}`)){providerReads++;if(mode==="network")return new Response(new ReadableStream({start(controller){controller.error(new TypeError("synthetic network failure"));}}));return new Response(mode==="utf8"?new Uint8Array([255]):mode==="overflow"?"x".repeat(262145):manifest);}
  throw new Error(`Unexpected provider call ${url}`);
};
try {
  const appConfig={appId:"321",slug:"bugspray",privateKey:key,apiUrl:env.GITHUB_API_URL!,webhookSecret:""};
  const repo={id:456,fullName:"example/synthetic-app"};
  assert.equal((await getGitHubManifestBlob(appConfig,123,repo,head,".bugspray/suites.json")).status,"found");
  for (const variant of ["missing","symlink","oversize","utf8","overflow"]) { mode=variant;assert.equal((await getGitHubManifestBlob(appConfig,123,repo,head,".bugspray/suites.json")).status,variant==="missing"?"missing":"invalid"); }
  mode="network";await assert.rejects(()=>getGitHubManifestBlob(appConfig,123,repo,head,".bugspray/suites.json"),/network failure/);
  mode="truncated";await assert.rejects(()=>getGitHubManifestBlob(appConfig,123,repo,head,".bugspray/suites.json"),/incomplete/);mode="file";
  await assert.rejects(()=>getGitHubManifestBlob(appConfig,123,repo,"main",".bugspray/suites.json"));
  await assert.rejects(()=>getGitHubManifestBlob(appConfig,123,repo,head,"../suites.json"));
  assert.ok(tokens.every(t=>JSON.stringify(t.repository_ids)==="[456]"&&JSON.stringify(t.permissions)==='{"contents":"read"}'));
  const body=new TextEncoder().encode(JSON.stringify(payload()));
  const request={event:"pull_request",deliveryId:"opened-1",signature:await githubWebhookSignature(env.BUGSPRAY_GITHUB_WEBHOOK_SECRET!,body),body,bodyError:null};
  const forged=await receiveGitHubWebhook(env,{...request,signature:"sha256="+"0".repeat(64)});assert.equal(forged.status,401);
  const result=await receiveGitHubWebhook(env,request);assert.equal((result.body.inventory as {status:string}).status,"ready");
  const count=providerReads;
  assert.equal((await receiveGitHubWebhook(env,request)).status,202);assert.equal(providerReads,count);
  assert.equal(database.prepare("SELECT COUNT(*) n FROM pr_runs").get()?.n,0,"automatic discovery never creates gate runs");
  // Brokered tenants receive manifest text, never provider credentials.
  let called="";
  const brokerEnv={...env,BUGSPRAY_GITHUB_APP_PRIVATE_KEY:undefined,BUGSPRAY_BROKER_PUBLIC_JWK:JSON.stringify(generateKeyPairSync("ec",{namedCurve:"prime256v1"}).publicKey.export({format:"jwk"})),BUGSPRAY_BROKER_TOKEN:"x".repeat(40),BUGSPRAY_BROKER_PUBLIC_URL:"https://broker.synthetic",INTEGRATION_BROKER:{fetch:async(input:Request)=>{called=new URL(input.url).pathname;return Response.json({status:"found",text:manifest});}}} as unknown as BugsprayBindings;
  const brokerProvider=await readInventoryProvider(brokerEnv,123);
  assert.equal((await brokerProvider!.readManifest(repo,head,".bugspray/suites.json")).status,"found");assert.equal(called,"/internal/github/repository/manifest");
} finally {globalThis.fetch=originalFetch;}

// Hosted HTTP wiring preserves ordinary auth and reads the same candidate snapshot.
const hostedToken="synthetic-read-token-at-least-32-characters";
const hosted=createWorkerApp({...env,BUGSPRAY_GITHUB_APP_ID:undefined,BUGSPRAY_GITHUB_APP_SLUG:undefined,BUGSPRAY_GITHUB_APP_PRIVATE_KEY:undefined,
  BUGSPRAY_ADMIN_PASSWORD:"synthetic-admin-password",BUGSPRAY_DATA_KEY:"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",QA_SUITE_TOKEN:hostedToken,
  QA_SUITE_PUBLIC_URL:"https://synthetic.bugspray.io",BUGSPRAY_TENANT_NAME:"Synthetic inventory",ARTIFACTS:{} } as BugsprayBindings,async()=>{});
const hostedServer=hosted.listen(0,"127.0.0.1");await once(hostedServer,"listening");
const hostedAddress=hostedServer.address();assert.ok(hostedAddress&&typeof hostedAddress!=="string");
const hostedBase=`http://127.0.0.1:${hostedAddress.port}`;
try {
  assert.equal((await fetch(`${hostedBase}/api/suite-inventories`)).status,401);
  const response=await fetch(`${hostedBase}/api/suite-inventories/${a}?pr=7`,{headers:{Authorization:`Bearer ${hostedToken}`}});
  assert.equal(response.status,200);const detail=await response.json() as {inventory:{id:string};freshness:string};
  assert.equal(detail.inventory.id,(await imports.read(a,7)).inventory!.id);assert.equal(detail.freshness,"unverified");
  assert.equal((await fetch(`${hostedBase}/api/suite-inventories`,{headers:{Authorization:`Bearer ${hostedToken}`}})).status,200);
  const reverse = `${hostedBase}/api/suite-inventories/workflow-links?productId=${productId}&workflowId=22222222-2222-4222-8222-222222222222`;
  assert.equal((await fetch(reverse)).status,401);
  const links = await fetch(reverse,{headers:{Authorization:`Bearer ${hostedToken}`}});
  assert.equal(links.status,200);assert.deepEqual(await links.json(),{status:"available",items:[],nextCursor:null});
  assert.equal((await fetch(`${reverse}&extra=bad`,{headers:{Authorization:`Bearer ${hostedToken}`}})).status,400);
  assert.equal((await fetch(`${hostedBase}/api/suite-discovery`)).status,401);
  assert.equal((await fetch(`${hostedBase}/api/suite-discovery`,{method:"PATCH",headers:{Authorization:`Bearer ${hostedToken}`,"Content-Type":"application/json"},body:JSON.stringify({enabled:false,expectedVersion:0})})).status,403,"service credentials cannot configure discovery");
  const login=await fetch(`${hostedBase}/api/session`,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({password:"synthetic-admin-password"})});
  assert.equal(login.status,200);
  const cookie=login.headers.get("set-cookie")!.split(";")[0];
  const adminHeaders={Cookie:cookie,Origin:"https://synthetic.bugspray.io","Content-Type":"application/json"};
  const discoveryRead=await fetch(`${hostedBase}/api/suite-discovery`,{headers:adminHeaders});
  assert.equal(discoveryRead.status,200);assert.equal((await discoveryRead.json() as {canManage:boolean}).canManage,true);
  assert.equal((await fetch(`${hostedBase}/api/suite-discovery`,{method:"PATCH",headers:{...adminHeaders,Origin:"https://untrusted.synthetic"},body:JSON.stringify({enabled:false,expectedVersion:0})})).status,403,"session writes preserve same-origin protection");
  const discoveryDisable=await fetch(`${hostedBase}/api/suite-discovery`,{method:"PATCH",headers:adminHeaders,body:JSON.stringify({enabled:false,expectedVersion:0})});
  assert.equal(discoveryDisable.status,200);
  assert.equal((await (await fetch(reverse,{headers:adminHeaders})).json() as {status:string}).status,"unavailable","reverse links honor persisted discovery disable without restart");
  assert.equal((await (await fetch(`${hostedBase}/api/suite-inventories`,{headers:adminHeaders})).json() as {status:string}).status,"disabled");
  const discoveryEnable=await fetch(`${hostedBase}/api/suite-discovery`,{method:"PATCH",headers:adminHeaders,body:JSON.stringify({enabled:true,expectedVersion:1,productId,manifestPath:".bugspray/suites.json",repositoryId:456})});
  assert.equal(discoveryEnable.status,200);
  assert.equal((await (await fetch(reverse,{headers:adminHeaders})).json() as {status:string}).status,"available","reverse links honor the saved discovery binding without restart");
  assert.equal((await (await fetch(`${hostedBase}/api/suite-inventories`,{headers:adminHeaders})).json() as {status:string}).status,"enabled");
  assert.equal(database.prepare("SELECT COUNT(*) n FROM audit_events WHERE action='UPDATE_SUITE_DISCOVERY'").get()?.n,2);

}finally{await new Promise<void>((resolve,reject)=>hostedServer.close(error=>error?reject(error):resolve()));}

// Local signature boundary and read routes have the same real imported data.
const app=express();registerLocalInventoryWebhook(app,imports,"synthetic-webhook-secret");
app.use("/api",createAccessControl({enabled:true,adminPassword:"synthetic-password",apiToken:"synthetic-api-token",publicOrigin:"",secureCookie:false}).requireApiAccess);
registerInventoryReadRoute(app,imports);
const server=app.listen(0,"127.0.0.1");await once(server,"listening");
const address=server.address();assert.ok(address&&typeof address!=="string");const base=`http://127.0.0.1:${address.port}`;
try {
  assert.equal((await fetch(`${base}/api/suite-inventories/${a}?pr=7`)).status,401);
  assert.equal((await fetch(`${base}/api/suite-inventories/${a}?pr=7`,{headers:{Authorization:"Bearer synthetic-api-token"}})).status,200);
  assert.equal((await fetch(`${base}/api/suite-inventories/main?pr=7`,{headers:{Authorization:"Bearer synthetic-api-token"}})).status,400);
  const bytes=new TextEncoder().encode(JSON.stringify(payload()));
  assert.equal((await fetch(`${base}/api/integrations/github/webhook`,{method:"POST",headers:{"Content-Type":"application/json","x-github-delivery":"local-1","x-github-event":"pull_request"},body:bytes})).status,401);
  const signed=await fetch(`${base}/api/integrations/github/webhook`,{method:"POST",headers:{"Content-Type":"application/json","x-github-delivery":"local-1","x-github-event":"pull_request","x-hub-signature-256":await githubWebhookSignature("synthetic-webhook-secret",bytes)},body:bytes});assert.equal(signed.status,202);
}finally{await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));await checkAutomaticInventoryStore(store);database.close();}
{
  // A manifest repository beside the Settings one imports its own manifest on the Settings installation.
  const second = { id: 789, fullName: "example/second-app" }, secondManifest = manifest.replace('"repository": "example/synthetic-app"', `"repository": "${second.fullName}"`);
  const db = new DatabaseSync(":memory:"), seen: number[] = [];
  for (const file of (await readdir(new URL("../../../migrations/", import.meta.url))).filter(f => f.endsWith(".sql")).sort()) db.exec(await readFile(new URL(`../../../migrations/${file}`, import.meta.url), "utf8"));
  db.prepare("INSERT INTO products (id,name,name_key,version,author,created_at,updated_at) VALUES (?,?,?,1,'check','now','now')").run(productId, "Synthetic", "synthetic");
  db.exec("UPDATE settings SET github_installation_id=123,github_repository_id=456,github_repository='example/synthetic-app' WHERE id=1");
  const settingsImports = createCandidateInventoryImports({ store: createSqliteSuiteRegistryStore(db), config, provider: async () => provider });
  const own = createCandidateInventoryImports({ store: createSqliteSuiteRegistryStore(db), config, connection: async () => ({ installationId: 123, repository: second }),
    provider: async () => ({ getPullRequestHead: async () => ({ headSha: c }), readManifest: async repo => { seen.push(repo.id); return { status: "found", text: secondManifest }; } }) });
  assert.equal((await own.onEvent(event("opened", c), "pull_request")).status, "ignored", "The Settings repository's delivery is not this repository's");
  const imported = await own.onEvent({ ...event("opened", c), repositoryId: second.id, repository: second.fullName }, "pull_request");
  assert.equal(imported.status, "ready", JSON.stringify(imported)); assert.deepEqual(seen, [second.id]);
  const view = await own.read(c, 7, second.fullName);
  assert.equal(view.status, "ready"); assert.equal(view.scope?.repository, second.fullName); assert.equal(view.inventory?.manifest.repository, second.fullName);
  assert.notEqual((await settingsImports.read(c, 7, "example/synthetic-app")).status, "ready", "The Settings repository never sees the other repository's import");
  db.close();
}
console.log("Automatic suite inventory import self-check passed");
