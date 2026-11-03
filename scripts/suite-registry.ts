import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import { REGISTRY_MAX_BYTES, registryBindingSchema, registryScopeSchema } from "../apps/shared/suite-registry.js";
import { createSuiteRegistry, registryDigest } from "../apps/server/src/suite-registry.js";
import { createSqliteSuiteRegistryStore, initializeSuiteRegistry } from "../apps/server/src/suite-registry-sqlite.js";

// Local operator interface. No shell, provider credentials, network fetches or test execution.
async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, strict: true, options: {
    db: { type: "string" }, workspace: { type: "string" }, repository: { type: "string" }, product: { type: "string" },
    candidate: { type: "string" }, manifest: { type: "string" }, checkout: { type: "string" }, digest: { type: "string" }, suite: { type: "string", multiple: true }
  } });
  const operation = positionals[0];
  if (positionals.length !== 1 || !["import", "read"].includes(operation) || !values.db) throw new Error("Use import|read --db PATH --workspace ID --repository OWNER/REPO --product UUID --candidate FULL_SHA --manifest PATH; import requires --checkout PATH; read requires --digest SHA256 and optionally repeated --suite ID.");
  const scope = registryScopeSchema.parse({ workspaceId: values.workspace, repository: values.repository, productId: values.product });
  let digest = values.digest, text: string | undefined;
  // Validate before passing any reference or path to Git.
  registryBindingSchema.parse({ candidateCommit: values.candidate, manifestPath: values.manifest, manifestDigest: digest ?? "0".repeat(64) });
  if (operation === "import") {
    if (!values.checkout || values.suite) throw new Error("Import requires --checkout and does not accept --suite.");
    const git = (args: string[], maxBuffer = REGISTRY_MAX_BYTES) => execFileSync("git", ["-C", values.checkout!, ...args], { maxBuffer, stdio: ["ignore", "pipe", "pipe"] });
    const remote = git(["remote", "get-url", "origin"]).toString("utf8").trim();
    const match = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([^/]+\/[^/]+?)(?:\.git)?$/.exec(remote);
    if (!match || match[1].toLowerCase() !== scope.repository) throw new Error("Checkout origin must match the configured GitHub repository.");
    const commit = git(["rev-parse", "--verify", `${values.candidate}^{commit}`]).toString("utf8").trim();
    if (commit !== values.candidate) throw new Error("Candidate must identify an exact commit object.");
    const ref = `${commit}:${values.manifest}`;
    if (git(["cat-file", "-t", ref]).toString("utf8").trim() !== "blob") throw new Error("Manifest must be a Git blob.");
    const size = Number(git(["cat-file", "-s", ref]).toString("utf8").trim());
    if (size > REGISTRY_MAX_BYTES) throw new Error("Manifest exceeds 256 KiB.");
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(git(["cat-file", "blob", ref]));
    const actualDigest = await registryDigest(text);
    if (digest && digest !== actualDigest) throw new Error("Candidate blob differs from --digest.");
    digest = actualDigest;
  } else if (!digest || values.checkout) throw new Error("Read requires --digest and does not accept --checkout.");
  const binding = registryBindingSchema.parse({ candidateCommit: values.candidate, manifestPath: values.manifest, manifestDigest: digest });
  if (operation === "read" && !existsSync(values.db)) throw new Error("Registry database does not exist; import first.");
  if (operation === "import") mkdirSync(path.dirname(path.resolve(values.db)), { recursive: true });
  const db = new DatabaseSync(values.db, { readOnly: operation === "read" });
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    if (operation === "import") initializeSuiteRegistry(db);
    const registry = createSuiteRegistry(createSqliteSuiteRegistryStore(db), { scope, canImport: operation === "import" });
    const result = operation === "import" ? await registry.importManifest(binding, text!) : values.suite ? await registry.getSuites(binding, values.suite) : await registry.read(binding);
    console.log(JSON.stringify(result, null, 2));
  } finally { db.close(); }
}
main().catch(error => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; });
