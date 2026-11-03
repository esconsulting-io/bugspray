import { catalogVideoEdits, catalogVideoReplay, activeVideoWorkflow, videoSnapshotAttempt } from "./catalog-video-edits.js";
import { attachStagedCatalogVideo } from "./catalog-video-staged-attachment.js";
import { cleanCatalogMultipartUpload, cleanConsumedCatalogVideoParts } from "./catalog-video-transfers.js";
import { CATALOG_VIDEO_STAGED_MAX_BYTES, CATALOG_VIDEO_PART_BYTES } from "../../shared/catalog-video-transfers.js";
import type { CatalogMultipartStorage } from "./catalog-video-transfer-storage.js";
import { Buffer } from "node:buffer";
import { attachWorkflowVideoSchema, CATALOG_VIDEO_MAX_BYTES, CATALOG_VIDEO_MAX_ATTACHMENTS, workflowVideoQuerySchema } from "../../shared/catalog-videos.js";
import { CatalogError, catalogReceipt, parseCatalog, type CatalogContext } from "./catalog-common.js";
import type { CatalogStore } from "./catalog-store.js";
import { admitWorkflowMutation, appendWorkflowDefinition, commitWorkflowMutation, workflowMutationResult } from "./catalog-workflow-mutation.js";
import { workflowCatalog } from "./catalog-workflows.js";
import { readWorkflowVideos } from "./catalog-video-read.js";
import { createMcpArtifactDownloadUrl } from "./access.js";

export interface CatalogVideoStorage {
  column: "storage_path" | "object_key";
  multipart?: CatalogMultipartStorage;
  key?: (namespaceKey: string) => string;
  put(key: string, bytes: Uint8Array, mimeType: string): Promise<void>;
  delete(key: string): Promise<void>;
}
export type CatalogVideoContext = CatalogContext & { videoStorage?: CatalogVideoStorage; downloadKey?: string };
const digest = async (bytes: Uint8Array) => Buffer.from(await crypto.subtle.digest("SHA-256", bytes)).toString("hex");
const jsonHash = (value: unknown) => digest(new TextEncoder().encode(JSON.stringify(value)));

// Only bounded inline MP4/WebM is advertised. Staged large transfers are SYN-1329.
export function decodeCatalogVideo(video: { filename: string; mimeType: string; dataBase64: string }) {
  if (video.dataBase64.length > Math.ceil(CATALOG_VIDEO_MAX_BYTES / 3) * 4) throw new CatalogError(413, "video_too_large", "Reference videos must be at most 25 MiB.");
  if (!video.dataBase64 || video.dataBase64.length % 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(video.dataBase64)) throw new CatalogError(400, "validation", "Video data must be canonical base64.");
  const bytes = Buffer.from(video.dataBase64, "base64");
  if (bytes.length > CATALOG_VIDEO_MAX_BYTES) throw new CatalogError(413, "video_too_large", "Reference videos must be at most 25 MiB.");
  const tail = video.dataBase64.slice(-4);
  if ((tail.endsWith("==") && ("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/".indexOf(tail[1]) & 15) !== 0) || (tail.endsWith("=") && !tail.endsWith("==") && ("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/".indexOf(tail[2]) & 3) !== 0)) throw new CatalogError(400, "validation", "Video data must be canonical base64.");
  let mp4 = false;
  if (bytes.length >= 24 && bytes.toString("ascii", 4, 8) === "ftyp") {
    const ftypSize = bytes.readUInt32BE(0);
    const brands = bytes.subarray(8, Math.min(ftypSize, 256)).toString("ascii");
    let hasVideoTrack = false, hasMedia = false, valid = ftypSize >= 16 && ftypSize <= bytes.length && /isom|iso[2-9]|mp4[12]|avc1|dash|M4V /.test(brands);
    for (let offset = ftypSize; valid && offset + 8 <= bytes.length;) {
      let size = bytes.readUInt32BE(offset), headerBytes = 8;
      const kind = bytes.toString("ascii", offset + 4, offset + 8);
      if (size === 1) {
        if (offset + 16 > bytes.length) { valid = false; break; }
        size = Number(bytes.readBigUInt64BE(offset + 8)); headerBytes = 16;
      } else if (size === 0) size = bytes.length - offset;
      if (!Number.isSafeInteger(size) || size < headerBytes || size > bytes.length - offset) { valid = false; break; }
      if (kind === "moov") hasVideoTrack ||= bytes.subarray(offset + headerBytes, offset + size).includes(Buffer.from("vide"));
      if (kind === "mdat" && size > headerBytes) hasMedia = true;
      offset += size;
    }
    mp4 = valid && hasVideoTrack && hasMedia;
  }
  const webm = bytes.length >= 16 && bytes.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3])) && bytes.subarray(0, Math.min(bytes.length, 4096)).includes(Buffer.from([0x42, 0x82, 0x84, 0x77, 0x65, 0x62, 0x6d]))
    && bytes.includes(Buffer.from([0x18, 0x53, 0x80, 0x67])) && /V_VP8|V_VP9|V_AV1/.test(bytes.subarray(0, Math.min(bytes.length, 65536)).toString("latin1"));
  if (!(video.mimeType === "video/mp4" && /\.mp4$/i.test(video.filename) && mp4) && !(video.mimeType === "video/webm" && /\.webm$/i.test(video.filename) && webm)) throw new CatalogError(415, "unsupported_media", "Supply an MP4 or WebM with matching file extension, media type and actual format.");
  return bytes;
}

export function catalogVideos(store: CatalogStore, context: CatalogVideoContext, workflows: ReturnType<typeof workflowCatalog>) {
  async function listWorkflowVideos(workflowId: string, raw: unknown = {}) {
    const query = parseCatalog(workflowVideoQuerySchema, raw);
    const current = await workflows.getWorkflow(workflowId);
    return { items: await readWorkflowVideos(store, workflowId, query.definitionId ?? current.definitionId), limits: { maxBytes: CATALOG_VIDEO_MAX_BYTES, maxAttachments: CATALOG_VIDEO_MAX_ATTACHMENTS, formats: ["video/mp4", "video/webm"], transport: "inline", ...(context.videoStorage?.multipart ? { staged: { maxBytes: CATALOG_VIDEO_STAGED_MAX_BYTES, partSize: CATALOG_VIDEO_PART_BYTES } } : {}) } };
  }
  return {
    ...catalogVideoEdits(store, context, workflows),
    listWorkflowVideos,
    async getWorkflowVideoDownload(workflowId: string, artifactId: string, raw: unknown = {}) {
      const { items } = await listWorkflowVideos(workflowId, raw);
      if (!items.some(v => v.artifactId === artifactId)) throw new CatalogError(404, "not_found", "Video not found in this workflow saved version.");
      if (!context.downloadKey) throw new CatalogError(503, "download_unavailable", "Video download signing is unavailable.");
      return createMcpArtifactDownloadUrl(context.baseUrl, artifactId, context.downloadKey);
    },
    attachWorkflowVideo: (workflowId: string, raw: unknown) => raw && typeof raw === "object" && "uploadId" in raw ? attachStagedCatalogVideo(store, context, workflowId, raw, workflows, consumeCatalogVideo) : attach(workflowId, raw),
    replaceWorkflowVideo: (workflowId: string, artifactId: string, raw: unknown) => attach(workflowId, raw, artifactId)
  };
  async function attach(workflowId: string, raw: unknown, replaceArtifactId?: string) {
      if (!context.canWrite) throw new CatalogError(403, "forbidden", "Your Bugspray role cannot attach reference videos.");
      const input = parseCatalog(attachWorkflowVideoSchema, raw), bytes = decodeCatalogVideo(input.video);
      const { video } = input, contentHash = await digest(bytes);
      const hash = await jsonHash({ operation: replaceArtifactId ? "replace_workflow_video" : "attach_workflow_video", ...(replaceArtifactId ? { replaceArtifactId } : {}), workflowId, requestId: input.requestId, expectedVersion: input.expectedVersion, title: input.title, note: input.note ?? null, illustratedDefinitionId: input.illustratedDefinitionId ?? null, capturedAt: input.capturedAt ?? null, captureContext: input.captureContext ?? null, video: { filename: video.filename, mimeType: video.mimeType, digest: contentHash } });
      const replay = await catalogVideoReplay(store, context, input.requestId, hash);
      if (replay) return replay;
      const current = await workflows.getWorkflow(workflowId);
      if (replaceArtifactId && current.version === input.expectedVersion && !current.definition.videos.some(v => v.artifactId === replaceArtifactId)) throw new CatalogError(404, "not_found", "Video not found in the current workflow saved version.");
      if (input.illustratedDefinitionId) await workflows.getWorkflowDefinition(workflowId, input.illustratedDefinitionId);
      if (!context.videoStorage) throw new CatalogError(503, "storage_unavailable", "Reference-video storage is unavailable.");
      // A deterministic staging identity lets uncertain retries reuse the same completed bytes.
      const uploadId = await jsonHash([context.principal, workflowId, input.requestId, video.filename, video.mimeType, contentHash]);
      const namespaceKey = `catalog-videos/${workflowId}/${uploadId}.${video.mimeType === "video/mp4" ? "mp4" : "webm"}`;
      const key = context.videoStorage.key?.(namespaceKey) ?? namespaceKey;
      const stagedAt = new Date().toISOString(), expires = new Date(Date.now() + 60 * 60 * 1000).toISOString();
      await store.batch([{ sql: `INSERT INTO catalog_video_uploads(id,workflow_id,owner_principal,filename,mime_type,size_bytes,state,storage_key,expires_at,created_at,updated_at)
        VALUES (?,?,?,?,?,?,'pending',?,?,?,?) ON CONFLICT(id) DO NOTHING`, values: [uploadId, workflowId, context.principal, video.filename, video.mimeType, bytes.length, key, expires, stagedAt, stagedAt] }]);
      const upload = (await store.all("SELECT * FROM catalog_video_uploads WHERE id = ? AND workflow_id = ? AND owner_principal = ?", [uploadId, workflowId, context.principal]))[0];
      if (upload?.state === "consumed") {
        const saved = await catalogReceipt(store, context.principal, input.requestId, hash);
        if (saved) return workflowMutationResult(store, context, saved, true);
      }
      if (!upload || !["pending", "completed"].includes(String(upload.state)) || String(upload.expires_at) <= stagedAt) throw new CatalogError(409, "upload_expired", "This upload expired. Start a new attachment request.");
      if (upload.state === "pending") {
        await context.videoStorage.put(key, bytes, video.mimeType);
        await store.batch([{ sql: "UPDATE catalog_video_uploads SET state = 'completed', updated_at = ? WHERE id = ? AND workflow_id = ? AND owner_principal = ? AND state = 'pending' AND expires_at > ?", values: [new Date().toISOString(), uploadId, workflowId, context.principal, new Date().toISOString()] }]);
      }
      return consumeCatalogVideo(store, context, workflowId, uploadId, input, hash, current, replaceArtifactId);
  }
}

// Completed-upload seam: callers provide validated metadata and trusted workflow context.
// The optional replacement target swaps only that current association. Admission rechecks
// every relationship and upload state inside the same batch as consumption.
export async function consumeCatalogVideo(store: CatalogStore, context: CatalogVideoContext, workflowId: string, uploadId: string,
  input: Omit<ReturnType<typeof attachWorkflowVideoSchema.parse>, "video">, hash: string, current: Awaited<ReturnType<ReturnType<typeof workflowCatalog>["getWorkflow"]>>, replaceArtifactId?: string) {
  if (!context.canWrite) throw new CatalogError(403, "forbidden", "Your Bugspray role cannot attach reference videos.");
  const replay = await catalogVideoReplay(store, context, input.requestId, hash);
  if (replay) return replay;
  if (!context.videoStorage) throw new CatalogError(503, "storage_unavailable", "Reference-video storage is unavailable.");
  const artifactId = crypto.randomUUID();
  const { definitionId, version, attempt } = videoSnapshotAttempt(context, input.requestId, input.expectedVersion);
  const { admitted, admission, now, nonce } = attempt;
  const operation = replaceArtifactId ? "replace_workflow_video" : "attach_workflow_video";
  const replaced = current.definition.videos.find(v => v.artifactId === replaceArtifactId);
  const positions = await store.all("SELECT artifact_id,display_order FROM workflow_definition_videos WHERE definition_id = ?", [current.definitionId]);
  const order = replaceArtifactId ? Number(positions.find(r => r.artifact_id === replaceArtifactId)?.display_order ?? -1) : Math.max(-1, ...positions.map(r => Number(r.display_order))) + 1;
  const commands = [admitWorkflowMutation(context, input.requestId, operation, hash, { id: workflowId, version, definitionId }, attempt,
    `${activeVideoWorkflow}
      JOIN catalog_video_uploads u ON u.workflow_id = w.id
      WHERE w.id = ? AND w.version = ? AND w.archived_at IS NULL AND a.archived_at IS NULL AND p.archived_at IS NULL
      AND u.id = ? AND u.owner_principal = ? AND u.state = 'completed' AND u.expires_at > ?
      AND u.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now')
      AND ((? IS NULL AND (SELECT COUNT(*) FROM workflow_definition_videos WHERE definition_id = ?) < ?)
        OR (? IS NOT NULL AND EXISTS (SELECT 1 FROM workflow_definition_videos WHERE definition_id=? AND artifact_id=?)))
      AND (? IS NULL OR EXISTS (SELECT 1 FROM workflow_definitions WHERE id = ? AND workflow_id = w.id))`,
    [workflowId, input.expectedVersion, uploadId, context.principal, now, replaceArtifactId ?? null, current.definitionId, CATALOG_VIDEO_MAX_ATTACHMENTS, replaceArtifactId ?? null, current.definitionId, replaceArtifactId ?? null, input.illustratedDefinitionId ?? null, input.illustratedDefinitionId ?? null]),
    { sql: `UPDATE product_workflows SET version = version + 1, updated_at = ? WHERE id = ? AND ${admitted}`, values: [now, workflowId, ...admission] },
    ...appendWorkflowDefinition(workflowId, definitionId, current.definition, current.definition, context.principal, attempt),
    ...(replaceArtifactId ? [{ sql: `DELETE FROM workflow_definition_videos WHERE definition_id=? AND artifact_id=? AND ${admitted}`, values: [definitionId, replaceArtifactId, ...admission] }] : []),
    { sql: `INSERT INTO artifacts(id,finding_id,repro_run_id,kind,filename,mime_type,size_bytes,${context.videoStorage!.column},created_at)
        SELECT ?,NULL,NULL,'video',filename,mime_type,size_bytes,storage_key,? FROM catalog_video_uploads WHERE id = ? AND ${admitted}`, values: [artifactId, now, uploadId, ...admission] },
    { sql: `INSERT INTO workflow_definition_videos(definition_id,artifact_id,illustrated_definition_id,title,note,captured_at,capture_context,author,created_at,display_order)
        SELECT ?,?,?,?,?,?,?,u.owner_principal,u.updated_at,? FROM catalog_video_uploads u WHERE u.id = ? AND ${admitted}`, values: [definitionId, artifactId, input.illustratedDefinitionId ?? definitionId, input.title, input.note ?? null, input.capturedAt ?? null, input.captureContext ?? null, order, uploadId, ...admission] },
    { sql: `UPDATE catalog_video_uploads SET state = 'consumed', updated_at = ? WHERE id = ? AND ${admitted}`, values: [now, uploadId, ...admission] }];
  const applied = await commitWorkflowMutation(store, context, commands, input.requestId, hash, nonce);
  if (applied) return applied;
  const latest = await workflowCatalog(store, context).getWorkflow(workflowId);
  if (latest.version !== input.expectedVersion) throw new CatalogError(409, "version_conflict", "This workflow changed. Saved text and staged video are preserved; refresh before attaching again.", undefined, { currentVersion: latest.version });
  if (latest.effectiveArchived) throw new CatalogError(409, "parent_archived", "This workflow or an ancestor is archived.");
  if (replaceArtifactId && !replaced) throw new CatalogError(404, "not_found", "Video not found in the current workflow saved version.");
  if (!replaceArtifactId && latest.definition.videos.length >= CATALOG_VIDEO_MAX_ATTACHMENTS) throw new CatalogError(409, "attachment_limit", "A saved version may have at most 10 reference videos.");
  throw new CatalogError(409, "upload_unavailable", "The owned completed upload is unavailable or expired.");
}

export async function cleanupCatalogVideos(store: CatalogStore, storage: CatalogVideoStorage, now = new Date().toISOString(), limit = 25) {
  await cleanConsumedCatalogVideoParts(store, storage, now, Math.min(100, Math.max(1, limit)));
  const rows = await store.all(`SELECT id FROM catalog_video_uploads WHERE state IN ('pending','completed','expiring') AND expires_at <= ? ORDER BY CASE WHEN state = 'expiring' THEN 1 ELSE 0 END, updated_at, id LIMIT ?`, [now, Math.min(100, Math.max(1, limit))]);
  for (const row of rows) {
    // Keep expiring tombstones so a late/crashed storage write remains discoverable next sweep.
    await store.batch([{ sql: `UPDATE catalog_video_uploads SET state = 'expiring', updated_at = ? WHERE id = ? AND state IN ('pending','completed','expiring') AND expires_at <= ?`, values: [now, String(row.id), now] }]);
    const claimed = (await store.all(`SELECT u.* FROM catalog_video_uploads u WHERE id = ? AND state = 'expiring'
      AND NOT EXISTS (SELECT 1 FROM artifacts a JOIN workflow_definition_videos v ON v.artifact_id = a.id WHERE a.${storage.column} = u.storage_key)`, [String(row.id)]))[0];
    if (!claimed) continue;
    try { await cleanCatalogMultipartUpload(store, storage, claimed); await storage.delete(String(claimed.storage_key)); }
    catch (error) { console.error("Could not clean catalog video upload", String(row.id), error); }
  }
}
