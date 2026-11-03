import type { BugsprayBindings } from "./cloudflare-storage.js";
import type { CatalogVideoStorage } from "./catalog-videos.js";
export function r2CatalogVideoStorage(env: Pick<BugsprayBindings, "ARTIFACTS">): CatalogVideoStorage {
  return { column: "object_key", async put(key, bytes, mimeType) { await env.ARTIFACTS.put(key, bytes, { httpMetadata: { contentType: mimeType } }); }, async delete(key) { await env.ARTIFACTS.delete(key); } };
}
