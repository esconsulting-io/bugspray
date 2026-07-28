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

export async function uploadStagedFiles(api: ApiRequest, files: PreparedUpload[]) {
  const uploadIds: string[] = [];
  for (const file of files) {
    const created = await api("/uploads", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        field: file.field,
        filename: file.filename,
        mimeType: file.mimeType,
        sizeBytes: file.sizeBytes
      })
    }) as { id?: unknown; partSize?: unknown };
    if (typeof created.id !== "string" || !created.id || !Number.isSafeInteger(created.partSize) || Number(created.partSize) < 1) {
      throw new Error("bugspray returned an invalid staged upload response.");
    }
    const partSize = Number(created.partSize);
    const handle = await open(file.path, "r");
    try {
      let offset = 0;
      let partNumber = 1;
      while (offset < file.sizeBytes) {
        const length = Math.min(partSize, file.sizeBytes - offset);
        const bytes = Buffer.allocUnsafe(length);
        const { bytesRead } = await handle.read(bytes, 0, length, offset);
        if (bytesRead !== length) throw new Error(`Could not read all bytes from ${file.path}.`);
        await api(`/uploads/${encodeURIComponent(created.id)}/parts/${partNumber}`, {
          method: "PUT",
          headers: { "Content-Type": "application/octet-stream" },
          body: new Blob([new Uint8Array(bytes)])
        });
        offset += bytesRead;
        partNumber += 1;
      }
    } finally {
      await handle.close();
    }
    await api(`/uploads/${encodeURIComponent(created.id)}/complete`, { method: "POST" });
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
