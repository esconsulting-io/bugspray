import { spawnSync } from "node:child_process";
import path from "node:path";
import { deployArguments, wranglerConfigPath } from "./cloudflare-deploy.js";

const root = path.resolve(import.meta.dirname, "..");
try {
  const args = deployArguments(process.argv.slice(2));
  if (args.length && (args.length !== 2 || args[0] !== "--config")) {
    throw new Error("Usage: pnpm cloudflare:check [-- --config <generated-tenant-config>]");
  }
  const config = args.length ? wranglerConfigPath(args) : path.join(root, "wrangler.jsonc");
  for (const command of [["build"], ["exec", "wrangler", "deploy", "--dry-run", "--config", config]]) {
    const result = spawnSync("pnpm", command, { cwd: root, stdio: "inherit", env: process.env });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`Cloudflare check failed with exit code ${result.status}.`);
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
