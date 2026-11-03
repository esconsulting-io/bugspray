import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { REGISTRY_MAX_BYTES } from "../../shared/suite-registry.js";
import { createSuiteRegistry, parseSuiteManifest, registryDigest, SuiteRegistryError } from "./suite-registry.js";
import { createSqliteSuiteRegistryStore, initializeSuiteRegistry } from "./suite-registry-sqlite.js";
import type { SuiteRegistryStore } from "./suite-registry-store.js";

export const exampleText = readFileSync(new URL("../../../docs/examples/suite-manifest.v1.json", import.meta.url), "utf8");
export const exampleScope = { workspaceId: "synthetic", repository: "example/synthetic-app", productId: "11111111-1111-4111-8111-111111111111" };
const fails = (code: SuiteRegistryError["code"]) => (error: unknown) => error instanceof SuiteRegistryError && error.code === code;
export async function checkSuiteRegistry(store: SuiteRegistryStore) {
  const registry = createSuiteRegistry(store, { scope: exampleScope, canImport: true });
  const binding = { candidateCommit: "a".repeat(40), manifestPath: ".bugspray/suites.json", manifestDigest: await registryDigest(exampleText) };
  const first = await registry.importManifest(binding, exampleText);
  assert.equal(first.catalogResolution, "pending_syn_1427");
  assert.equal(first.manifest.suites.length, 2);
  const corrupt = createSuiteRegistry({ ...store, all: async () => [{ manifest_text: "{}", imported_at: "now" }] }, { scope: exampleScope, canImport: false });
  await assert.rejects(corrupt.read(binding), fails("corrupt_inventory"));
  assert.deepEqual(await registry.importManifest(binding, exampleText), first, "retry preserves snapshot and import timestamp");
  const concurrent = await Promise.all(Array.from({ length: 4 }, () => registry.importManifest(binding, exampleText)));
  assert.ok(concurrent.every(s => s.id === first.id));
  assert.equal((await registry.getSuites(binding, ["navigation"])).suites[0].id, "navigation", "unchanged suites remain available without diff filtering");
  await assert.rejects(registry.getSuites(binding, ["navigation", "invented"]), fails("unknown_suite"));
  await assert.rejects(registry.getSuites(binding, ["navigation", "navigation"]), fails("validation"));
  await assert.rejects(registry.getSuites(binding, []), fails("validation"));
  await assert.rejects(registry.read({ ...binding, candidateCommit: "b".repeat(40) }), fails("inventory_not_found"));
  await assert.rejects(registry.read({ ...binding, manifestDigest: "0".repeat(64) }), fails("inventory_not_found"));
  await assert.rejects(registry.read({ ...binding, manifestPath: ".bugspray/other.json" }), fails("inventory_not_found"));
  for (const scope of [{ ...exampleScope, workspaceId: "other" }, { ...exampleScope, repository: "other/repo" }, { ...exampleScope, productId: "44444444-4444-4444-8444-444444444444" }]) {
    const other = createSuiteRegistry(store, { scope, canImport: true });
    await assert.rejects(other.read(binding), fails("inventory_not_found"));
    if (scope.workspaceId === exampleScope.workspaceId) await assert.rejects(other.importManifest(binding, exampleText), fails("scope_mismatch"));
  }
  const reader = createSuiteRegistry(store, { scope: exampleScope, canImport: false });
  assert.deepEqual(await reader.read(binding), first);
  await assert.rejects(reader.importManifest(binding, exampleText), fails("read_only"));
  await assert.rejects(registry.importManifest({ ...binding, manifestDigest: "0".repeat(64) }, exampleText), fails("digest_mismatch"));
  for (const candidateCommit of ["HEAD", "abc", "A".repeat(40), "a".repeat(39)]) await assert.rejects(registry.read({ ...binding, candidateCommit }), fails("validation"));
  await assert.rejects(registry.read({ ...binding, unexpected: true }), fails("validation"));
  for (const manifestPath of ["../suites.json", "/suites.json", "a//b", "a/./b", "a\\b", "a:b", "a\nb"]) await assert.rejects(registry.read({ ...binding, manifestPath }), fails("validation"));
  const changed = JSON.parse(exampleText);
  changed.suites[0].runner.workflow = ".github/workflows/moved.yaml";
  const movedText = JSON.stringify(changed);
  const movedBinding = { ...binding, manifestDigest: await registryDigest(movedText) };
  const moved = await registry.importManifest(movedBinding, movedText);
  assert.notEqual(moved.id, first.id, "changed manifest has distinct snapshot even for same candidate");
  assert.equal(moved.manifest.suites[0].id, first.manifest.suites[0].id, "locator move preserves suite identity");
  assert.deepEqual(await registry.read(binding), first, "old snapshot remains exact");
  const next = await registry.importManifest({ ...movedBinding, candidateCommit: "b".repeat(40) }, movedText);
  assert.notEqual(next.id, moved.id, "new candidate always has separate inventory");
  const whitespace = exampleText + "\n";
  assert.notEqual((await registry.importManifest({ ...binding, manifestDigest: await registryDigest(whitespace) }, whitespace)).id, first.id, "digest hashes original bytes, not reserialized JSON");
  await assert.rejects(store.batch([{ sql: "UPDATE suite_inventory_snapshots SET manifest_text = '{}' WHERE id = ?", values: [first.id] }]), /immutable/);
  assert.deepEqual(await reader.read(binding), first);
}

export function checkInvalidManifests() {
  for (const text of ["{", "null", "[]", "x".repeat(REGISTRY_MAX_BYTES + 1), JSON.stringify({ note: "é".repeat(REGISTRY_MAX_BYTES / 2) })]) assert.throws(() => parseSuiteManifest(text), fails("validation"));
  const malformed = [
    (v: any) => { v.schemaVersion = 2; },
    (v: any) => { v.suites.push(v.suites[0]); },
    (v: any) => { v.suites = Array(101).fill(v.suites[0]); },
    (v: any) => { v.repository = "https://github.com/example/synthetic-app"; },
    (v: any) => { v.productId = "product-name"; },
    (v: any) => { v.repository = "example/.."; },
    (v: any) => { v.suites[0].workflowIds = ["abcdefab-1234-4234-8234-abcdefabcdef", "ABCDEFAB-1234-4234-8234-ABCDEFABCDEF"]; },
    (v: any) => { v.smoke = []; },
    (v: any) => { v.suites[0].command = "echo untrusted"; },
    (v: any) => { v.suites[0].fallback = true; },
    (v: any) => { v.suites[0].runner.command = "pnpm test"; },
    (v: any) => { v.suites[0].runner.workflow = "../workflow.yml"; },
    (v: any) => { v.suites[0].runner.workflow = ".github/workflows/sub/test.yml"; },
    (v: any) => { v.suites[0].runner.provider = "shell"; },
    (v: any) => { v.suites[0].workflowIds = ["missing"]; },
    (v: any) => { v.suites[0].workflowIds.push(v.suites[0].workflowIds[0]); },
    (v: any) => { v.suites[0].name = " "; },
    (v: any) => { v.suites[0].description = "a".repeat(4001); },
    (v: any) => { v.suites[0].fixtures.push(v.suites[0].fixtures[0]); },
    (v: any) => { v.suites[0].environment[0].revision = "latest"; },
    (v: any) => { delete v.suites[0].fixtures; }
  ];
  for (const mutate of malformed) { const value = JSON.parse(exampleText); mutate(value); assert.throws(() => parseSuiteManifest(JSON.stringify(value)), fails("validation")); }
  const empty = JSON.parse(exampleText); empty.suites = [];
  assert.equal(parseSuiteManifest(JSON.stringify(empty)).suites.length, 0, "empty inventory is explicit and does not imply coverage");
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  checkInvalidManifests();
  const db = new DatabaseSync(":memory:");
  try { initializeSuiteRegistry(db); initializeSuiteRegistry(db); await checkSuiteRegistry(createSqliteSuiteRegistryStore(db)); }
  finally { db.close(); }
  console.log("Suite registry SQLite: validation, scope, freshness, retries, concurrency and identity checks passed");
}
