import type { BugsprayBindings } from "./cloudflare-storage.js";
import { CatalogError } from "./catalog-common.js";

/** Where blueprint example images and check screenshots keep their bytes: the artifact store (R2 hosted, filesystem locally). */
export type BlueprintAssetStorage = {
  put(key: string, bytes: Uint8Array, contentType: string): Promise<void>;
  get(key: string): Promise<Uint8Array | null>;
};
export const blueprintImageTypes = ["image/png", "image/jpeg", "image/webp"] as const;
export type BlueprintImageType = typeof blueprintImageTypes[number];
export const MAX_BLUEPRINT_IMAGE_BYTES = 2 * 1024 * 1024;
export const blueprintAssetKey = (assetId: string) => `blueprint-assets/${assetId}`;

/** The image type the bytes actually are, from their signature; null for anything else. */
export function sniffImageType(bytes: Uint8Array): BlueprintImageType | null {
  const starts = (...signature: number[]) => signature.every((value, index) => bytes[index] === value);
  if (starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
  if (starts(0xff, 0xd8, 0xff)) return "image/jpeg";
  if (starts(0x52, 0x49, 0x46, 0x46) && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return "image/webp";
  return null;
}

/** Rejects empty, oversized, and mislabelled images. `claimed` is the declared type (header or screenshot field). */
export function checkedImage(bytes: Uint8Array, claimed: string | undefined, field: string): BlueprintImageType {
  const type = (claimed ?? "").split(";")[0].trim().toLowerCase();
  if (!blueprintImageTypes.includes(type as BlueprintImageType)) throw new CatalogError(415, "unsupported_media_type", "Send a PNG, JPEG or WebP image.", { [field]: ["Use image/png, image/jpeg or image/webp."] });
  if (!bytes.byteLength) throw new CatalogError(400, "validation", "The image is empty.", { [field]: ["The image is empty."] });
  if (bytes.byteLength > MAX_BLUEPRINT_IMAGE_BYTES) throw new CatalogError(413, "too_large", "Images can be at most 2 MiB.", { [field]: ["Images can be at most 2 MiB."] });
  if (sniffImageType(bytes) !== type) throw new CatalogError(400, "validation", `The image bytes are not a ${type.slice(6).toUpperCase()} image.`, { [field]: ["The bytes do not match the image type."] });
  return type as BlueprintImageType;
}

export function r2BlueprintAssetStorage(env: Pick<BugsprayBindings, "ARTIFACTS">): BlueprintAssetStorage {
  return {
    async put(key, bytes, contentType) { await env.ARTIFACTS.put(key, bytes, { httpMetadata: { contentType } }); },
    async get(key) { const object = await env.ARTIFACTS.get(key); return object ? new Uint8Array(await object.arrayBuffer()) : null; }
  };
}
