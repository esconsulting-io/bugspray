import { createHash } from "node:crypto";
import { chmodSync, constants, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { brokerPrivateKeyPath, operationsRoot, repositoryRoot } from "./operations-paths.js";

export function exportOperations(destination: string) {
  if (!path.isAbsolute(destination)) throw new Error("Export destination must be an absolute path outside the repository.");
  // Require an existing parent so symlinks cannot disguise a destination inside the checkout.
  const parent = realpathSync(path.dirname(destination));
  const output = path.join(parent, path.basename(destination));
  const relative = path.relative(repositoryRoot, output);
  if (relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))) {
    throw new Error("Export destination must be outside the repository.");
  }
  if (existsSync(output)) throw new Error("Export destination already exists; refusing to overwrite recovery metadata.");
  // Only this copy-only transition command may read legacy tracked metadata.
  const legacy = process.env.BUGSPRAY_OPERATIONS_DIR === undefined;
  const source = legacy ? repositoryRoot : operationsRoot();
  const files = readdirSync(path.join(source, "tenants")).filter((file) => file.endsWith(".json"))
    .map((file) => ({ source: path.join(source, "tenants", file), target: `tenants/${file}` }));
  files.push({ source: path.join(source, "broker", "manifest.json"), target: "broker/manifest.json" });
  files.push({ source: path.join(repositoryRoot, "wrangler.jsonc"), target: "source/wrangler.jsonc" });
  const signingKey = legacy ? path.join(repositoryRoot, ".wrangler", "broker-signing-private.jwk") : brokerPrivateKeyPath();
  const signingKeyPresent = existsSync(signingKey);
  if (signingKeyPresent) files.push({ source: signingKey, target: "broker/signing-private.jwk" });
  mkdirSync(output, { mode: 0o700 });
  const hashes: Record<string, string> = {};
  for (const file of files) {
    const target = path.join(output, file.target);
    mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    copyFileSync(file.source, target, constants.COPYFILE_EXCL);
    chmodSync(target, 0o600);
    const hash = (name: string) => createHash("sha256").update(readFileSync(name)).digest("hex");
    hashes[file.target] = hash(file.source);
    if (!readFileSync(file.source).equals(readFileSync(target))) throw new Error(`Export verification failed for ${file.target}; retain the source files.`);
  }
  const receipt = {
    version: 1,
    createdAt: new Date().toISOString(),
    hashes,
    sourceConfig: "source/wrangler.jsonc is a snapshot of the current source config at export time, not a preserved pre-transition customer config.",
    brokerSigningKeyCopied: signingKeyPresent,
    recoveryRequirements: [
      "Back up this directory to managed private storage and verify recovery before removing tracked manifests.",
      "Preserve BUGSPRAY_TENANT_SECRETS_DIR recovery bundles separately, with their existing access permissions.",
      "Preserve BUGSPRAY_BACKUP_KEY, tenant data keys, provider credentials, deployed broker signing key and R2 backup policy in managed secret storage.",
      "A missing local broker signing key must be recovered from existing managed storage; do not generate a replacement key.",
      "This metadata export is not a D1 or R2 data backup. No source files were removed."
    ]
  };
  writeFileSync(path.join(output, "export-receipt.json"), `${JSON.stringify(receipt, null, 2)}\n`, { flag: "wx", mode: 0o600 });
  return output;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  try {
    const args = process.argv.slice(2).filter((arg) => arg !== "--");
    if (args.length !== 1) throw new Error("Usage: pnpm operations:export -- /absolute/private/new-directory");
    console.log(`Verified copy saved at ${exportOperations(args[0])}. Read export-receipt.json and verify a managed backup before removing any source files.`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
