import { mkdir, writeFile, rm, open, rename, stat } from "node:fs/promises";
import { createReadStream, createWriteStream } from "node:fs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import path from "node:path";
import type { CatalogVideoStorage } from "./catalog-videos.js";
export function localCatalogVideoStorage(dataDirectory: string): CatalogVideoStorage {
  function resolve(key: string) {
    const relative = path.relative(dataDirectory, key);
    if (!/^catalog-videos\/[a-zA-Z0-9-]+\/[a-f0-9]{64}\.(mp4|webm)$/.test(relative)) throw new Error("Invalid catalog media storage key.");
    return key;
  }
  function partsDirectory(key: string, id: string) {
    if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error("Invalid catalog multipart identifier.");
    return path.join(`${resolve(key)}.parts`,id);
  }
  return { column: "storage_path", key: namespaceKey => path.join(dataDirectory, namespaceKey),
    async put(key, bytes) { const file = resolve(key); await mkdir(path.dirname(file), { recursive: true }); await writeFile(file, bytes); }, async delete(key) { await rm(resolve(key), { force: true }); },
    multipart: {
      async initialize(key) { const id = crypto.randomUUID(); await mkdir(partsDirectory(key,id), { recursive: true }); return id; },
      async writePart(key,id,partNumber,bytes) {
        const directory = partsDirectory(key,id); await mkdir(directory,{recursive:true});
        const temporary = path.join(directory,`part-${partNumber}-${crypto.randomUUID()}.tmp`);
        await writeFile(temporary,bytes); await rename(temporary,path.join(directory,`${partNumber}.part`));
        return Buffer.from(await crypto.subtle.digest("SHA-256",bytes)).toString("hex");
      },
      async complete(key,id,parts) {
        const directory = partsDirectory(key,id), temporary = path.join(directory,`assembly-${crypto.randomUUID()}.tmp`);
        async function* chunks() { for (const part of parts) yield* createReadStream(path.join(directory,`${part.partNumber}.part`)); }
        await pipeline(Readable.from(chunks()),createWriteStream(temporary,{flags:"wx"}));
        await rename(temporary,resolve(key));
      },
      async abort(key) { await rm(`${resolve(key)}.parts`,{recursive:true,force:true}); },
      async cleanupParts(key) { await rm(`${resolve(key)}.parts`,{recursive:true,force:true}); },
      async head(key) { try { return (await stat(resolve(key))).size; } catch(error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; } },
      async read(key,offset,length) { const handle = await open(resolve(key),"r"); try { const bytes = Buffer.alloc(length); const {bytesRead} = await handle.read(bytes,0,length,offset); return bytes.subarray(0,bytesRead); } finally { await handle.close(); } }
    }
  };
}
