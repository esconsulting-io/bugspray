import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { BlueprintAssetStorage } from "./blueprints-assets.js";

/** Blueprint images under <data>/artifacts/blueprint-assets/<assetId>, beside finding artifacts. */
export function localBlueprintAssetStorage(dataDirectory: string): BlueprintAssetStorage {
  const resolve = (key: string) => {
    if (!/^blueprint-assets\/bpa_[A-Za-z0-9_-]{8,64}$/.test(key)) throw new Error("Invalid blueprint asset storage key.");
    return path.join(dataDirectory, "artifacts", key);
  };
  return {
    async put(key, bytes) { const file = resolve(key); await mkdir(path.dirname(file), { recursive: true }); await writeFile(file, bytes); },
    async get(key) {
      try { return new Uint8Array(await readFile(resolve(key))); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
    }
  };
}
