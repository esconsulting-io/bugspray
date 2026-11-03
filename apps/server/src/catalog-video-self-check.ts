import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFile } from "node:fs/promises";
import { createCatalog, CatalogError } from "./catalog.js";
import { createSqliteCatalogStore, initializeCatalog } from "./catalog-sqlite.js";
import type { CatalogStore } from "./catalog-store.js";
import { cleanupCatalogVideos, consumeCatalogVideo, decodeCatalogVideo, type CatalogVideoStorage } from "./catalog-videos.js";
import { hasArtifactDownloadAccess } from "./access.js";

export async function videoFixture(format: "mp4" | "webm" = "mp4") {
  const bytes = await readFile(new URL(`./fixtures/catalog-videos/reference.${format}`, import.meta.url));
  return { filename: `reference.${format}`, mimeType: `video/${format}`, dataBase64: bytes.toString("base64") };
}
export async function checkVideos(store: CatalogStore, storage?: CatalogVideoStorage) {
  const objects = new Map<string, Uint8Array>();
  const memory: CatalogVideoStorage = storage ?? { column: "storage_path", async put(key, bytes) { objects.set(key, bytes); }, async delete(key) { objects.delete(key); } };
  const context = { principal: "user:video-check", canWrite: true, baseUrl: "https://qa.example", videoStorage: memory, downloadKey: "synthetic-video-download-signing-key" };
  const owner = createCatalog(store, context), reader = createCatalog(store, { ...context, canWrite: false });
  const p = (await owner.create({ requestId: "video-p", name: "Video checks" })).result.id;
  const a = (await owner.createArea(p, { requestId: "video-a", name: "References" })).result.id;
  const w = (await owner.createWorkflow(a, { requestId: "video-w", name: "Optional reference", behavior: "Open view", expectedResult: "View visible" })).result.id;
  const other = (await owner.createWorkflow(a, { requestId: "video-other", name: "Other reference", behavior: "Open other", expectedResult: "Other visible" })).result.id;
  const noVideo = await owner.getWorkflow(w); assert.deepEqual(noVideo.definition.videos, []);
  const toEof = Buffer.from((await videoFixture()).dataBase64, "base64");
  for (let offset = 0; offset + 8 <= toEof.length;) {
    const length = toEof.readUInt32BE(offset);
    if (toEof.toString("ascii", offset + 4, offset + 8) === "mdat" && offset + length === toEof.length) { toEof.writeUInt32BE(0, offset); break; }
    if (length < 8) break;
    offset += length;
  }
  assert.ok(decodeCatalogVideo({ ...(await videoFixture()), dataBase64: toEof.toString("base64") }).length);
  const video = await videoFixture(), input = { requestId: "video-attach", expectedVersion: 1, title: "Synthetic walkthrough", video, capturedAt: "2026-01-01T10:00:00Z", captureContext: "Synthetic app" };
  const fails = (promise: Promise<unknown>, code: string) => assert.rejects(promise, (e: unknown) => e instanceof CatalogError && e.code === code);
  await fails(reader.attachWorkflowVideo(w, input), "forbidden");
  await fails(owner.attachWorkflowVideo(w, { ...input, uploadId: "mixed-inline-and-staged" }), "validation");
  if (memory.multipart) assert.equal((await owner.listWorkflowVideos(w)).limits.staged?.maxBytes, 500 * 1024 * 1024);
  await fails(owner.attachWorkflowVideo(w, { ...input, illustratedDefinitionId: (await owner.getWorkflow(other)).definitionId }), "not_found");
  for (const bad of [{ ...video, dataBase64: Buffer.from("not a video").toString("base64") }, { ...video, mimeType: "text/html" }, { ...video, filename: "wrong.webm" }]) await fails(owner.attachWorkflowVideo(w, { ...input, video: bad }), "unsupported_media");
  await fails(owner.attachWorkflowVideo(w, { ...input, title: " " }), "validation");
  await fails(owner.attachWorkflowVideo(w, { ...input, capturedAt: "yesterday" }), "validation");
  assert.throws(() => decodeCatalogVideo({ ...video, dataBase64: "A".repeat(35 * 1024 * 1024) }), (e: unknown) => e instanceof CatalogError && e.status === 413);
  assert.throws(() => decodeCatalogVideo({ ...video, dataBase64: "AA!=" }), /canonical base64/);
  const results = await Promise.all([owner.attachWorkflowVideo(w, input), owner.attachWorkflowVideo(w, input)]);
  assert.deepEqual(results[0].result, results[1].result);
  assert.ok(results.some(r => r.replayed));
  const attached = await owner.getWorkflow(w), first = attached.definition.videos[0];
  assert.equal(attached.version, 2); assert.equal(attached.definition.videos.length, 1);
  assert.equal(first.illustratedDefinitionId, attached.definitionId);
  assert.equal(first.capturedAt, input.capturedAt); assert.equal(first.author, context.principal);
  assert.doesNotMatch(JSON.stringify(attached), /storage_key|storagePath|object_key|dataBase64|catalog-videos\//);
  assert.equal((await owner.attachWorkflowVideo(w, input)).replayed, true);
  assert.equal((await owner.attachWorkflowVideo(w, { ...input, note: null })).replayed, true, "omitted optional metadata and null normalize to the same request");
  await fails(owner.attachWorkflowVideo(w, { ...input, title: "Changed retry" }), "request_conflict");
  const artifacts = await store.all("SELECT * FROM artifacts WHERE id = ?", [first.artifactId]); assert.equal(artifacts.length, 1); assert.equal(artifacts[0].finding_id, null); assert.equal(artifacts[0].repro_run_id, null);
  const download = await reader.getWorkflowVideoDownload(w, first.artifactId, { definitionId: attached.definitionId });
  assert.equal(hasArtifactDownloadAccess(download.downloadUrl, context.downloadKey), true);
  const wrongId = new URL(download.downloadUrl); wrongId.pathname = "/mcp/artifacts/wrong"; assert.equal(hasArtifactDownloadAccess(wrongId, context.downloadKey), false);
  assert.equal(hasArtifactDownloadAccess(download.downloadUrl, context.downloadKey, Date.parse(download.expiresAt)), false);
  await fails(reader.getWorkflowVideoDownload(other, first.artifactId), "not_found");
  await fails(reader.getWorkflowVideoDownload(w, first.artifactId, { definitionId: noVideo.definitionId }), "not_found");
  const edited = await owner.updateWorkflow(w, { requestId: "video-text-edit", expectedVersion: 2, behavior: "Updated text" });
  assert.equal((await owner.getWorkflow(w)).definition.videos[0].illustratedDefinitionId, attached.definitionId);
  assert.deepEqual((await owner.getWorkflowDefinition(w, attached.definitionId)).videos, attached.definition.videos);
  assert.deepEqual((await owner.getWorkflowDefinition(w, noVideo.definitionId)).videos, []);
  // A losing version writes retryable staging, but no artifact, association or receipt.
  const before = (await store.all("SELECT id FROM artifacts", [])).length;
  const stale = { ...input, video: await videoFixture("webm"), requestId: "video-stale", expectedVersion: 2, capturedAt: undefined, captureContext: undefined };
  await fails(owner.attachWorkflowVideo(w, stale), "version_conflict");
  assert.equal((await store.all("SELECT id FROM artifacts", [])).length, before);
  const upload = (await store.all("SELECT * FROM catalog_video_uploads WHERE state = 'completed' AND workflow_id = ?", [w]))[0]; assert.ok(upload);
  const attempted = { ...stale, expectedVersion: 3 };
  await fails(consumeCatalogVideo(store, { ...context, principal: "user:wrong" }, w, String(upload.id), attempted, "wrong-owner", await owner.getWorkflow(w)), "upload_unavailable");
  await fails(consumeCatalogVideo(store, context, other, String(upload.id), { ...attempted, expectedVersion: 1 }, "wrong-workflow", await owner.getWorkflow(other)), "upload_unavailable");
  const recovered = await owner.attachWorkflowVideo(w, attempted); assert.equal(recovered.result.version, 4);
  assert.equal((await store.all("SELECT id FROM catalog_video_uploads WHERE id = ?", [String(upload.id)])).length, 1, "updated expectedVersion reuses staged bytes");
  // A real constraint failure after artifact/association construction rolls the whole batch back.
  const beforeRollback = await store.all("SELECT id FROM artifacts ORDER BY id", []);
  const beforeDefinitions = await store.all("SELECT id FROM workflow_definitions WHERE workflow_id = ?", [other]);
  const failingStore: CatalogStore = { all: (sql, values) => store.all(sql, values), batch: commands => store.batch(commands.some(c => c.sql.includes("INSERT INTO artifacts")) ? [...commands, { sql: "INSERT INTO product_areas(id,product_id,name,name_key,version,author,created_at,updated_at) VALUES ('video-rollback-invalid','missing-parent','Invalid','invalid',1,'fixture','now','now')", values: [] }] : commands) };
  const rollbackInput = { ...input, requestId: "video-rollback", expectedVersion: 1 };
  await assert.rejects(createCatalog(failingStore, context).attachWorkflowVideo(other, rollbackInput), /FOREIGN KEY/);
  assert.deepEqual(await store.all("SELECT id FROM artifacts ORDER BY id", []), beforeRollback);
  assert.deepEqual(await store.all("SELECT id FROM workflow_definitions WHERE workflow_id = ?", [other]), beforeDefinitions);
  assert.equal((await store.all("SELECT * FROM catalog_mutations WHERE principal = ? AND request_id = ?", [context.principal, rollbackInput.requestId])).length, 0);
  assert.equal((await store.all("SELECT state FROM catalog_video_uploads WHERE workflow_id = ?", [other]))[0].state, "completed");
  const rollbackRetry = await owner.attachWorkflowVideo(other, rollbackInput); assert.equal(rollbackRetry.result.version, 2);
  // Consume wins before cleanup: consumed and historically referenced media are retained.
  await cleanupCatalogVideos(store, memory, "2099-01-01T00:00:00Z");
  assert.equal((await store.all("SELECT state FROM catalog_video_uploads WHERE id = ?", [String(upload.id)]))[0].state, "consumed");
  assert.equal((await owner.listWorkflowVideos(w)).items.length, 2);
  // Cleanup wins: completion/consumption cannot resurrect the expired claim.
  const expiring = { ...input, requestId: "video-expiry", expectedVersion: 2 };
  await fails(owner.attachWorkflowVideo(other, { ...expiring, expectedVersion: 1 }), "version_conflict");
  const expiry = (await store.all("SELECT * FROM catalog_video_uploads WHERE workflow_id = ? AND state = 'completed'", [other]))[0];
  await store.batch([{ sql: "UPDATE catalog_video_uploads SET expires_at = ? WHERE id = ?", values: ["2000-01-01T00:00:00Z", String(expiry.id)] }]);
  await cleanupCatalogVideos(store, memory);
  await fails(consumeCatalogVideo(store, context, other, String(expiry.id), expiring, "expired", await owner.getWorkflow(other)), "upload_unavailable");
  // Retry deletion failures, and rediscover late writes using the expiring tombstone.
  let deletes = 0;
  const failing = { ...memory, async delete(key: string) { deletes++; if (deletes === 1) throw new Error("synthetic deletion failure"); await memory.delete(key); } };
  await cleanupCatalogVideos(store, failing); await cleanupCatalogVideos(store, failing); assert.ok(deletes >= 2);
  await owner.archiveWorkflow(w, { requestId: "video-archive", expectedVersion: 4 });
  await owner.restoreWorkflow(w, { requestId: "video-restore", expectedVersion: 5 });
  assert.equal((await owner.getWorkflowDefinition(w, edited.result.definitionId!)).videos[0].artifactId, first.artifactId);
  assert.equal((await owner.getWorkflow(w)).definition.videos.length, 2);
  const batch = await reader.resolveWorkflowDefinitions({ productId: p, references: [noVideo.definitionId, attached.definitionId, edited.result.definitionId!].map(definitionId => ({ workflowId: w, definitionId })) });
  assert.deepEqual(batch.items.map(item => { assert.ok("definition" in item); return item.definition.videos; }), [[], attached.definition.videos, attached.definition.videos], "exact batch reads preserve the original attachment sets after later clips, edits and archive/restore");
  const wrongProduct = await reader.resolveWorkflowDefinitions({ productId: crypto.randomUUID(), references: [{ workflowId: w, definitionId: attached.definitionId }] });
  assert.equal(wrongProduct.items[0].status, "unavailable");

  // Force both interleavings across the expiry boundary. The attachment request captures
  // its pre-expiry admission time; the cleaner runs after expiry. Batches must arbitrate.
  for (const order of ["consume-first", "cleanup-first"] as const) {
    const raceId = (await owner.createWorkflow(a, { requestId: `video-race-${order}`, name: `Race ${order}`, behavior: "Open", expectedResult: "Visible" })).result.id;
    const uploadId = crypto.randomUUID(), namespace = `catalog-videos/${raceId}/${"a".repeat(64)}.mp4`, key = memory.key?.(namespace) ?? namespace;
    await store.batch([{ sql: "INSERT INTO catalog_video_uploads(id,workflow_id,owner_principal,filename,mime_type,size_bytes,state,storage_key,expires_at,created_at,updated_at) VALUES (?,?,?,'race.mp4','video/mp4',16,'completed',?,'2099-01-01T00:00:00Z','now','now')", values: [uploadId, raceId, context.principal, key] }]);
    await memory.put(key, Buffer.from(video.dataBase64, "base64"), video.mimeType);
    const snapshot = await owner.getWorkflow(raceId);
    let release!: () => void, entered!: () => void;
    const paused = new Promise<void>(r => { release = r; }), ready = new Promise<void>(r => { entered = r; });
    const racingStore: CatalogStore = {
      async all(sql, values) { const result = await store.all(sql, values); if (order === "consume-first" && sql.startsWith("SELECT id FROM catalog_video_uploads")) { entered(); await paused; } return result; },
      async batch(commands) { if (order === "cleanup-first" && commands.some(c => c.sql.includes("INSERT INTO catalog_mutations"))) { entered(); await paused; } return store.batch(commands); }
    };
    const raceInput = { requestId: `race-consume-${order}`, expectedVersion: 1, title: "Race reference" };
    if (order === "consume-first") {
      const cleaning = cleanupCatalogVideos(racingStore, memory, "2100-01-01T00:00:00Z", 100); await ready;
      await consumeCatalogVideo(store, context, raceId, uploadId, raceInput, order, snapshot); release(); await cleaning;
      assert.equal((await owner.getWorkflow(raceId)).definition.videos.length, 1);
      assert.equal((await store.all("SELECT state FROM catalog_video_uploads WHERE id = ?", [uploadId]))[0].state, "consumed");
    } else {
      const consuming = consumeCatalogVideo(racingStore, context, raceId, uploadId, raceInput, order, snapshot); await ready;
      await cleanupCatalogVideos(store, memory, "2100-01-01T00:00:00Z", 100); release(); await fails(consuming, "upload_unavailable");
      assert.equal((await owner.getWorkflow(raceId)).definition.videos.length, 0);
      assert.equal((await store.all("SELECT state FROM catalog_video_uploads WHERE id = ?", [uploadId]))[0].state, "expiring");
    }
  }
  // Ten attachments are admitted; the eleventh leaves saved content and history untouched.
  for (let n = 2; n < 10; n++) await owner.attachWorkflowVideo(w, { ...input, requestId: `video-limit-${n}`, expectedVersion: 6 + n - 2 });
  await fails(owner.attachWorkflowVideo(w, { ...input, requestId: "video-limit-over", expectedVersion: 14 }), "attachment_limit");
  assert.equal((await owner.getWorkflow(w)).definition.videos.length, 10);
  assert.deepEqual((await owner.getWorkflowDefinition(w, attached.definitionId)).videos, attached.definition.videos);
  await owner.replaceWorkflowVideo(w, first.artifactId, { ...input, requestId: "video-replace-at-limit", expectedVersion: 14 });
  assert.equal((await owner.getWorkflow(w)).definition.videos.length, 10, "replacement swaps one association at the attachment limit");
  assert.deepEqual((await owner.getWorkflowDefinition(w, attached.definitionId)).videos, attached.definition.videos);
  return { owner, reader, workflowId: w, first };
}
if (import.meta.url === `file://${process.argv[1]}`) {
  const db = new DatabaseSync(":memory:"); db.exec("PRAGMA foreign_keys=ON; CREATE TABLE artifacts(id TEXT PRIMARY KEY,finding_id TEXT,repro_run_id TEXT,kind TEXT,filename TEXT,mime_type TEXT,size_bytes INTEGER,storage_path TEXT,created_at TEXT)"); initializeCatalog(db);
  try { await checkVideos(createSqliteCatalogStore(db)); console.log("Catalog video ownership, retry, immutable history, limits, signing and cleanup checks passed"); } finally { db.close(); }
}
