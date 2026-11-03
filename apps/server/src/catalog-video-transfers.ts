import { Buffer } from "node:buffer";
import { CATALOG_VIDEO_PART_BYTES, CATALOG_VIDEO_STAGED_MAX_BYTES, initializeWorkflowVideoUploadSchema, type CatalogVideoUploadStatus } from "../../shared/catalog-video-transfers.js";
import { CatalogError, catalogReceipt, parseCatalog } from "./catalog-common.js";
import type { CatalogStore, CatalogRow } from "./catalog-store.js";
import type { CatalogVideoContext, CatalogVideoStorage } from "./catalog-videos.js";
import { assertCatalogVideoLabel, validateStoredCatalogVideo } from "./catalog-video-stored-format.js";

export const catalogTransferHash = async (value: unknown) => Buffer.from(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(JSON.stringify(value)))).toString("hex");
const partHash = async (bytes: Uint8Array) => Buffer.from(await crypto.subtle.digest("SHA-256",bytes)).toString("hex");
const activeWorkflow = `EXISTS (SELECT 1 FROM product_workflows w JOIN product_areas a ON a.id=w.area_id JOIN products p ON p.id=w.product_id WHERE w.id=catalog_video_uploads.workflow_id AND w.archived_at IS NULL AND a.archived_at IS NULL AND p.archived_at IS NULL)`;
const liveUpload = `state='pending' AND expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now') AND ${activeWorkflow}`;
function writable(context: CatalogVideoContext) { if (!context.canWrite) throw new CatalogError(403,"forbidden","Your Bugspray role cannot transfer workflow videos."); }
export async function ownedCatalogVideoUpload(store: CatalogStore, context: CatalogVideoContext, workflowId: string, id: string) {
  writable(context);
  const row = (await store.all("SELECT * FROM catalog_video_uploads WHERE id=? AND workflow_id=? AND owner_principal=? AND transfer_kind='multipart'",[id,workflowId,context.principal]))[0];
  if (!row) throw new CatalogError(404,"not_found","Upload unavailable in this workflow for this author.");
  if (row.state !== "consumed" && (row.state === "expiring" || String(row.expires_at) <= new Date().toISOString())) throw new CatalogError(410,"upload_expired","This upload expired. Start a new transfer.");
  return row;
}
function requirePending(row: CatalogRow) { if (row.state !== "pending") throw new CatalogError(409,"upload_state","This upload is already completed or consumed."); }
export function catalogVideoTransfers(store: CatalogStore, context: CatalogVideoContext) {
  const storage = () => { if (!context.videoStorage?.multipart) throw new CatalogError(503,"storage_unavailable","Staged workflow-video transfer is unavailable."); return context.videoStorage; };
  async function status(workflowId: string,id: string): Promise<CatalogVideoUploadStatus> {
    const row = await ownedCatalogVideoUpload(store,context,workflowId,id);
    const parts = await store.all("SELECT part_number,size_bytes,content_hash FROM catalog_video_upload_parts WHERE upload_id=? AND etag IS NOT NULL ORDER BY part_number",[id]);
    return { id,workflowId,filename:String(row.filename),mimeType:String(row.mime_type),sizeBytes:Number(row.size_bytes),state:row.state as CatalogVideoUploadStatus["state"],initialized:Boolean(row.multipart_id),partSize:CATALOG_VIDEO_PART_BYTES,expiresAt:String(row.expires_at),parts:parts.map(p=>({partNumber:Number(p.part_number),sizeBytes:Number(p.size_bytes),contentHash:String(p.content_hash)})) };
  }
  async function initializeProvider(workflowId: string,id: string) {
    const row = await ownedCatalogVideoUpload(store,context,workflowId,id);
    if (row.multipart_id || row.state !== "pending") return;
    const provider = storage(), nonce = crypto.randomUUID(), now = new Date().toISOString(), cutoff = new Date(Date.now()-120000).toISOString();
    const digest = await catalogTransferHash([id,nonce]);
    const namespace = `catalog-videos/${workflowId}/${digest}.${row.mime_type === "video/mp4" ? "mp4" : "webm"}`;
    const key = provider.key?.(namespace) ?? namespace;
    await store.batch([{
      sql:`UPDATE catalog_video_uploads SET active_attempt_id=?,storage_key=?,updated_at=? WHERE id=? AND multipart_id IS NULL AND ${liveUpload} AND (active_attempt_id IS NULL OR NOT EXISTS (SELECT 1 FROM catalog_video_upload_attempts WHERE id=catalog_video_uploads.active_attempt_id AND created_at>?))`,values:[nonce,key,now,id,cutoff]
    },{ sql:`INSERT INTO catalog_video_upload_attempts(id,upload_id,storage_key,state,created_at,updated_at) SELECT ?,?,?,'initializing',?,? WHERE EXISTS (SELECT 1 FROM catalog_video_uploads WHERE id=? AND active_attempt_id=?)`,values:[nonce,id,key,now,now,id,nonce] }]);
    const attempt = (await store.all("SELECT * FROM catalog_video_upload_attempts WHERE id=?",[nonce]))[0];
    if (!attempt) throw new CatalogError(409,"initialization_pending","Upload initialization is in progress. Resume this request shortly.");
    let providerId: string;
    try { providerId = await provider.multipart!.initialize(key,String(row.mime_type)); }
    catch (error) {
      await store.batch([{sql:"UPDATE catalog_video_upload_attempts SET state='orphaned',updated_at=? WHERE id=?",values:[now,nonce]},{sql:"UPDATE catalog_video_uploads SET active_attempt_id=NULL WHERE id=? AND active_attempt_id=? AND multipart_id IS NULL",values:[id,nonce]}]);
      throw error;
    }
    await store.batch([
      {sql:"UPDATE catalog_video_upload_attempts SET multipart_id=?,updated_at=? WHERE id=?",values:[providerId,new Date().toISOString(),nonce]},
      {sql:`UPDATE catalog_video_uploads SET multipart_id=?,updated_at=? WHERE id=? AND active_attempt_id=? AND multipart_id IS NULL AND ${liveUpload}`,values:[providerId,new Date().toISOString(),id,nonce]},
      {sql:"UPDATE catalog_video_upload_attempts SET state=CASE WHEN EXISTS (SELECT 1 FROM catalog_video_uploads WHERE id=? AND active_attempt_id=? AND multipart_id=?) THEN 'active' ELSE 'orphaned' END WHERE id=?",values:[id,nonce,providerId,nonce]}
    ]);
    const adopted = (await store.all("SELECT multipart_id FROM catalog_video_uploads WHERE id=? AND active_attempt_id=?",[id,nonce]))[0];
    if (adopted?.multipart_id !== providerId) { await provider.multipart!.abort(key,providerId); await provider.delete(key); await ownedCatalogVideoUpload(store,context,workflowId,id); }
  }
  return {
    getWorkflowVideoUpload: status,
    async initializeWorkflowVideoUpload(workflowId: string,raw: unknown) {
      writable(context); storage();
      if (raw && typeof raw === "object" && Number((raw as {sizeBytes?:unknown}).sizeBytes)>CATALOG_VIDEO_STAGED_MAX_BYTES) throw new CatalogError(413,"video_too_large","Staged videos must be at most 500 MiB.");
      const input = parseCatalog(initializeWorkflowVideoUploadSchema,raw); assertCatalogVideoLabel(input.filename,input.mimeType);
      const hash = await catalogTransferHash({operation:"initialize_workflow_video_upload",workflowId,...input});
      const previous = await catalogReceipt(store,context.principal,input.requestId,hash);
      const id = previous ? String(previous.result_id) : crypto.randomUUID(), nonce=crypto.randomUUID(),now=new Date().toISOString(),expires=new Date(Date.now()+24*60*60*1000).toISOString();
      if (!previous) {
        const placeholder = `catalog-videos/${workflowId}/${await catalogTransferHash([id])}.${input.mimeType === "video/mp4" ? "mp4":"webm"}`;
        await store.batch([{
          sql:`INSERT INTO catalog_mutations(principal,request_id,operation,request_hash,nonce,result_id,result_version,created_at) SELECT ?,?,'initialize_workflow_video_upload',?,?,?,1,? WHERE EXISTS (SELECT 1 FROM product_workflows w JOIN product_areas a ON a.id=w.area_id JOIN products p ON p.id=w.product_id WHERE w.id=? AND w.archived_at IS NULL AND a.archived_at IS NULL AND p.archived_at IS NULL) AND NOT EXISTS (SELECT 1 FROM catalog_mutations WHERE principal=? AND request_id=?)`,values:[context.principal,input.requestId,hash,nonce,id,now,workflowId,context.principal,input.requestId]
        },{sql:`INSERT INTO catalog_video_uploads(id,workflow_id,owner_principal,filename,mime_type,size_bytes,state,storage_key,expires_at,created_at,updated_at,transfer_kind) SELECT ?,?,?,?,?,?,'pending',?,?,?,?,'multipart' WHERE EXISTS (SELECT 1 FROM catalog_mutations WHERE principal=? AND request_id=? AND nonce=?)`,values:[id,workflowId,context.principal,input.filename,input.mimeType,input.sizeBytes,storage().key?.(placeholder)??placeholder,expires,now,now,context.principal,input.requestId,nonce]}]);
      }
      const saved = await catalogReceipt(store,context.principal,input.requestId,hash);
      if (!saved) { const workflow = (await store.all("SELECT id FROM product_workflows WHERE id=?",[workflowId]))[0]; if (!workflow) throw new CatalogError(404,"not_found","Workflow not found."); throw new CatalogError(409,"parent_archived","This workflow or an ancestor is archived."); }
      const uploadId=String(saved.result_id); await initializeProvider(workflowId,uploadId);
      const result = await status(workflowId,uploadId);
      return {id:uploadId,partSize:result.partSize,expiresAt:result.expiresAt,replayed:previous!==undefined || saved.nonce!==nonce};
    },
    async putWorkflowVideoUploadPart(workflowId: string,id: string,partNumber: number,bytes: Uint8Array) {
      const row=await ownedCatalogVideoUpload(store,context,workflowId,id); requirePending(row);
      if (!row.multipart_id) throw new CatalogError(409,"initialization_pending","Resume initialization before sending parts.");
      if (!Number.isSafeInteger(partNumber) || partNumber<1 || partNumber>Math.ceil(Number(row.size_bytes)/CATALOG_VIDEO_PART_BYTES)) throw new CatalogError(400,"validation","Part number is outside this upload.");
      if (bytes.byteLength>CATALOG_VIDEO_PART_BYTES) throw new CatalogError(413,"part_too_large","Each part must be at most 20 MiB.");
      const expected=Math.min(CATALOG_VIDEO_PART_BYTES,Number(row.size_bytes)-(partNumber-1)*CATALOG_VIDEO_PART_BYTES);
      if (bytes.byteLength!==expected) throw new CatalogError(400,"size_mismatch",`Part ${partNumber} must contain exactly ${expected} bytes.`);
      const hash=await partHash(bytes);
      await store.batch([{sql:`INSERT INTO catalog_video_upload_parts(upload_id,part_number,size_bytes,content_hash) SELECT ?,?,?,? WHERE EXISTS (SELECT 1 FROM catalog_video_uploads WHERE id=? AND ${liveUpload}) AND NOT EXISTS (SELECT 1 FROM catalog_video_upload_parts WHERE upload_id=? AND (part_number>=? OR etag IS NULL)) AND (SELECT COUNT(*) FROM catalog_video_upload_parts WHERE upload_id=?)=? ON CONFLICT(upload_id,part_number) DO NOTHING`,values:[id,partNumber,bytes.byteLength,hash,id,id,partNumber,id,partNumber-1]}]);
      const part=(await store.all("SELECT * FROM catalog_video_upload_parts WHERE upload_id=? AND part_number=?",[id,partNumber]))[0];
      if (!part) throw new CatalogError(409,"part_order","Upload parts sequentially after the preceding part has completed.");
      if (part.content_hash!==hash) throw new CatalogError(409,"request_conflict","This part number already belongs to different bytes.");
      if (!part.etag) {
        let etag: string;
        try { etag=await storage().multipart!.writePart(String(row.storage_key),String(row.multipart_id),partNumber,bytes); }
        catch(error) { await ownedCatalogVideoUpload(store,context,workflowId,id); throw error; }
        await store.batch([{sql:`UPDATE catalog_video_upload_parts SET etag=? WHERE upload_id=? AND part_number=? AND content_hash=? AND EXISTS (SELECT 1 FROM catalog_video_uploads WHERE id=? AND ${liveUpload})`,values:[etag,id,partNumber,hash,id]}]);
      }
      await ownedCatalogVideoUpload(store,context,workflowId,id);
      const stored=(await store.all("SELECT etag FROM catalog_video_upload_parts WHERE upload_id=? AND part_number=?",[id,partNumber]))[0];
      if (!stored?.etag) throw new CatalogError(409,"parent_archived","This transfer changed state or its workflow is archived.");
      return {partNumber,sizeBytes:bytes.byteLength,contentHash:hash};
    },
    async completeWorkflowVideoUpload(workflowId: string,id: string) {
      const row=await ownedCatalogVideoUpload(store,context,workflowId,id);
      if (row.state === "completed") return status(workflowId,id);
      requirePending(row);
      const parts=await store.all("SELECT * FROM catalog_video_upload_parts WHERE upload_id=? ORDER BY part_number",[id]);
      const count=Math.ceil(Number(row.size_bytes)/CATALOG_VIDEO_PART_BYTES);
      if (!row.multipart_id || parts.length!==count || parts.some((p,i)=>!p.etag || Number(p.part_number)!==i+1) || parts.reduce((sum,p)=>sum+Number(p.size_bytes),0)!==Number(row.size_bytes)) throw new CatalogError(409,"upload_not_ready","All correctly sized sequential parts must finish before completion.");
      const provider=storage().multipart!,key=String(row.storage_key);
      if (await provider.head(key) === null) {
        try { await provider.complete(key,String(row.multipart_id),parts.map(p=>({partNumber:Number(p.part_number),sizeBytes:Number(p.size_bytes),etag:String(p.etag)}))); }
        catch (error) { await ownedCatalogVideoUpload(store,context,workflowId,id); if (await provider.head(key) === null) throw error; }
      }
      if (await provider.head(key)!==Number(row.size_bytes)) throw new CatalogError(409,"size_mismatch","Completed media size does not match its declared size.");
      await validateStoredCatalogVideo(provider,key,String(row.filename),String(row.mime_type),Number(row.size_bytes));
      await store.batch([{sql:`UPDATE catalog_video_uploads SET state='completed',updated_at=? WHERE id=? AND ${liveUpload}`,values:[new Date().toISOString(),id]}]);
      const final=await ownedCatalogVideoUpload(store,context,workflowId,id);
      if (final.state!=="completed") throw new CatalogError(409,"parent_archived","This transfer or its workflow changed before completion.");
      return status(workflowId,id);
    }
  };
}

async function cleanTransferAttempts(store: CatalogStore, storage: CatalogVideoStorage, uploadId: string, retainedKey?: string) {
  if (!storage.multipart) return;
  const attempts = await store.all(`SELECT t.* FROM catalog_video_upload_attempts t WHERE t.upload_id=?
    ${retainedKey ? "AND t.storage_key<>?" : ""}
    AND NOT EXISTS (SELECT 1 FROM artifacts a JOIN workflow_definition_videos v ON v.artifact_id=a.id WHERE a.${storage.column}=t.storage_key)
    ORDER BY t.updated_at,t.id LIMIT 5`,[uploadId,...(retainedKey ? [retainedKey] : [])]);
  for (const attempt of attempts) {
    // An initialization response may be lost before its provider ID can be recorded.
    // Keep that key/attempt tombstone for recovery and provider lifecycle expiry.
    await storage.multipart.abort(String(attempt.storage_key),attempt.multipart_id ? String(attempt.multipart_id) : null);
    await storage.delete(String(attempt.storage_key));
    await store.batch([{sql:"UPDATE catalog_video_upload_attempts SET updated_at=? WHERE id=?",values:[new Date().toISOString(),String(attempt.id)]}]);
  }
}
export async function cleanCatalogMultipartUpload(store: CatalogStore, storage: CatalogVideoStorage, row: CatalogRow) {
  if (row.transfer_kind==="multipart") await cleanTransferAttempts(store,storage,String(row.id));
}
export async function cleanConsumedCatalogVideoParts(store: CatalogStore, storage: CatalogVideoStorage, now: string,limit: number) {
  if (!storage.multipart) return;
  const rows=await store.all("SELECT id,storage_key,multipart_id FROM catalog_video_uploads WHERE transfer_kind='multipart' AND state='consumed' ORDER BY updated_at,id LIMIT ?",[limit]);
  for (const row of rows) {
    try {
      if (row.multipart_id) await storage.multipart.cleanupParts(String(row.storage_key),String(row.multipart_id));
      await cleanTransferAttempts(store,storage,String(row.id),String(row.storage_key));
      await store.batch([{sql:"UPDATE catalog_video_uploads SET updated_at=? WHERE id=? AND state='consumed'",values:[now,String(row.id)]}]);
    } catch(error) { console.error("Could not clean consumed catalog temporary parts",String(row.id),error); }
  }
}
