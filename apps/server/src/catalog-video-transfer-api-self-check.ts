import assert from "node:assert/strict";
import { writeFile,mkdtemp,rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import express from "express";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CatalogMutation,WorkflowDetail } from "../../shared/catalog.js";
import type { CatalogVideoUploadStatus } from "../../shared/catalog-video-transfers.js";
import { CATALOG_VIDEO_PART_BYTES as PART } from "../../shared/catalog-video-transfers.js";
import { withCatalogServer } from "./catalog-api-self-check.js";
import { jsonRequest } from "./self-check-utils.js";
import { largeVideoBytes } from "./catalog-video-transfer-self-check.js";
import { uploadStagedFiles,prepareUpload } from "./staged-upload-client.js";
import { createBugsprayMcpServer } from "./mcp.js";
import { initializeCatalog,createSqliteCatalogStore } from "./catalog-sqlite.js";
import { createAccessControl } from "./access.js";
import { tenantRoleAllowsRequest } from "./tenant-authorization.js";
import { requiredServiceTokenScope } from "./service-tokens.js";
import { catalogVideoPartParser } from "./catalog-video-body.js";
import { registerCatalogRoutes } from "./catalog-routes.js";
import { localCatalogVideoStorage } from "./catalog-video-local-storage.js";
export async function createTransferWorkflow(base:string,prefix="transfer-api") {
  const post=async(route:string,body:unknown)=>{
    const response=await fetch(`${base}/api${route}`,jsonRequest("POST",body));assert.ok(response.ok,await response.clone().text());return (await response.json() as CatalogMutation).result;
  };
  const product=await post("/products",{requestId:`${prefix}-p`,name:prefix}),area=await post(`/products/${product.id}/areas`,{requestId:`${prefix}-a`,name:"Walkthroughs"});
  const workflow=await post(`/product-areas/${area.id}/workflows`,{requestId:`${prefix}-w`,name:"Resumable video example",behavior:"Read the synthetic view",expectedResult:"The view remains visible"});
  return {workflowId:workflow.id,productId:product.id,url:workflow.url};
}
async function checkTransferHttp(base:string,directory:string) {
  const {workflowId}=await createTransferWorkflow(base),route=`/product-workflows/${workflowId}/video-uploads`,bytes=await largeVideoBytes();
  const request=async<T>(pathname:string,init?:RequestInit)=>{
    const response=await fetch(`${base}/api${pathname}`,init);const body=await response.json();if(!response.ok)throw Object.assign(new Error(JSON.stringify(body)),{status:response.status});return body as T;
  };
  const input={requestId:"transfer-http-init",filename:"http.mp4",mimeType:"video/mp4",sizeBytes:bytes.length};
  const initialized=await fetch(`${base}/api${route}`,jsonRequest("POST",input));assert.equal(initialized.status,201);
  const {id}=await initialized.json() as {id:string};
  assert.equal((await fetch(`${base}/api${route}`,jsonRequest("POST",input))).status,200);
  const part=()=>({method:"PUT",headers:{"Content-Type":"application/octet-stream"},body:new Blob([bytes.subarray(0,PART)])});
  assert.equal((await fetch(`${base}/api${route}/${id}/parts/1`,part())).status,200);
  assert.equal((await request<CatalogVideoUploadStatus>(`${route}/${id}`)).parts.length,1);
  const tooBig=await fetch(`${base}/api${route}/${id}/parts/1`,{method:"PUT",headers:{"Content-Type":"application/octet-stream"},body:new Blob([bytes.subarray(0,PART+1)])});assert.equal(tooBig.status,413);assert.equal((await tooBig.json() as {code:string}).code,"part_too_large");
  assert.equal((await fetch(`${base}/api${route}/${id}/parts/2`,jsonRequest("PUT",{bytes:"wrong-transport"}))).status,415);
  await request(`${route}/${id}/parts/2`,{method:"PUT",headers:{"Content-Type":"application/octet-stream"},body:new Blob([bytes.subarray(PART)])});
  await request(`${route}/${id}/complete`,{method:"POST"});await request(`${route}/${id}/complete`,{method:"POST"});
  const body={requestId:"transfer-http-attach",expectedVersion:1,uploadId:id,title:"HTTP staged reference"};
  const attached=await request<CatalogMutation>(`/product-workflows/${workflowId}/videos`,jsonRequest("POST",body));assert.equal(attached.result.version,2);
  assert.equal((await request<CatalogMutation>(`/product-workflows/${workflowId}/videos`,jsonRequest("POST",body))).replayed,true);
  const file=path.join(directory,"bridge.mp4");await writeFile(file,bytes);const prepared=await prepareUpload("video",file);
  let loseResponse=true,firstPartRequests=0;
  const interrupted=async(pathname:string,init?:RequestInit)=>{
    if(init?.method==="PUT"&&pathname.endsWith("/parts/1"))firstPartRequests++;
    const result=await request(pathname,init);
    if(loseResponse&&init?.method==="PUT"){loseResponse=false;throw new Error("synthetic lost response");}return result;
  };
  const options={catalogBasePath:route,requestId:"bridge-resume"};
  await assert.rejects(uploadStagedFiles(interrupted,[prepared],options),/lost response/);
  const [resumed]=await uploadStagedFiles(interrupted,[prepared],options);assert.equal(firstPartRequests,1,"a lost part response is recovered from owned server status");
  await request(`/product-workflows/${workflowId}/videos`,jsonRequest("POST",{...body,requestId:"bridge-attach",expectedVersion:2,uploadId:resumed,title:"Resumed bridge reference"}));
  const server=createBugsprayMcpServer({apiBaseUrl:base,artifactMode:"path",authenticatedDiscovery:false,apiToken:""}),client=new Client({name:"transfer-stdio",version:"1"});
  const [one,two]=InMemoryTransport.createLinkedPair();await server.connect(two);await client.connect(one);
  try{
    const result=await client.callTool({name:"attach_workflow_video",arguments:{workflowId,requestId:"large-stdio",expectedVersion:3,title:"Streamed stdio reference",videoPath:file}});
    assert.ok(!result.isError,JSON.stringify(result));assert.equal((result.structuredContent as CatalogMutation).result.version,4);
    const replay=await client.callTool({name:"attach_workflow_video",arguments:{workflowId,requestId:"large-stdio",expectedVersion:3,title:"Streamed stdio reference",videoPath:file}});assert.equal((replay.structuredContent as CatalogMutation).replayed,true);
    const changed=Buffer.from(bytes); changed[100]^=1; await writeFile(file,changed);
    const changedRetry=await client.callTool({name:"attach_workflow_video",arguments:{workflowId,requestId:"large-stdio",expectedVersion:3,title:"Streamed stdio reference",videoPath:file}});
    assert.equal(changedRetry.isError,true,"completed-upload retries verify the current local file against saved part hashes");
    await writeFile(file,bytes);
    const workflow=await request<WorkflowDetail>(`/product-workflows/${workflowId}`);assert.equal(workflow.definition.videos.length,3);
    const video=workflow.definition.videos.at(-1)!;
    const download=await client.callTool({name:"get_workflow_video_download",arguments:{workflowId,artifactId:video.artifactId}});assert.ok(!download.isError);
    const url=(download.structuredContent as {downloadUrl:string}).downloadUrl;
    const head=await fetch(url,{method:"HEAD"});assert.equal(head.status,200);assert.equal(Number(head.headers.get("Content-Length")),bytes.length);
    const range=await fetch(url,{headers:{Range:"bytes=0-31"}});assert.equal(range.status,206);assert.deepEqual(Buffer.from(await range.arrayBuffer()),bytes.subarray(0,32));
  }finally{await client.close();await server.close();}
}
async function checkTransferAuthorization(){
 const directory=await mkdtemp(path.join(tmpdir(),"bugspray-transfer-auth-")),database=new DatabaseSync(":memory:");
 database.exec("PRAGMA foreign_keys=ON;CREATE TABLE artifacts(id TEXT PRIMARY KEY,finding_id TEXT,repro_run_id TEXT,kind TEXT,filename TEXT,mime_type TEXT,size_bytes INTEGER,storage_path TEXT,created_at TEXT)");initializeCatalog(database);
 const app=express(),access=createAccessControl({enabled:true,adminPassword:"",apiToken:"",publicOrigin:"",secureCookie:false,accessJwtVerifier:async assertion=>{
  if(!["alice","bob","reader"].includes(assertion))throw new Error("Not a member");return{id:assertion,email:`${assertion}@example.test`,name:assertion,role:assertion==="reader"?"read_only":"reviewer"};
 },authorizeIdentity:(identity,req)=>tenantRoleAllowsRequest(identity.role!,req.method,new URL(req.originalUrl,"http://fixture").pathname),serviceTokenVerifier:async(token,method,path)=>{
  const scope=requiredServiceTokenScope(method,path),scopes=token==="synthetic-mcp-token"?["mcp"]:token==="synthetic-read-token"?["read"]:["submit"];
  return scope&&scopes.includes(scope)?{id:token,name:"Synthetic service",scopes}:null;
 }});
 app.use("/api",access.requireApiAccess);app.put("/api/product-workflows/:workflowId/video-uploads/:uploadId/parts/:partNumber",catalogVideoPartParser);app.use(express.json({limit:"3mb"}));
 registerCatalogRoutes(app,createSqliteCatalogStore(database),"",{videoStorage:localCatalogVideoStorage(directory),downloadKey:"synthetic-auth-transfer-signing-key"});
 const listener=app.listen(0,"127.0.0.1");await once(listener,"listening");const address=listener.address();assert.ok(address&&typeof address==="object");const base=`http://127.0.0.1:${address.port}`;
 const send=(path:string,actor:string,method="GET",body?:unknown,binary=false)=>fetch(`${base}/api${path}`,{method,headers:{Origin:base,...(actor.startsWith("synthetic-")?{Authorization:`Bearer ${actor}`}:{"cf-access-jwt-assertion":actor}),"Content-Type":binary?"application/octet-stream":"application/json"},...(body!==undefined?{body:binary?new Blob([body as Uint8Array]):JSON.stringify(body)}:{})});
 try{
  const product=await(await send("/products","alice","POST",{requestId:"p",name:"Transfer ownership"})).json() as CatalogMutation;
  const area=await(await send(`/products/${product.result.id}/areas`,"alice","POST",{requestId:"a",name:"References"})).json() as CatalogMutation;
  const workflow=await(await send(`/product-areas/${area.result.id}/workflows`,"alice","POST",{requestId:"w",name:"Owned transfer",behavior:"Read",expectedResult:"Visible"})).json() as CatalogMutation;
  const route=`/product-workflows/${workflow.result.id}/video-uploads`,input={requestId:"owned",filename:"owned.mp4",mimeType:"video/mp4",sizeBytes:32};
  for(const actor of ["unknown","reader","synthetic-read-token","synthetic-submit-token"])assert.ok([401,403].includes((await send(route,actor,"POST",input)).status));
  const created=await send(route,"alice","POST",input);assert.equal(created.status,201);const{id}=await created.json() as{id:string};
  for(const [path,method,payload,binary] of [[`${route}/${id}`,"GET",undefined,false],[`${route}/${id}/parts/1`,"PUT",Buffer.alloc(32),true],[`${route}/${id}/complete`,"POST",undefined,false]] as const){
    assert.equal((await send(path,"bob",method,payload,binary)).status,404);
    assert.equal((await send(path,"reader",method,payload,binary)).status,403);
    assert.equal((await send(path,"unknown",method,payload,binary)).status,401);
  }
  const robot=await send(route,"synthetic-mcp-token","POST",{...input,requestId:"robot"});assert.equal(robot.status,201);
  const robotId=(await robot.json() as{id:string}).id;assert.equal((await send(`${route}/${robotId}`,"synthetic-mcp-token")).status,200);
  assert.equal((await send(`${route}/${id}`,"synthetic-mcp-token")).status,404);
  assert.equal((await send("/settings","synthetic-mcp-token","PATCH",{})).status,401,"catalog transfer permission does not grant unrelated writes");
 }finally{await new Promise<void>(resolve=>listener.close(()=>resolve()));database.close();await rm(directory,{recursive:true,force:true});}
}
if(import.meta.url===`file://${process.argv[1]}`){await withCatalogServer(checkTransferHttp);await checkTransferAuthorization();console.log("Catalog staged HTTP, streamed/resumed stdio, media delivery, ownership and role/token boundaries passed");}
