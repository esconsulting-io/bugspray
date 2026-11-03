import assert from "node:assert/strict";
import express from "express";
import { once } from "node:events";
import { createAccessControl } from "./access.js";
import { registerSuitePlanningRoute } from "./suite-planning-routes.js";
import { requiredServiceTokenScope } from "./service-tokens.js";
import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { createSqliteCatalogStore } from "./catalog-sqlite.js";
import { createSqliteSuiteRegistryStore } from "./suite-registry-sqlite.js";
import { checkPlanningCoordinator } from "./suite-planning-coordinator-contract.js";
const db = new DatabaseSync(":memory:");
try {
  for (const file of readdirSync(new URL("../../../migrations/", import.meta.url)).filter(f => f.endsWith(".sql")).sort()) db.exec(readFileSync(new URL(`../../../migrations/${file}`, import.meta.url), "utf8"));
  const f = await checkPlanningCoordinator(createSqliteSuiteRegistryStore(db), createSqliteCatalogStore(db));
  const token = "synthetic-planning-read-token-32-characters";
  const app = express();
  const access = createAccessControl({ enabled: true, adminPassword: "synthetic", apiToken: token, publicOrigin: "http://127.0.0.1", secureCookie: false });
  app.use("/api", access.requireApiAccess); registerSuitePlanningRoute(app, f.coordinator);
  const server = app.listen(0, "127.0.0.1"); await once(server, "listening");
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const path = `/api/suite-planning/${f.request.candidate}?pr=${f.request.pr}&repository=${f.request.repository}`;
  try {
    assert.equal((await fetch(`http://127.0.0.1:${address.port}${path}`)).status, 401);
    const response = await fetch(`http://127.0.0.1:${address.port}${path}`, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(response.status, 200); assert.equal(response.headers.get("Cache-Control"), "no-store");
    assert.equal((await response.json() as {status:string}).status, "ready");
    assert.equal((await fetch(`http://127.0.0.1:${address.port}${path}&candidate=main`, { headers: { Authorization: `Bearer ${token}` } })).status, 400);
    assert.equal(requiredServiceTokenScope("GET", path.split("?")[0]), "read");
    assert.equal(requiredServiceTokenScope("POST", path.split("?")[0]), null);
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
  console.log("Planner coordinator: real SQLite catalog, exact history, MCP sampling and conservative blockers passed");
} finally { db.close(); }
