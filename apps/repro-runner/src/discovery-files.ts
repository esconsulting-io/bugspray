import { createHash, randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, open, rm } from "node:fs/promises";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { Download } from "@playwright/test";
import { readDiscoveryDownloadSchema } from "../../shared/discovery-controls.js";

export const MAX_DISCOVERY_DOWNLOAD_BYTES = 20 * 1024 * 1024;
const MAX_DOWNLOADS = 10;

type CapturedDownload = {
  id: string;
  filename: string;
  status: "pending" | "complete" | "failed";
  sizeBytes: number;
  sha256?: string;
  error?: string;
};

/** Retain only session-owned downloads; never expose runner paths or accept caller paths. */
export class DiscoveryDownloads {
  private readonly downloads = new Map<string, CapturedDownload>();
  private cancelledDownloads = 0;
  constructor(private readonly directory: string) {}

  async capture(download: Download) {
    if (this.downloads.size >= MAX_DOWNLOADS) {
      this.cancelledDownloads++;
      await download.cancel();
      return;
    }
    const id = randomUUID();
    const entry: CapturedDownload = { id, filename: download.suggestedFilename(), status: "pending", sizeBytes: 0 };
    this.downloads.set(id, entry);
    const filename = path.join(this.directory, id);
    try {
      await mkdir(this.directory, { recursive: true });
      const stream = await download.createReadStream();
      if (!stream) throw new Error("Download stream is unavailable.");
      const hash = createHash("sha256");
      const bounded = new Transform({ transform(chunk: Buffer, _encoding, callback) {
        entry.sizeBytes += chunk.length;
        if (entry.sizeBytes > MAX_DISCOVERY_DOWNLOAD_BYTES) {
          callback(new Error("Download exceeds the 20 MiB inspection limit."));
        } else {
          hash.update(chunk);
          callback(null, chunk);
        }
      } });
      await pipeline(stream, bounded, createWriteStream(filename, { flags: "wx", mode: 0o600 }));
      entry.sha256 = hash.digest("hex");
      entry.status = "complete";
    } catch (error) {
      entry.status = "failed";
      entry.error = error instanceof Error ? error.message : "Download failed.";
      await download.cancel().catch(() => {});
      await rm(filename, { force: true });
    }
  }

  list() {
    return { downloads: [...this.downloads.values()].map(entry => ({ ...entry })), limit: MAX_DOWNLOADS, cancelledDownloads: this.cancelledDownloads };
  }

  async read(input: unknown) {
    const { downloadId, offset, maxBytes, encoding } = readDiscoveryDownloadSchema.parse(input);
    const entry = this.downloads.get(downloadId);
    if (!entry) throw new Error("Download not found in this discovery session.");
    if (entry.status !== "complete") throw new Error(`Download is ${entry.status}${entry.error ? `: ${entry.error}` : "."}`);
    if (offset > entry.sizeBytes) throw new Error("offset exceeds the download size.");
    const handle = await open(path.join(this.directory, entry.id), "r");
    try {
      const buffer = Buffer.alloc(Math.min(maxBytes, entry.sizeBytes - offset));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
      const nextOffset = offset + bytesRead;
      return { ...entry, offset, bytesRead, nextOffset, eof: nextOffset === entry.sizeBytes, encoding,
        content: buffer.subarray(0, bytesRead).toString(encoding === "utf8" ? "utf8" : "base64") };
    } finally {
      await handle.close();
    }
  }
}
