import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile, readdir } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import express from "express";
import { createSqliteSuiteRegistryStore } from "./suite-registry-sqlite.js";
import { checkSuiteDiscoveryStore } from "./suite-discovery-contract.js";
import { createSuiteDiscovery } from "./suite-discovery.js";
import { registerSuiteDiscoveryRoutes, canManageSuiteDiscovery } from "./suite-discovery-routes.js";
import { tenantRoleAllowsRequest } from "./tenant-authorization.js";
import { HttpError } from "./validation.js";

const database = new DatabaseSync(":memory:");
for (const file of (await readdir(new URL("../../../migrations/",import.meta.url))).filter(f=>f.endsWith(".sql")).sort()) database.exec(await readFile(new URL(`../../../migrations/${file}`,import.meta.url),"utf8"));
const store = createSqliteSuiteRegistryStore(database);
await checkSuiteDiscoveryStore(store);
for (const role of ["read_only","reviewer","admin","owner"] as const) {
  assert.equal(tenantRoleAllowsRequest(role,"GET","/api/suite-discovery"),true);
  assert.equal(tenantRoleAllowsRequest(role,"PATCH","/api/suite-discovery"),["admin","owner"].includes(role));
}
assert.equal(canManageSuiteDiscovery({bugsprayServiceToken:{id:"token"}}),false);
assert.equal(canManageSuiteDiscovery({bugsprayActor:"bootstrap-service-token"}),false);
const app = express();app.use(express.json());
app.use((req,res,next)=>{res.locals.bugsprayIdentity={role:req.header("x-fixture-role") || "read_only"};next();});
registerSuiteDiscoveryRoutes(app,createSuiteDiscovery({store,defaults:{workspaceId:"http-contract"},providerReady:async()=>false,webhookReady:false}));
app.use((error:unknown,_req:express.Request,res:express.Response,_next:express.NextFunction)=>{res.status(error instanceof HttpError ? error.status : 500).json({error:error instanceof Error ? error.message : String(error)});});
const server=app.listen(0,"127.0.0.1");await once(server,"listening");
const address=server.address();assert.ok(address&&typeof address!=="string");const base=`http://127.0.0.1:${address.port}/api/suite-discovery`;
try {
  const read=await fetch(base);assert.equal(read.status,200);assert.equal(read.headers.get("Cache-Control"),"no-store");assert.equal((await read.json() as {canManage:boolean}).canManage,false);
  for(const role of ["reviewer","read_only"]) assert.equal((await fetch(base,{method:"PATCH",headers:{"Content-Type":"application/json","x-fixture-role":role},body:JSON.stringify({enabled:false,expectedVersion:0})})).status,403);
  const save=await fetch(base,{method:"PATCH",headers:{"Content-Type":"application/json","x-fixture-role":"admin"},body:JSON.stringify({enabled:false,expectedVersion:0})});assert.equal(save.status,200);assert.equal((await save.json() as {version:number}).version,1);
  const stale=await fetch(base,{method:"PATCH",headers:{"Content-Type":"application/json","x-fixture-role":"owner"},body:JSON.stringify({enabled:false,expectedVersion:0})});assert.equal(stale.status,409);
} finally { await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));database.close(); }
console.log("Suite discovery: persisted binding, restart, disable, scope protection, concurrency and administrator HTTP contract passed");
