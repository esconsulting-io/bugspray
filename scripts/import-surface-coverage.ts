import { parseArgs } from "node:util";
import path from "node:path";
import { getPlatformProxy, unstable_readConfig } from "wrangler";
import { importLegacySurfaceCoverage } from "../apps/server/src/surface-coverage-import.js";

const { values } = parseArgs({ options: {
  config: { type: "string" }, state: { type: "string" }, remote: { type: "boolean", default: false },
  apply: { type: "boolean", default: false }
} });
if (!values.config) throw new Error("Usage: pnpm exec tsx scripts/import-surface-coverage.ts --config <tenant-config> [--state <isolated-local-state>] [--remote] [--apply]");
const configPath = path.resolve(values.config);
const config = unstable_readConfig({ config: configPath });
const binding = config.d1_databases?.find((database) => database.binding === "DB");
if (!binding) throw new Error("The selected config must declare a D1 binding named DB.");
if (values.remote && binding.remote !== true) throw new Error("Remote import requires an explicitly remote DB binding in the selected tenant config.");
if (!values.remote && !values.state) throw new Error("Local import requires an explicit isolated --state directory.");
if (values.remote && values.state) throw new Error("Choose one target: --remote or an isolated local --state directory.");
// Shared --remote --apply runs require prior approval for this exact config/tenant and command.
const proxy = await getPlatformProxy<{ DB: D1Database }>({ configPath, envFiles: [],
  remoteBindings: values.remote, persist: values.state ? { path: path.resolve(values.state) } : false });
try {
  const result = await importLegacySurfaceCoverage(proxy.env.DB, { apply: values.apply });
  console.log(JSON.stringify({ database: binding.database_name, mode: values.remote ? "remote" : "local",
    ...result }, null, 2));
} finally {
  await proxy.dispose();
}
