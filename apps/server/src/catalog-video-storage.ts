import type { BugsprayBindings } from "./cloudflare-storage.js";
import type { CatalogVideoStorage } from "./catalog-videos.js";
export function r2CatalogVideoStorage(env: Pick<BugsprayBindings, "ARTIFACTS">): CatalogVideoStorage {
  const bucket = env.ARTIFACTS;
  return { column: "object_key", async put(key, bytes, mimeType) { await bucket.put(key, bytes, { httpMetadata: { contentType: mimeType } }); }, async delete(key) { await bucket.delete(key); },
    multipart: {
      async initialize(key, mimeType) { return (await bucket.createMultipartUpload(key, { httpMetadata: { contentType: mimeType } })).uploadId; },
      async writePart(key, id, partNumber, bytes) { return (await bucket.resumeMultipartUpload(key,id).uploadPart(partNumber,bytes)).etag; },
      async complete(key, id, parts) { await bucket.resumeMultipartUpload(key,id).complete(parts.map(p => ({ partNumber: p.partNumber, etag: p.etag }))); },
      async abort(key, id) {
        if (!id) return; // Retain recovery bookkeeping; R2 lifecycle expires an unreturned provider ID.
        try { await bucket.resumeMultipartUpload(key,id).abort(); }
        catch (error) { if (!/NoSuchUpload|does not exist|not found|already.*(?:abort|complet)/i.test(String(error))) throw error; }
      },
      async cleanupParts() { /* R2 releases multipart parts on completion/abort. */ },
      async head(key) { return (await bucket.head(key))?.size ?? null; },
      async read(key, offset, length) { const object = await bucket.get(key, { range: { offset, length } }); if (!object) throw new Error("Catalog video object is unavailable."); return new Uint8Array(await object.arrayBuffer()); }
    }
  };
}
