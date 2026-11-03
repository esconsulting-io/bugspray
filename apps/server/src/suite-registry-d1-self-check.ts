import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { getPlatformProxy, unstable_splitSqlQuery } from "wrangler";
import { createD1SuiteRegistryStore } from "./suite-registry-d1.js";
import { checkSuiteRegistry } from "./suite-registry-self-check.js";

const directory = await mkdtemp(path.join(tmpdir(), "suite-registry-d1-"));
const configPath = path.join(directory, "wrangler.json");
await writeFile(configPath, JSON.stringify({ name: "suite-registry-check", compatibility_date: "2026-07-13", d1_databases: [{ binding: "DB", database_name: "suite-registry-check", database_id: "00000000-0000-0000-0000-000000000044" }] }));
const proxy = await getPlatformProxy<{ DB: D1Database }>({ configPath, envFiles: [], remoteBindings: false, persist: { path: path.join(directory, "state") } });
try {
  const sql = await readFile(new URL("../../../migrations/0044_suite_registry.sql", import.meta.url), "utf8");
  for (let i = 0; i < 2; i++) await proxy.env.DB.batch(unstable_splitSqlQuery(sql).map(s => proxy.env.DB.prepare(s)));
  await checkSuiteRegistry(createD1SuiteRegistryStore(proxy.env.DB));
  console.log("Suite registry actual local D1: same validation, scope, freshness, concurrency and immutability contract passed");
} finally { await proxy.dispose(); await rm(directory, { recursive: true, force: true }); }
