import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import type { Download } from "@playwright/test";
import { DiscoveryDownloads, MAX_DISCOVERY_DOWNLOAD_BYTES } from "./discovery-files.js";

const directory = await mkdtemp(path.join(tmpdir(), "bugspray-download-limits-"));
function download(stream: Readable, cancel = async () => {}) {
  return { suggestedFilename: () => "../../export.csv", createReadStream: async () => stream, cancel } as unknown as Download;
}
try {
  const files = new DiscoveryDownloads(path.join(directory, "normal"));
  const stream = new Readable({ read() {} });
  const capturing = files.capture(download(stream));
  const pending = files.list().downloads[0];
  assert.equal(pending.status, "pending");
  await assert.rejects(files.read({ downloadId: pending.id }), /pending/);
  stream.push(Buffer.from("Montréal ☕"));
  stream.push(null);
  await capturing;
  const entry = files.list().downloads[0];
  assert.equal(entry.status, "complete");
  assert.equal((await files.read({ downloadId: entry.id })).content, "Montréal ☕");
  await assert.rejects(files.read({ downloadId: "../../export.csv" }), /not found/);
  await assert.rejects(files.read({ downloadId: entry.id, offset: entry.sizeBytes + 1 }), /offset/);
  await assert.rejects(files.read({ downloadId: entry.id, maxBytes: 65537 }));
  assert.deepEqual(await readdir(path.join(directory, "normal")), [entry.id], "suggested filenames never select runner paths");
  await files.capture(download(Readable.from([])));
  const empty = files.list().downloads[1];
  assert.equal((await files.read({ downloadId: empty.id })).content, "");
  assert.equal((await files.read({ downloadId: empty.id })).eof, true);

  let cancelled = 0;
  const capped = new DiscoveryDownloads(path.join(directory, "capped"));
  await capped.capture(download(Readable.from([Buffer.alloc(MAX_DISCOVERY_DOWNLOAD_BYTES + 1)]), async () => { cancelled++; }));
  const failed = capped.list().downloads[0];
  assert.equal(failed.status, "failed");
  assert.match(failed.error!, /20 MiB/);
  assert.equal(cancelled, 1);
  assert.deepEqual(await readdir(path.join(directory, "capped")), [], "failed partial captures are removed");
  await assert.rejects(capped.read({ downloadId: failed.id }), /failed/);

  const quota = new DiscoveryDownloads(path.join(directory, "quota"));
  await Promise.all(Array.from({ length: 12 }, () => quota.capture(download(Readable.from(["one byte"]), async () => { cancelled++; }))));
  assert.equal(quota.list().downloads.length, 10);
  assert.equal(quota.list().cancelledDownloads, 2);
  assert.equal(cancelled, 3);
  console.log("discovery downloads: pending/empty/failed files, byte and count caps, foreign IDs, path isolation, paging bounds and partial cleanup passed");
} finally {
  await rm(directory, { recursive: true, force: true });
}
