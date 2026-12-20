import { checkSuiteCiDelivery } from "./suite-ci-delivery-contract.js";
import { checkSuiteDiscoveryStore } from "./suite-discovery-contract.js";
import { checkAutomaticInventoryStore } from "./suite-inventory-import-contract.js";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { getPlatformProxy, unstable_splitSqlQuery } from "wrangler";
import { createD1SuiteRegistryStore } from "./suite-registry-d1.js";
import { checkSuiteRegistry } from "./suite-registry-self-check.js";
import { checkPreflightReceipts, membershipMigration, preflightMigration } from "./preflight-receipts-self-check.js";

const directory = await mkdtemp(path.join(tmpdir(), "suite-registry-d1-"));
const configPath = path.join(directory, "wrangler.json");
await writeFile(configPath, JSON.stringify({ name: "suite-registry-check", compatibility_date: "2026-07-13", d1_databases: [{ binding: "DB", database_name: "suite-registry-check", database_id: "00000000-0000-0000-0000-000000000044" }] }));
const proxy = await getPlatformProxy<{ DB: D1Database }>({ configPath, envFiles: [], remoteBindings: false, persist: { path: path.join(directory, "state") } });
try {
  const sql = await readFile(new URL("../../../migrations/0044_suite_registry.sql", import.meta.url), "utf8");
  for (let i = 0; i < 2; i++) await proxy.env.DB.batch(unstable_splitSqlQuery(sql).map(s => proxy.env.DB.prepare(s)));
  await checkSuiteRegistry(createD1SuiteRegistryStore(proxy.env.DB));
  const ciMigration = await readFile(new URL("../../../migrations/0047_suite_ci_deliveries.sql", import.meta.url), "utf8");
  for (let i = 0; i < 2; i++) await proxy.env.DB.batch(unstable_splitSqlQuery(ciMigration).map(s => proxy.env.DB.prepare(s)));
  for (const file of ["0049_automatic_pr_work.sql", "0050_automatic_pr_reconciliation.sql", "0052_automatic_pr_wait_deadline.sql", "0075_suite_ci_preflight.sql"]) {
    const migration = await readFile(new URL(`../../../migrations/${file}`, import.meta.url), "utf8");
    await proxy.env.DB.batch(unstable_splitSqlQuery(migration).map(s=>proxy.env.DB.prepare(s)));
  }
  await checkSuiteCiDelivery(createD1SuiteRegistryStore(proxy.env.DB));
  for (const file of ["0043_product_workflow_catalog.sql", "0045_suite_inventory_imports.sql", "0046_suite_discovery_settings.sql"]) {
    const migration = await readFile(new URL(`../../../migrations/${file}`, import.meta.url), "utf8");
    await proxy.env.DB.batch(unstable_splitSqlQuery(migration).map(s => proxy.env.DB.prepare(s)));
  }
  await proxy.env.DB.exec("CREATE TABLE settings (id INTEGER PRIMARY KEY, github_installation_id INTEGER, github_repository_id INTEGER, github_repository TEXT); INSERT INTO settings (id) VALUES (1)");
  await proxy.env.DB.exec("CREATE TABLE artifacts (id TEXT PRIMARY KEY,filename TEXT,mime_type TEXT,size_bytes INTEGER)");
  await checkAutomaticInventoryStore(createD1SuiteRegistryStore(proxy.env.DB));
  await checkSuiteDiscoveryStore(createD1SuiteRegistryStore(proxy.env.DB));
  for (const migration of [membershipMigration, preflightMigration, preflightMigration]) {
    await proxy.env.DB.batch(unstable_splitSqlQuery(migration).map(sql => proxy.env.DB.prepare(sql)));
  }
  await checkPreflightReceipts(createD1SuiteRegistryStore(proxy.env.DB));
  console.log("Preflight receipts passed on local D1");
  console.log("Suite registry actual local D1: same validation, scope, freshness, concurrency and immutability contract passed");
} finally { await proxy.dispose(); await rm(directory, { recursive: true, force: true }); }
