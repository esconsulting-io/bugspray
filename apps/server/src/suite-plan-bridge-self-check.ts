import { checkSuitePlanBridgeAdapters } from "./suite-plan-bridge-adapter-contract.js";
import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { createSqliteCatalogStore } from "./catalog-sqlite.js";
import { createSqliteSuiteRegistryStore } from "./suite-registry-sqlite.js";
import { checkSuitePlanBridge } from "./suite-plan-bridge-contract.js";
const db = new DatabaseSync(":memory:");
try {
  for (const name of readdirSync(new URL("../../../migrations/", import.meta.url)).filter(f => f.endsWith(".sql")).sort()) db.exec(readFileSync(new URL(`../../../migrations/${name}`, import.meta.url), "utf8"));
  const store = createSqliteSuiteRegistryStore(db);
  const fixture = await checkSuitePlanBridge(store, createSqliteCatalogStore(db));
  await checkSuitePlanBridgeAdapters(fixture, store);
  console.log("Suite plan bridge: persisted real local plans, independent synthetic CI authorization, stale invalidation and immutable receipts passed; no live CI");
} finally { db.close(); }
