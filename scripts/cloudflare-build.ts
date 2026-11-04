import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { runCommandLine } from "./command-line.js";
import { repositoryRoot } from "./operations-paths.js";

type BuildCommand = (args: string[], environment: NodeJS.ProcessEnv) => void;

// Build metadata contains resource claims and public keys, never runtime secrets.
// The normal tenant renderer remains authoritative for the complete schema.
export function uploadBuildVersion(
  rawManifest: string,
  tenantId: string,
  workerName: string,
  command: BuildCommand,
  environment: NodeJS.ProcessEnv = process.env
) {
  if (!/^[a-z][a-z0-9-]{1,38}[a-z0-9]$/.test(tenantId) || !/^[a-z][a-z0-9-]{1,62}$/.test(workerName)) {
    throw new Error("Select an explicit tenant ID and Worker name for the build upload.");
  }
  if (!rawManifest || Buffer.byteLength(rawManifest) > 64 * 1024) {
    throw new Error("BUGSPRAY_BUILD_TENANT_MANIFEST must contain one private tenant manifest, at most 64 KiB.");
  }
  let manifest: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(rawManifest);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
    manifest = parsed as Record<string, unknown>;
  } catch {
    throw new Error("BUGSPRAY_BUILD_TENANT_MANIFEST must be a JSON object.");
  }
  if (manifest.id !== tenantId || manifest.workerName !== workerName) {
    throw new Error("The build manifest does not match the explicitly selected tenant and Worker.");
  }

  const directory = mkdtempSync(path.join(tmpdir(), "bugspray-build-operations-"));
  try {
    chmodSync(directory, 0o700);
    mkdirSync(path.join(directory, "tenants"), { mode: 0o700 });
    writeFileSync(path.join(directory, "tenants", `${tenantId}.json`), rawManifest, { flag: "wx", mode: 0o600 });
    const childEnvironment: NodeJS.ProcessEnv = { ...environment, BUGSPRAY_OPERATIONS_DIR: directory };
    delete childEnvironment.BUGSPRAY_BUILD_TENANT_MANIFEST;
    command(["exec", "tsx", "scripts/tenant.ts", "config", tenantId], childEnvironment);
    const configPath = path.join(repositoryRoot, ".wrangler", "tenants", `${tenantId}.json`);
    const rendered = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
    if (rendered.name !== workerName || rendered.account_id !== manifest.accountId || rendered.workers_dev !== false || rendered.preview_urls !== false) {
      throw new Error("The rendered build configuration does not preserve the selected private Worker target.");
    }
    command(["exec", "wrangler", "versions", "upload", "--config", configPath], childEnvironment);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

await runCommandLine(import.meta.url, () => {
  const args = process.argv.slice(2).filter(arg => arg !== "--");
  if (args.length !== 2) throw new Error("Usage: pnpm cloudflare:build-upload -- <tenant-id> <worker-name>");
  uploadBuildVersion(process.env.BUGSPRAY_BUILD_TENANT_MANIFEST || "", args[0], args[1], (command, environment) => {
    execFileSync("pnpm", command, { cwd: repositoryRoot, env: environment, stdio: "inherit" });
  });
});
