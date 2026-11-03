import { DatabaseSync } from "node:sqlite";
import { initializeSuiteRegistry, createSqliteSuiteRegistryStore } from "./suite-registry-sqlite.js";
import { initializeSuiteCiDelivery } from "./suite-ci-delivery-sqlite.js";
import { checkSuiteCiDelivery } from "./suite-ci-delivery-contract.js";
const db = new DatabaseSync(":memory:");
try { initializeSuiteRegistry(db); initializeSuiteCiDelivery(db); initializeSuiteCiDelivery(db); await checkSuiteCiDelivery(createSqliteSuiteRegistryStore(db)); }
finally { db.close(); }
