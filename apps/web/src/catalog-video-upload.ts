import { CATALOG_VIDEO_PART_BYTES, CATALOG_VIDEO_STAGED_MAX_BYTES, type CatalogVideoUploadStatus } from "@shared/catalog-video-transfers";
import { api } from "./api";
export type CatalogVideoTransferDraft = { title: string; note: string; capturedAt: string; captureContext: string };
export type CatalogVideoResume = {
  requestId: string; uploadId?: string; filename: string; sizeBytes: number; mimeType: string;
  attachmentRequestId: string; expectedVersion: number; metadataKey: string; draft: CatalogVideoTransferDraft;
};
const key = (workflowId: string) => `bugspray:workflow-video-upload:${workflowId}`;
export function catalogVideoResume(workflowId: string): CatalogVideoResume | null {
  if (typeof localStorage === "undefined") return null;
  try {
    const value = JSON.parse(localStorage.getItem(key(workflowId)) || "null");
    return value && typeof value.requestId === "string" && typeof value.filename === "string"
      && Number.isSafeInteger(value.sizeBytes) && value.sizeBytes > 0 && value.sizeBytes <= CATALOG_VIDEO_STAGED_MAX_BYTES
      && typeof value.mimeType === "string" && (value.uploadId === undefined || typeof value.uploadId === "string")
      && typeof value.attachmentRequestId === "string" && Number.isSafeInteger(value.expectedVersion) && value.expectedVersion > 0
      && typeof value.metadataKey === "string" && value.draft
      && ["title", "note", "capturedAt", "captureContext"].every(field => typeof value.draft[field] === "string")
      ? value as CatalogVideoResume : null;
  }
  catch { return null; }
}
export function clearCatalogVideoResume(workflowId: string) { try { localStorage.removeItem(key(workflowId)); } catch { /* Transfers still work without local persistence. */ } }
function persist(workflowId: string, record: CatalogVideoResume) { try { localStorage.setItem(key(workflowId),JSON.stringify(record)); } catch { /* The active transfer remains resumable within this page. */ } }
const hash = async (bytes: ArrayBuffer) => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",bytes)),b=>b.toString(16).padStart(2,"0")).join("");
export async function uploadCatalogVideoFile(workflowId: string, file: File, attachment: Pick<CatalogVideoResume,"attachmentRequestId"|"expectedVersion"|"metadataKey"|"draft">, options: { signal?: AbortSignal; onProgress?: (bytes: number,total: number) => void; onState?: (state: CatalogVideoResume) => void } = {}) {
  if (file.size < 1 || file.size > CATALOG_VIDEO_STAGED_MAX_BYTES) throw new Error("Choose an MP4/WebM at most 500 MiB.");
  const mimeType = /\.mp4$/i.test(file.name) ? "video/mp4" : /\.webm$/i.test(file.name) ? "video/webm" : "";
  if (!mimeType) throw new Error("Choose an MP4 or WebM file.");
  const base = `/api/product-workflows/${encodeURIComponent(workflowId)}/video-uploads`;
  const previous = catalogVideoResume(workflowId);
  const record: CatalogVideoResume = previous && previous.filename === file.name && previous.sizeBytes === file.size && previous.mimeType === mimeType ? { ...previous,...attachment } : { requestId:crypto.randomUUID(),filename:file.name,sizeBytes:file.size,mimeType,...attachment };
  const save = () => { persist(workflowId,record); options.onState?.({...record}); }; save();
  if (!record.uploadId) {
    const created=await api<{id:string;partSize:number}>(base,{method:"POST",signal:options.signal,body:JSON.stringify({requestId:record.requestId,filename:file.name,mimeType,sizeBytes:file.size})});
    if (created.partSize!==CATALOG_VIDEO_PART_BYTES) throw new Error("Unsupported upload part size.");
    record.uploadId=created.id; save();
  }
  const route=`${base}/${encodeURIComponent(record.uploadId)}`;
  let status=await api<CatalogVideoUploadStatus>(route,{signal:options.signal});
  if (!status.initialized && status.state === "pending") {
    await api(base,{method:"POST",signal:options.signal,body:JSON.stringify({requestId:record.requestId,filename:file.name,mimeType,sizeBytes:file.size})});
    status=await api<CatalogVideoUploadStatus>(route,{signal:options.signal});
  }
  if (status.filename!==file.name || status.sizeBytes!==file.size || status.mimeType!==mimeType) throw new Error("The selected file does not match this transfer.");
  const parts=new Map(status.parts.map(p=>[p.partNumber,p]));
  for (let offset=0,partNumber=1;offset<file.size;partNumber++) {
    options.signal?.throwIfAborted();
    const end=Math.min(file.size,offset+CATALOG_VIDEO_PART_BYTES), chunk=file.slice(offset,end), prior=parts.get(partNumber);
    if (prior) {
      if (prior.contentHash!==await hash(await chunk.arrayBuffer())) throw new Error("This file differs from uploaded parts. Choose the original file or start a new transfer.");
    } else {
      if (status.state !== "pending") throw new Error("Completed upload part metadata is unavailable.");
      await api(`${route}/parts/${partNumber}`,{method:"PUT",signal:options.signal,headers:{"Content-Type":"application/octet-stream"},body:chunk});
    }
    offset=end; options.onProgress?.(offset,file.size);
  }
  if (status.state === "pending") await api(`${route}/complete`,{method:"POST",signal:options.signal});
  options.onProgress?.(file.size,file.size);
  return record.uploadId;
}
