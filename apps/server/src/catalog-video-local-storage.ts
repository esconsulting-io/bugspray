import { mkdir, writeFile, rm } from "node:fs/promises";
import path from "node:path";
import type { CatalogVideoStorage } from "./catalog-videos.js";
export function localCatalogVideoStorage(dataDirectory: string): CatalogVideoStorage {
  function resolve(key: string) {
    const relative = path.relative(dataDirectory, key);
    if (!/^catalog-videos\/[a-zA-Z0-9-]+\/[a-f0-9]{64}\.(mp4|webm)$/.test(relative)) throw new Error("Invalid catalog media storage key.");
    return key;
  }
  return { column: "storage_path", key: namespaceKey => path.join(dataDirectory, namespaceKey), async put(key, bytes) { const file = resolve(key); await mkdir(path.dirname(file), { recursive: true }); await writeFile(file, bytes); }, async delete(key) { await rm(resolve(key), { force: true }); } };
}
