import { realpathSync } from "node:fs";
import path from "node:path";

export const repositoryRoot = path.resolve(import.meta.dirname, "..");

// Operational readers and writers always require an explicitly selected private store.
export function operationsRoot() {
  const configured = process.env.BUGSPRAY_OPERATIONS_DIR;
  if (configured === undefined) {
    throw new Error("BUGSPRAY_OPERATIONS_DIR is required for tenant and broker operations. Set it to an absolute private directory outside the repository; initialize it from examples/operations/broker/manifest.example.json or use operations:export to preserve legacy tracked metadata first.");
  }
  if (!configured.trim() || !path.isAbsolute(configured)) {
    throw new Error("BUGSPRAY_OPERATIONS_DIR must be an absolute directory outside the repository.");
  }
  const directory = realpathSync(configured);
  const relative = path.relative(repositoryRoot, directory);
  if (relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))) {
    throw new Error("BUGSPRAY_OPERATIONS_DIR must be outside the repository.");
  }
  return directory;
}

export function tenantManifestPath(id: string) {
  if (!/^[a-z][a-z0-9-]{1,38}[a-z0-9]$/.test(id)) throw new Error("Tenant id must be a lowercase slug between 3 and 40 characters.");
  return path.join(operationsRoot(), "tenants", `${id}.json`);
}

export function brokerManifestPath() {
  return path.join(operationsRoot(), "broker", "manifest.json");
}

export function brokerPrivateKeyPath() {
  return path.join(operationsRoot(), "broker", "signing-private.jwk");
}
