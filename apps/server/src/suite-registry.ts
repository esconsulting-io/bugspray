import { z } from "zod";
import { REGISTRY_MAX_BYTES, registryBindingSchema, registryScopeSchema, suiteIdsSchema, suiteManifestSchema, type RegistryBinding, type SuiteInventory, type SuiteManifest } from "../../shared/suite-registry.js";
import type { SuiteRegistryStore } from "./suite-registry-store.js";

export class SuiteRegistryError extends Error {
  constructor(public code: "validation" | "scope_mismatch" | "digest_mismatch" | "inventory_not_found" | "unknown_suite" | "read_only" | "corrupt_inventory", message: string) { super(message); }
}
function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new SuiteRegistryError("validation", result.error.issues.map(i => `${i.path.join(".") || "input"}: ${i.message}`).join("; "));
  return result.data;
}
export async function registryDigest(text: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), v => v.toString(16).padStart(2, "0")).join("");
}
export function parseSuiteManifest(text: string): SuiteManifest {
  if (typeof text !== "string" || new TextEncoder().encode(text).byteLength > REGISTRY_MAX_BYTES) throw new SuiteRegistryError("validation", "Manifest exceeds 256 KiB or is not UTF-8 text.");
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw new SuiteRegistryError("validation", "Manifest must be valid JSON."); }
  return parse(suiteManifestSchema, value);
}

// Only a trusted caller may establish scope/permissions and attest candidate blob provenance.
// This service never resolves current catalog definitions, chooses tests, or executes locators.
export function createSuiteRegistry(store: SuiteRegistryStore, context: { scope: unknown; canImport: boolean }) {
  const scope = parse(registryScopeSchema, context.scope);
  function checkScope(manifest: SuiteManifest) {
    if (manifest.repository !== scope.repository || manifest.productId !== scope.productId) throw new SuiteRegistryError("scope_mismatch", "Manifest repository/product differs from the trusted registry scope.");
  }
  async function identity(binding: RegistryBinding) { return registryDigest(JSON.stringify([scope.workspaceId, scope.repository, scope.productId, binding.candidateCommit, binding.manifestPath, binding.manifestDigest])); }
  async function read(rawBinding: unknown): Promise<SuiteInventory> {
    const binding = parse(registryBindingSchema, rawBinding);
    const id = await identity(binding);
    const row = (await store.all("SELECT * FROM suite_inventory_snapshots WHERE id = ? AND workspace_id = ? AND repository = ? AND product_id = ? AND candidate_commit = ? AND manifest_path = ? AND manifest_digest = ?", [id, scope.workspaceId, scope.repository, scope.productId, binding.candidateCommit, binding.manifestPath, binding.manifestDigest]))[0];
    if (!row) throw new SuiteRegistryError("inventory_not_found", "No inventory for this exact scope, candidate commit, manifest path and digest. Import it; never substitute latest.");
    const text = String(row.manifest_text);
    if (await registryDigest(text) !== binding.manifestDigest) throw new SuiteRegistryError("corrupt_inventory", "Stored manifest digest does not match its binding.");
    const manifest = parseSuiteManifest(text);
    checkScope(manifest);
    return { ...scope, ...binding, id, importedAt: String(row.imported_at), manifest, catalogResolution: "pending_syn_1427" };
  }
  return {
    async importManifest(rawBinding: unknown, text: string) {
      if (!context.canImport) throw new SuiteRegistryError("read_only", "Registry import requires a trusted writer.");
      const binding = parse(registryBindingSchema, rawBinding);
      const manifest = parseSuiteManifest(text);
      checkScope(manifest);
      if (await registryDigest(text) !== binding.manifestDigest) throw new SuiteRegistryError("digest_mismatch", "Manifest bytes do not match the candidate manifest digest.");
      const id = await identity(binding);
      await store.batch([{ sql: "INSERT INTO suite_inventory_snapshots (id,workspace_id,repository,product_id,candidate_commit,manifest_path,manifest_digest,manifest_text,imported_at) VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING", values: [id, scope.workspaceId, scope.repository, scope.productId, binding.candidateCommit, binding.manifestPath, binding.manifestDigest, text, new Date().toISOString()] }]);
      return read(binding);
    },
    read,
    async getSuites(binding: unknown, rawIds: unknown) {
      const ids = parse(suiteIdsSchema, rawIds);
      const inventory = await read(binding);
      const byId = new Map(inventory.manifest.suites.map(s => [s.id, s]));
      const missing = ids.filter(id => !byId.has(id));
      if (missing.length) throw new SuiteRegistryError("unknown_suite", `Unknown suite IDs: ${missing.join(", ")}`);
      return { inventoryId: inventory.id, suites: ids.map(id => byId.get(id)!) };
    }
  };
}
