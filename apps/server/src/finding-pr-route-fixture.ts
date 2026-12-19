import express from "express";
import type { DatabaseSync } from "node:sqlite";
import { createSqliteSuiteRegistryStore } from "./suite-registry-sqlite.js";
import { createD1SuiteRegistryStore } from "./suite-registry-d1.js";
import { createSqliteD1 } from "./sqlite-d1-self-check.js";

/** Run the same persisted linked-PR route contract against the Node and Worker adapters. */
export function findingPrTestStore(db: DatabaseSync, adapter: "sqlite" | "d1") {
  return adapter === "sqlite" ? createSqliteSuiteRegistryStore(db) : createD1SuiteRegistryStore(createSqliteD1(db) as unknown as D1Database);
}

/** Supply a mutable test identity through the same Express locals used by both runtimes. */
export function findingPrTestApp(identity: () => Record<string, unknown>) {
  const app = express();
  app.use(express.json(), (_req, res, next) => { Object.assign(res.locals, identity()); next(); });
  return app;
}
