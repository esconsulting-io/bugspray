import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFile, readdir } from "node:fs/promises";
import { createCatalog, CatalogError } from "./catalog.js";
import { createSqliteCatalogStore } from "./catalog-sqlite.js";
import type { CatalogStore } from "./catalog-store.js";
import { cleanupCatalogVideos, consumeCatalogVideo, type CatalogVideoStorage } from "./catalog-videos.js";
import { videoFixture } from "./catalog-video-self-check.js";
import { createCandidateInventoryImports } from "./suite-inventory-import.js";

export async function checkVideoHistory(store: CatalogStore, storage?: CatalogVideoStorage) {
  const objects = new Map<string, Uint8Array>();
  const media: CatalogVideoStorage = storage ?? { column: "storage_path", async put(key, bytes) { objects.set(key, bytes); }, async delete(key) { objects.delete(key); } };
  const context = { principal: "user:history", canWrite: true, baseUrl: "https://catalog.example", videoStorage: media, downloadKey: "synthetic-history-key" };
  const api = createCatalog(store, context), reader = createCatalog(store, { ...context, canWrite: false });
  const p = (await api.create({ name: "Historical media checks", requestId: "vh-p" })).result.id;
  const a = (await api.createArea(p, { name: "Records", requestId: "vh-a" })).result.id;
  const w = (await api.createWorkflow(a, { name: "Save a view", behavior: "Save", expectedResult: "Restored filters", requestId: "vh-w" })).result.id;
  const other = (await api.createWorkflow(a, { name: "Other workflow", behavior: "Other", expectedResult: "Other", requestId: "vh-other" })).result.id;
  const fail = (value: Promise<unknown>, code: string) => assert.rejects(value, (e: unknown) => e instanceof CatalogError && e.code === code);
  const input = { title: "Original recording", note: "Original note", capturedAt: "2026-01-01T10:00:00Z", captureContext: "Synthetic v1", video: await videoFixture(), requestId: "vh-attach", expectedVersion: 1 };
  const attached = await api.attachWorkflowVideo(w, input), first = (await api.getWorkflow(w)).definition.videos[0];
  const original = await api.getWorkflowDefinition(w, attached.result.definitionId!);
  await api.updateWorkflow(w, { requestId: "vh-text", expectedVersion: 2, expectedResult: "New expectations" });
  assert.equal((await api.getWorkflow(w)).definition.videos[0].illustratedDefinitionId, original.id);
  const metadata = { requestId: "vh-metadata", expectedVersion: 3, title: "Revised title", note: null, illustratedDefinitionId: original.id };
  await fail(reader.updateWorkflowVideo(w, first.artifactId, metadata), "forbidden");
  await fail(api.updateWorkflowVideo(other, first.artifactId, { ...metadata, expectedVersion: 1 }), "not_found");
  await fail(api.updateWorkflowVideo(w, first.artifactId, { ...metadata, illustratedDefinitionId: (await api.getWorkflow(other)).definitionId }), "not_found");
  await fail(api.updateWorkflowVideo(w, first.artifactId, { ...metadata, extra: true }), "validation");
  const editor = createCatalog(store, { ...context, principal: "user:metadata-editor" });
  const edited = await editor.updateWorkflowVideo(w, first.artifactId, metadata);
  assert.equal((await editor.updateWorkflowVideo(w, first.artifactId, metadata)).replayed, true);
  await fail(editor.updateWorkflowVideo(w, first.artifactId, { ...metadata, title: "Changed retry" }), "request_conflict");
  const updated = (await api.getWorkflow(w)).definition.videos[0]; assert.equal(updated.author, "user:metadata-editor"); assert.equal(first.author, context.principal); assert.equal(updated.title, metadata.title); assert.equal(updated.note, null); assert.equal(updated.capturedAt, first.capturedAt); assert.equal(updated.captureContext, first.captureContext);
  const replacement = { ...input, video: await videoFixture("webm"), title: "Replacement recording", requestId: "vh-replace", expectedVersion: 4 };
  await fail(reader.replaceWorkflowVideo(w, first.artifactId, replacement), "forbidden");
  const replaced = await api.replaceWorkflowVideo(w, first.artifactId, replacement), second = (await api.getWorkflow(w)).definition.videos[0];
  assert.notEqual(second.artifactId, first.artifactId); assert.equal(second.illustratedDefinitionId, replaced.result.definitionId);
  assert.equal((await api.replaceWorkflowVideo(w, first.artifactId, replacement)).replayed, true);
  await fail(api.replaceWorkflowVideo(w, first.artifactId, { ...replacement, requestId: "vh-gone", expectedVersion: 5 }), "not_found");
  const detach = { requestId: "vh-detach", expectedVersion: 5 };
  await fail(reader.detachWorkflowVideo(w, second.artifactId, detach), "forbidden");
  const detached = await api.detachWorkflowVideo(w, second.artifactId, detach);
  assert.equal((await api.detachWorkflowVideo(w, second.artifactId, detach)).replayed, true);
  assert.deepEqual((await api.getWorkflow(w)).definition.videos, []);
  assert.deepEqual(await api.getWorkflowDefinition(w, original.id), { ...original, version: 6, currentDefinitionId: detached.result.definitionId });
  assert.equal((await api.getWorkflowDefinition(w, edited.result.definitionId!)).videos[0].title, metadata.title);
  assert.equal((await api.getWorkflowDefinition(w, replaced.result.definitionId!)).videos[0].artifactId, second.artifactId);
  const exact = await reader.resolveWorkflowDefinitions({ productId: p, references: [original.id, edited.result.definitionId!, replaced.result.definitionId!, detached.result.definitionId!].map(definitionId => ({ workflowId: w, definitionId })) });
  assert.deepEqual(exact.items.map(i => { assert.ok("definition" in i); return i.definition.videos.map(v => v.title); }), [[input.title], [metadata.title], [replacement.title], []]);
  await reader.getWorkflowVideoDownload(w, first.artifactId, { definitionId: original.id });
  await fail(reader.getWorkflowVideoDownload(w, first.artifactId), "not_found");
  // Retention must consult every historical association, including detached/replaced media.
  const beforeObjects = new Map(objects); await cleanupCatalogVideos(store, media, "2099-01-01T00:00:00Z", 100); assert.deepEqual(objects, beforeObjects);
  for (const [archive, restore] of [
    [() => api.archiveWorkflow(w, { requestId: "vh-wa", expectedVersion: 6 }), () => api.restoreWorkflow(w, { requestId: "vh-wr", expectedVersion: 7 })],
    [() => api.archiveArea(a, { requestId: "vh-aa", expectedVersion: 1 }), () => api.restoreArea(a, { requestId: "vh-ar", expectedVersion: 2 })],
    [() => api.archive(p, { requestId: "vh-pa", expectedVersion: 1 }), () => api.restore(p, { requestId: "vh-pr", expectedVersion: 2 })]
  ]) {
    await archive(); await reader.getWorkflowVideoDownload(w, first.artifactId, { definitionId: original.id });
    const inactive = await reader.resolveWorkflowDefinitions({ productId: p, references: [{ workflowId: w, definitionId: original.id }] }); assert.equal(inactive.items[0].status, "archived"); await restore();
  }
  // Real imported declarations continue resolving the same enduring workflow identity.
  await store.batch([{ sql: "UPDATE settings SET github_installation_id=123,github_repository_id=456,github_repository='example/synthetic-app' WHERE id=1", values: [] }]);
  const manifest = JSON.parse(await readFile(new URL("../../../docs/examples/suite-manifest.v1.json", import.meta.url), "utf8")); manifest.productId = p; manifest.suites.forEach((s: { workflowIds: string[] }) => { s.workflowIds = [w]; });
  const candidate = "a".repeat(40);
  const imports = createCandidateInventoryImports({ store, config: { workspaceId: "video-history", productId: p }, provider: async () => ({ getPullRequestHead: async () => ({ headSha: candidate }), readManifest: async () => ({ status: "found", text: JSON.stringify(manifest) }) }) });
  await imports.onEvent({ action: "opened", installationId: 123, repositoryId: 456, repository: manifest.repository, pullRequestNumber: 17, pullRequestUrl: "https://github.com/example/synthetic-app/pull/17", headSha: candidate, trigger: "ignored", reason: null, triggerSource: null, triggeredBy: null }, "pull_request");
  const links = await imports.workflowLinks({ productId: p, workflowId: w }); assert.equal(links.items[0].suites.length, 2);
  const reattached = await api.attachWorkflowVideo(w, { ...input, requestId: "vh-reattach", expectedVersion: 8 });
  const target = (await api.getWorkflow(w)).definition.videos[0].artifactId;
  // Pause the replacement just before transactional admission; a real text edit wins.
  let release!: () => void, ready!: () => void;
  const gate = new Promise<void>(r => { release = r; }), started = new Promise<void>(r => { ready = r; });
  const racingStore: CatalogStore = { all: store.all, async batch(commands) { if (commands.some(c => c.sql.includes("INSERT INTO catalog_mutations") && c.values.includes("vh-race"))) { ready(); await gate; } await store.batch(commands); } };
  const racing = createCatalog(racingStore, context).replaceWorkflowVideo(w, target, { ...replacement, requestId: "vh-race", expectedVersion: reattached.result.version });
  await started; const beforeArtifacts = await store.all("SELECT id FROM artifacts ORDER BY id", []);
  await api.updateWorkflow(w, { requestId: "vh-winner", expectedVersion: reattached.result.version, expectedResult: "Concurrent expectations" }); release(); await fail(racing, "version_conflict");
  assert.deepEqual(await store.all("SELECT id FROM artifacts ORDER BY id", []), beforeArtifacts);
  assert.equal((await store.all("SELECT * FROM catalog_mutations WHERE request_id='vh-race'", [])).length, 0);
  const staged = (await store.all("SELECT * FROM catalog_video_uploads WHERE workflow_id=? AND state='completed'", [w]))[0]; assert.ok(staged);
  await fail(consumeCatalogVideo(store, { ...context, principal: "user:other-owner" }, w, String(staged.id), { ...replacement, requestId: "vh-wrong-owner", expectedVersion: (await api.getWorkflow(w)).version }, "wrong-owner-replace", await api.getWorkflow(w), target), "upload_unavailable");
  await store.batch([{ sql: "UPDATE catalog_video_uploads SET expires_at='2000-01-01T00:00:00Z' WHERE id=?", values: [String(staged.id)] }]); await cleanupCatalogVideos(store, media);
  const snapshot = await api.getWorkflow(w);
  await fail(consumeCatalogVideo(store, context, w, String(staged.id), { ...replacement, requestId: "vh-expired", expectedVersion: snapshot.version }, "expired-replace", snapshot, target), "upload_unavailable");
  assert.equal((await api.getWorkflow(w)).definition.videos[0].artifactId, target);
  assert.deepEqual(await imports.workflowLinks({ productId: p, workflowId: w }), links);
  const replacementInput = { ...replacement, requestId: "vh-replace-after-import", expectedVersion: snapshot.version };
  const beforeRollback = await store.all("SELECT id FROM artifacts ORDER BY id", []);
  const failingStore: CatalogStore = { all: store.all, batch: commands => store.batch(commands.some(c => c.sql.includes("INSERT INTO artifacts")) ? [...commands, { sql: "INSERT INTO product_areas(id,product_id,name,name_key,version,author,created_at,updated_at) VALUES ('vh-invalid','missing','Bad','bad',1,'check','now','now')", values: [] }] : commands) };
  await assert.rejects(createCatalog(failingStore, context).replaceWorkflowVideo(w, target, replacementInput), /FOREIGN KEY/);
  assert.deepEqual(await store.all("SELECT id FROM artifacts ORDER BY id", []), beforeRollback);
  assert.equal((await api.getWorkflow(w)).definitionId, snapshot.definitionId);
  const afterImport = await api.replaceWorkflowVideo(w, target, replacementInput);
  assert.deepEqual(await imports.workflowLinks({ productId: p, workflowId: w }), links);
  const currentTarget = (await api.getWorkflow(w)).definition.videos[0].artifactId;
  await api.detachWorkflowVideo(w, currentTarget, { requestId: "vh-detach-after-import", expectedVersion: afterImport.result.version });
  assert.deepEqual(await imports.workflowLinks({ productId: p, workflowId: w }), links);
  assert.equal((await api.getWorkflowDefinition(w, original.id)).videos[0].artifactId, first.artifactId);
  return { first: first.artifactId, second: second.artifactId, workflowId: w, originalId: original.id, productId: p };
}
if (import.meta.url === `file://${process.argv[1]}`) {
  const db = new DatabaseSync(":memory:");
  for (const file of (await readdir(new URL("../../../migrations/", import.meta.url))).filter(f => f.endsWith(".sql")).sort()) db.exec(await readFile(new URL(`../../../migrations/${file}`, import.meta.url), "utf8"));
  try { await checkVideoHistory(createSqliteCatalogStore(db)); console.log("Video metadata/replace/detach, exact history, retention, races and real suite declaration compatibility passed"); } finally { db.close(); }
}
