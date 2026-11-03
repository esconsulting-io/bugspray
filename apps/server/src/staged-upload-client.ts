import { CATALOG_VIDEO_PART_BYTES, CATALOG_VIDEO_STAGED_MAX_BYTES, type CatalogVideoUploadStatus } from "../../shared/catalog-video-transfers.js";
import { open, stat } from "node:fs/promises";
import path from "node:path";

export type UploadField = "video" | "trace" | "screenshot" | "consoleLog" | "networkLog" | "reproScript";

export type PreparedUpload = {
  field: UploadField;
  path: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
};

type ApiRequest = (pathname: string, init?: RequestInit) => Promise<unknown>;

export async function prepareUpload(field: UploadField, filePath: string): Promise<PreparedUpload> {
  if (!path.isAbsolute(filePath)) throw new Error(`${field} path must be absolute: ${filePath}`);
  const fileStat = await stat(filePath);
  if (!fileStat.isFile()) throw new Error(`${field} path is not a file: ${filePath}`);
  if (fileStat.size === 0) throw new Error(`${field} file is empty: ${filePath}`);
  return {
    field,
    path: filePath,
    filename: path.basename(filePath),
    mimeType: uploadMimeType(field, filePath),
    sizeBytes: fileStat.size
  };
}

export function isRemoteBugsprayUrl(url: URL) {
  const hostname = url.hostname.toLowerCase();
  return hostname !== "localhost" && hostname !== "127.0.0.1" && hostname !== "[::1]";
}

export type CatalogUploadOptions = { catalogBasePath: string; requestId: string; signal?: AbortSignal; onProgress?: (bytes: number,total: number) => void };
export async function uploadStagedFiles(api: ApiRequest, files: PreparedUpload[], options?: CatalogUploadOptions) {
  if (options && (!/^\/product-workflows\/[^/]+\/video-uploads$/.test(options.catalogBasePath) || files.length !== 1 || files[0].field !== "video")) throw new Error("Catalog staging accepts one video at its workflow upload path.");
  const basePath = options?.catalogBasePath ?? "/uploads";
  const uploadIds: string[] = [];
  for (const file of files) {
    if (options && (file.sizeBytes < 1 || file.sizeBytes > CATALOG_VIDEO_STAGED_MAX_BYTES)) throw new Error("Staged workflow videos must be at most 500 MiB.");
    const created = await api(basePath, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      ...(options?.signal ? { signal: options.signal } : {}),
      body: JSON.stringify({
        ...(options ? { requestId: options.requestId } : { field: file.field }),
        filename: file.filename,
        mimeType: file.mimeType,
        sizeBytes: file.sizeBytes
      })
    }) as { id?: unknown; partSize?: unknown };
    if (typeof created.id !== "string" || !created.id || !Number.isSafeInteger(created.partSize) || Number(created.partSize) < 1) {
      throw new Error("bugspray returned an invalid staged upload response.");
    }
    const partSize = Number(created.partSize);
    if (options && partSize !== CATALOG_VIDEO_PART_BYTES) throw new Error("The catalog upload part size is unsupported.");
    const status = options ? await api(`${basePath}/${encodeURIComponent(created.id)}`, { signal: options.signal }) as CatalogVideoUploadStatus : undefined;
    const alreadyComplete = status && ["completed","consumed"].includes(status.state);
    const completedParts = new Map(status?.parts.map(p => [p.partNumber,p]) ?? []);
    const handle = await open(file.path, "r");
    try {
      const original = options ? await handle.stat() : undefined;
      if (original && original.size !== file.sizeBytes) throw new Error("The video changed size before transfer. Start a new request with the current file.");
      let offset = 0;
      let partNumber = 1;
      while (offset < file.sizeBytes) {
        const length = Math.min(partSize, file.sizeBytes - offset);
        const bytes = Buffer.allocUnsafe(length);
        let bytesRead = 0;
        while (bytesRead < length) {
          const read = await handle.read(bytes, bytesRead, length - bytesRead, offset + bytesRead);
          if (!read.bytesRead) throw new Error(`Could not read all bytes from ${file.path}.`);
          bytesRead += read.bytesRead;
        }
        const prior = completedParts.get(partNumber);
        if (prior && prior.contentHash !== Buffer.from(await crypto.subtle.digest("SHA-256",bytes)).toString("hex")) throw new Error("This file does not match the uploaded parts. Choose the original file or start a new transfer.");
        if (alreadyComplete && !prior) throw new Error("Completed upload part metadata is unavailable.");
        if (!prior) await api(`${basePath}/${encodeURIComponent(created.id)}/parts/${partNumber}`, {
          method: "PUT",
          ...(options?.signal ? { signal: options.signal } : {}),
          headers: { "Content-Type": "application/octet-stream" },
          body: new Blob([new Uint8Array(bytes)])
        });
        offset += bytesRead;
        options?.onProgress?.(offset,file.sizeBytes);
        partNumber += 1;
      }
      if (original) { const after = await handle.stat(); if (after.size !== original.size || after.mtimeMs !== original.mtimeMs) throw new Error("The video changed during transfer. Start a new request with a stable file."); }
    } finally {
      await handle.close();
    }
    if (!alreadyComplete) await api(`${basePath}/${encodeURIComponent(created.id)}/complete`, { method: "POST", ...(options?.signal ? { signal: options.signal } : {}) });
    uploadIds.push(created.id);
  }
  return uploadIds;
}

export function uploadMimeType(field: UploadField, filePath: string) {
  const extension = path.extname(filePath).toLowerCase();
  if (field === "video") {
    if (extension === ".mp4") return "video/mp4";
    if (extension === ".webm") return "video/webm";
  }
  if (field === "trace" && extension === ".zip") return "application/zip";
  if (field === "screenshot") {
    if (extension === ".png") return "image/png";
    if (extension === ".webp") return "image/webp";
    if (extension === ".jpg" || extension === ".jpeg") return "image/jpeg";
  }
  if ((field === "consoleLog" || field === "networkLog") && extension === ".json") return "application/json";
  if (field === "reproScript" && [".ts", ".js", ".mjs"].includes(extension)) return "text/plain";
  throw new Error(`${field} has an unsupported extension: ${extension || "none"}`);
}
