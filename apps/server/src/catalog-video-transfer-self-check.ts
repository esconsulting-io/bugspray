import assert from "node:assert/strict";
import { mkdtemp,rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createCatalog,CatalogError } from "./catalog.js";
import { initializeCatalog,createSqliteCatalogStore } from "./catalog-sqlite.js";
import type { CatalogStore } from "./catalog-store.js";
import type { CatalogVideoStorage } from "./catalog-videos.js";
import { cleanupCatalogVideos } from "./catalog-videos.js";
import { localCatalogVideoStorage } from "./catalog-video-local-storage.js";
import { videoFixture } from "./catalog-video-self-check.js";
import { CATALOG_VIDEO_PART_BYTES as PART,CATALOG_VIDEO_STAGED_MAX_BYTES as MAX } from "../../shared/catalog-video-transfers.js";
export async function largeVideoBytes(size=26*1024*1024) {
  const source=Buffer.from((await videoFixture()).dataBase64,"base64"),bytes=Buffer.alloc(size); source.copy(bytes);
  bytes.writeUInt32BE(size-source.length,source.length); bytes.write("free",source.length+4,"ascii"); return bytes;
}
export async function checkVideoTransfers(store: CatalogStore,storage: CatalogVideoStorage) {
  assert.ok(storage.multipart);
  const context={principal:"user:transfer-check",canWrite:true,baseUrl:"https://qa.example",videoStorage:storage,downloadKey:"synthetic-transfer-download-key"};
  const author=createCatalog(store,context),other=createCatalog(store,{...context,principal:"user:other-transfer"}),reader=createCatalog(store,{...context,canWrite:false});
  const p=(await author.create({requestId:"transfer-product",name:"Resumable transfer checks"})).result.id;
  const a=(await author.createArea(p,{requestId:"transfer-area",name:"References"})).result.id;
  const w=(await author.createWorkflow(a,{requestId:"transfer-workflow",name:"Large reference",behavior:"Read",expectedResult:"Visible"})).result.id;
  const another=(await author.createWorkflow(a,{requestId:"transfer-other-workflow",name:"Other transfer",behavior:"Other",expectedResult:"Visible"})).result.id;
  const reject=(promise:Promise<unknown>,status:number,code?:string)=>assert.rejects(promise,(e:unknown)=>e instanceof CatalogError && e.status===status && (!code||e.code===code));
  const bytes=await largeVideoBytes(),input={requestId:"transfer-init",filename:"large.mp4",mimeType:"video/mp4",sizeBytes:bytes.length};
  await reject(reader.initializeWorkflowVideoUpload(w,input),403);
  await reject(author.initializeWorkflowVideoUpload("missing",input),404);
  await reject(author.initializeWorkflowVideoUpload(w,{...input,sizeBytes:MAX+1}),413);
  await reject(author.initializeWorkflowVideoUpload(w,{...input,mimeType:"text/html"}),415);
  const created=await author.initializeWorkflowVideoUpload(w,input);
  assert.equal(created.partSize,PART); assert.equal(created.replayed,false);
  assert.equal((await author.initializeWorkflowVideoUpload(w,input)).id,created.id);
  assert.equal((await author.initializeWorkflowVideoUpload(w,input)).replayed,true);
  await reject(author.initializeWorkflowVideoUpload(w,{...input,filename:"changed.mp4"}),409,"request_conflict");
  const before=(await store.all("SELECT id FROM artifacts",[])).length;
  await reject(author.completeWorkflowVideoUpload(w,created.id),409);
  await reject(author.attachWorkflowVideo(w,{requestId:"not-ready",expectedVersion:1,uploadId:created.id,title:"Not ready"}),409,"upload_not_ready");
  for(const owner of [other]) {
    await reject(owner.getWorkflowVideoUpload(w,created.id),404);
    await reject(owner.putWorkflowVideoUploadPart(w,created.id,1,bytes.subarray(0,PART)),404);
    await reject(owner.completeWorkflowVideoUpload(w,created.id),404);
    await reject(owner.attachWorkflowVideo(w,{requestId:"wrong-owner",expectedVersion:1,uploadId:created.id,title:"Other"}),404);
  }
  await reject(author.getWorkflowVideoUpload(another,created.id),404);
  await reject(author.putWorkflowVideoUploadPart(another,created.id,1,bytes.subarray(0,PART)),404);
  await reject(author.completeWorkflowVideoUpload(another,created.id),404);
  await reject(author.putWorkflowVideoUploadPart(w,created.id,2,bytes.subarray(PART)),409,"part_order");
  await reject(author.putWorkflowVideoUploadPart(w,created.id,1,bytes.subarray(0,16)),400,"size_mismatch");
  await reject(author.putWorkflowVideoUploadPart(w,created.id,1,bytes.subarray(0,PART+1)),413);
  const first=await author.putWorkflowVideoUploadPart(w,created.id,1,bytes.subarray(0,PART));
  assert.deepEqual(await author.putWorkflowVideoUploadPart(w,created.id,1,bytes.subarray(0,PART)),first);
  const changed=Buffer.from(bytes.subarray(0,PART)); changed[100]^=1;
  await reject(author.putWorkflowVideoUploadPart(w,created.id,1,changed),409,"request_conflict");
  const interrupted=await author.getWorkflowVideoUpload(w,created.id);
  assert.deepEqual(interrupted.parts.map(x=>x.partNumber),[1]);
  assert.doesNotMatch(JSON.stringify(interrupted),/storage_key|local_path|multipart_id|catalog-videos\//);
  // Resume from a new service instance; only the missing part is transferred.
  const resumed=createCatalog(store,context);
  await resumed.putWorkflowVideoUploadPart(w,created.id,2,bytes.subarray(PART));
  const completions=await Promise.all([resumed.completeWorkflowVideoUpload(w,created.id),author.completeWorkflowVideoUpload(w,created.id)]);
  assert.ok(completions.every(x=>x.state==="completed"));
  await reject(author.putWorkflowVideoUploadPart(w,created.id,2,bytes.subarray(PART)),409);
  await reject(author.attachWorkflowVideo(w,{requestId:"conflict-attach",expectedVersion:2,uploadId:created.id,title:"Synthetic large clip"}),409,"version_conflict");
  assert.equal((await store.all("SELECT id FROM artifacts",[])).length,before);
  assert.equal((await author.getWorkflowVideoUpload(w,created.id)).state,"completed");
  await reject(author.attachWorkflowVideo(w,{requestId:"exclusive",expectedVersion:1,uploadId:created.id,video:await videoFixture(),title:"Wrong"}),400);
  const attachment={requestId:"transfer-attach",expectedVersion:1,uploadId:created.id,title:"Synthetic large clip"};
  const saved=await author.attachWorkflowVideo(w,attachment),current=await author.getWorkflow(w);
  assert.equal(current.definition.videos[0].sizeBytes,bytes.length);
  assert.equal((await author.attachWorkflowVideo(w,attachment)).replayed,true);
  assert.deepEqual((await author.attachWorkflowVideo(w,attachment)).result,saved.result);
  await reject(author.attachWorkflowVideo(w,{...attachment,requestId:"consumed-again",expectedVersion:2}),409);
  await reject(author.completeWorkflowVideoUpload(w,created.id),409);
  const artifact=current.definition.videos[0];
  const row=(await store.all("SELECT * FROM catalog_video_uploads WHERE id=?",[created.id]))[0];
  await author.updateWorkflow(w,{requestId:"transfer-text",expectedVersion:2,expectedResult:"New expectation"});
  await cleanupCatalogVideos(store,storage,"2100-01-01T00:00:00Z");
  assert.equal(await storage.multipart!.head(String(row.storage_key)),bytes.length,"consumed media is retained");
  assert.equal((await author.getWorkflowDefinition(w,saved.result.definitionId!)).videos[0].artifactId,artifact.artifactId);
  assert.equal((await reader.getWorkflowVideoDownload(w,artifact.artifactId)).downloadUrl.includes("signature="),true);
  // The 500-MiB ceiling is checked through metadata, without a 500-MiB allocation.
  const boundary=await author.initializeWorkflowVideoUpload(another,{...input,requestId:"transfer-boundary",sizeBytes:MAX});
  assert.equal((await author.getWorkflowVideoUpload(another,boundary.id)).sizeBytes,MAX);
  await reject(author.putWorkflowVideoUploadPart(another,boundary.id,26,Buffer.alloc(1)),400);
  await store.batch([{sql:"UPDATE catalog_video_uploads SET expires_at='2000-01-01T00:00:00Z' WHERE id=?",values:[boundary.id]}]);
  await reject(author.getWorkflowVideoUpload(another,boundary.id),410);
  await reject(author.putWorkflowVideoUploadPart(another,boundary.id,1,bytes.subarray(0,PART)),410);
  await reject(author.completeWorkflowVideoUpload(another,boundary.id),410);
  await cleanupCatalogVideos(store,storage);
  assert.equal((await store.all("SELECT state FROM catalog_video_uploads WHERE id=?",[boundary.id]))[0].state,"expiring");
  // Invalid actual format is rejected only after all bytes exist, and never becomes attachable.
  const bad=await author.initializeWorkflowVideoUpload(another,{requestId:"transfer-invalid",filename:"bad.mp4",mimeType:"video/mp4",sizeBytes:32});
  await author.putWorkflowVideoUploadPart(another,bad.id,1,Buffer.alloc(32));
  await reject(author.completeWorkflowVideoUpload(another,bad.id),415);
  await reject(author.attachWorkflowVideo(another,{requestId:"bad-attach",expectedVersion:1,title:"Invalid",uploadId:bad.id}),409);
  // A provider object whose actual size disagrees with the declaration stays pending.
  const sizeClip=Buffer.from((await videoFixture()).dataBase64,"base64");
  const sizeUpload=await author.initializeWorkflowVideoUpload(another,{requestId:"transfer-object-size",filename:"size.mp4",mimeType:"video/mp4",sizeBytes:sizeClip.length});
  await author.putWorkflowVideoUploadPart(another,sizeUpload.id,1,sizeClip);
  const wrongSize=createCatalog(store,{...context,videoStorage:{...storage,multipart:{...storage.multipart!,async head(key){const actual=await storage.multipart!.head(key);return actual===null?null:actual+1;}}}});
  await reject(wrongSize.completeWorkflowVideoUpload(another,sizeUpload.id),409,"size_mismatch");
  assert.equal((await author.getWorkflowVideoUpload(another,sizeUpload.id)).state,"pending");
  await reject(author.attachWorkflowVideo(another,{requestId:"wrong-object-size-attach",expectedVersion:1,title:"Wrong size",uploadId:sizeUpload.id}),409);
  // Both atomic claim orders use the real store (SQLite or D1).
  for(const order of ["attach-first","cleanup-first"] as const) {
    const clip=Buffer.from((await videoFixture()).dataBase64,"base64");
    const upload=await author.initializeWorkflowVideoUpload(another,{requestId:`transfer-race-${order}`,filename:"race.mp4",mimeType:"video/mp4",sizeBytes:clip.length});
    await author.putWorkflowVideoUploadPart(another,upload.id,1,clip); await author.completeWorkflowVideoUpload(another,upload.id);
    await store.batch([{sql:"UPDATE catalog_video_uploads SET expires_at='2099-01-01T00:00:00Z' WHERE id=?",values:[upload.id]}]);
    let release!:()=>void,entered!:()=>void;
    const pause=new Promise<void>(r=>{release=r;}),ready=new Promise<void>(r=>{entered=r;});
    const racing:CatalogStore={
      async all(sql,values){const rows=await store.all(sql,values);if(order==="attach-first"&&sql.startsWith("SELECT id FROM catalog_video_uploads")){entered();await pause;}return rows;},
      async batch(commands){if(order==="cleanup-first"&&commands.some(c=>c.sql.includes("INSERT INTO catalog_mutations"))){entered();await pause;}return store.batch(commands);}
    };
    const version=(await author.getWorkflow(another)).version;
    const attach=()=>createCatalog(racing,context).attachWorkflowVideo(another,{requestId:`transfer-finalize-${order}`,expectedVersion:version,uploadId:upload.id,title:"Race"});
    if(order==="attach-first") {const cleaning=cleanupCatalogVideos(racing,storage,"2100-01-01T00:00:00Z",100);await ready;await attach();release();await cleaning;assert.equal((await author.getWorkflowVideoUpload(another,upload.id)).state,"consumed");}
    else {const attaching=attach();await ready;await cleanupCatalogVideos(store,storage,"2100-01-01T00:00:00Z",100);release();await reject(attaching,410);}
  }
  // Provider effects cannot participate in a database transaction. Keep ambiguous
  // initialization attempts, recover a completed object after a lost response, and
  // never misrepresent the unknown provider ID as exactly-once initialization.
  const tiny=Buffer.from((await videoFixture()).dataBase64,"base64");
  let loseInitialization=true,completionCalls=0;
  const uncertainStorage:CatalogVideoStorage={...storage,multipart:{...storage.multipart!,
    async initialize(key,mimeType){
      assert.equal((await store.all("SELECT id FROM catalog_video_upload_attempts WHERE storage_key=?",[key])).length,1,"persist provider recovery bookkeeping before initialization");
      const id=await storage.multipart!.initialize(key,mimeType);
      if(loseInitialization){loseInitialization=false;throw new Error("synthetic lost initialization response");}return id;
    },
    async complete(key,id,parts){completionCalls++;await storage.multipart!.complete(key,id,parts);throw new Error("synthetic lost completion response");}
  }};
  const uncertain=createCatalog(store,{...context,videoStorage:uncertainStorage});
  const uncertainInput={requestId:"transfer-uncertain",filename:"uncertain.mp4",mimeType:"video/mp4",sizeBytes:tiny.length};
  await assert.rejects(uncertain.initializeWorkflowVideoUpload(another,uncertainInput),/lost initialization response/);
  const recovery=await uncertain.initializeWorkflowVideoUpload(another,uncertainInput);
  const attempts=await store.all("SELECT * FROM catalog_video_upload_attempts WHERE upload_id=?",[recovery.id]);
  assert.equal(attempts.length,2);assert.equal(new Set(attempts.map(r=>r.storage_key)).size,2);
  assert.ok(attempts.some(r=>r.state==="orphaned"&&r.multipart_id===null));
  await uncertain.putWorkflowVideoUploadPart(another,recovery.id,1,tiny);
  assert.equal((await uncertain.completeWorkflowVideoUpload(another,recovery.id)).state,"completed");
  assert.equal((await uncertain.completeWorkflowVideoUpload(another,recovery.id)).state,"completed");assert.equal(completionCalls,1);
  await uncertain.attachWorkflowVideo(another,{requestId:"transfer-recovered-attach",expectedVersion:(await author.getWorkflow(another)).version,uploadId:recovery.id,title:"Recovered provider response"});
  const recoveredRow=(await store.all("SELECT storage_key FROM catalog_video_uploads WHERE id=?",[recovery.id]))[0];
  await cleanupCatalogVideos(store,storage,"2100-01-01T00:00:00Z");
  assert.equal(await storage.multipart!.head(String(recoveredRow.storage_key)),tiny.length);
  assert.equal((await store.all("SELECT id FROM catalog_video_upload_attempts WHERE upload_id=?",[recovery.id])).length,2,"keep recovery records for ambiguous provider attempts");
  const retryCleanup=await author.initializeWorkflowVideoUpload(another,{requestId:"transfer-abort-retry",filename:"abort.mp4",mimeType:"video/mp4",sizeBytes:tiny.length});
  const abortRow=(await store.all("SELECT storage_key FROM catalog_video_uploads WHERE id=?",[retryCleanup.id]))[0];let aborts=0;
  const flakyStorage:CatalogVideoStorage={...storage,multipart:{...storage.multipart!,async abort(key,id){if(key===abortRow.storage_key&&++aborts===1)throw new Error("synthetic abort failure");await storage.multipart!.abort(key,id);}}};
  await store.batch([{sql:"UPDATE catalog_video_uploads SET expires_at='2000-01-01T00:00:00Z' WHERE id=?",values:[retryCleanup.id]}]);
  await cleanupCatalogVideos(store,flakyStorage);await cleanupCatalogVideos(store,flakyStorage);assert.ok(aborts>=2);
  return {workflowId:w,artifactId:artifact.artifactId};
}
if(import.meta.url===`file://${process.argv[1]}`){
 const directory=await mkdtemp(path.join(tmpdir(),"bugspray-catalog-transfers-")),db=new DatabaseSync(":memory:");
 db.exec("PRAGMA foreign_keys=ON;CREATE TABLE artifacts(id TEXT PRIMARY KEY,finding_id TEXT,repro_run_id TEXT,kind TEXT,filename TEXT,mime_type TEXT,size_bytes INTEGER,storage_path TEXT,created_at TEXT)");initializeCatalog(db);
 try {await checkVideoTransfers(createSqliteCatalogStore(db),localCatalogVideoStorage(directory));console.log("Catalog resumable video local storage, ownership, replay, expiry, format, boundaries and atomic cleanup races passed");}
 finally{db.close();await rm(directory,{recursive:true,force:true});}
}
