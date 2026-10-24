import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { getPlatformProxy, unstable_splitSqlQuery } from "wrangler";
import { createD1CatalogStore } from "./catalog-d1.js";
import { checkProducts } from "./catalog-self-check.js";
import { createWorkerMcpApiRequest } from "./worker-app.js";
import type { BugsprayBindings } from "./cloudflare-storage.js";
import { createBugsprayMcpServer } from "./mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

const root = path.resolve(import.meta.dirname, "../../..");
const directory = await mkdtemp(path.join(tmpdir(), "bugspray-catalog-d1-"));
const configPath = path.join(directory, "wrangler.json");
await writeFile(configPath, JSON.stringify({ name: "catalog-check", compatibility_date: "2026-07-13", d1_databases: [{ binding: "DB", database_name: "catalog-check", database_id: "00000000-0000-0000-0000-000000000043" }] }));
const proxy = await getPlatformProxy<{ DB: D1Database }>({ configPath, envFiles: [], remoteBindings: false, persist: { path: path.join(directory, "state") } });
try {
  const db = proxy.env.DB;
  for (const file of (await readdir(path.join(root, "migrations"))).filter(f => f.endsWith(".sql")).sort()) {
    await db.batch(unstable_splitSqlQuery(await readFile(path.join(root, "migrations", file), "utf8")).map(sql => db.prepare(sql)));
  }
  const store = createD1CatalogStore(db);
  await checkProducts(store);
  const before = await db.prepare("SELECT COUNT(*) AS n FROM products").first<{ n: number }>();
  await assert.rejects(db.batch([
    db.prepare("INSERT INTO products (id,name,name_key,version,author,created_at,updated_at) VALUES ('rollback','Rollback','rollback',1,'test','now','now')"),
    db.prepare("INSERT INTO product_areas (id,product_id,name,name_key,version,author,created_at,updated_at) VALUES ('bad','missing','Bad','bad',1,'test','now','now')")
  ]));
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM products").first<{ n: number }>())?.n, before?.n);
  assert.equal(await db.prepare("SELECT * FROM catalog_mutations WHERE request_id IN ('duplicate','stale')").first(), null, "failed guarded writes retain no mutation receipt");
  await assert.rejects(db.prepare("UPDATE products SET version = 0").run());
  await assert.rejects(db.prepare("INSERT INTO catalog_video_upload_parts(upload_id,part_number,size_bytes) VALUES ('missing',1,10)").run());
  const parents = (await db.prepare("SELECT id FROM products ORDER BY id LIMIT 2").all<{ id: string }>()).results;
  await db.prepare("INSERT INTO product_areas (id,product_id,name,name_key,version,author,created_at,updated_at) VALUES ('area',?,'Area','area',1,'test','now','now')").bind(parents[0].id).run();
  await assert.rejects(db.prepare("INSERT INTO product_workflows (id,product_id,area_id,name,name_key,version,author,created_at,updated_at) VALUES ('cross-product',?,'area','Bad','bad',1,'test','now','now')").bind(parents[1].id).run());
  await assert.rejects(db.prepare("DELETE FROM products WHERE id = ?").bind(parents[0].id).run());
  const env = { DB: db, BUGSPRAY_ADMIN_PASSWORD: "catalog-d1-fixture", BUGSPRAY_DATA_KEY: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", BUGSPRAY_TENANT_ID: "catalog-d1", BUGSPRAY_TENANT_NAME: "Catalog D1 check", QA_SUITE_PUBLIC_URL: "https://catalog.example", QA_SUITE_TOKEN: "catalog-fixture-token-at-least-32-characters" } as BugsprayBindings;
  const api = createWorkerMcpApiRequest(env, undefined, "reviewer", { type: "user", id: "d1-reviewer", email: "reviewer@example.com", name: "Reviewer" });
  const server = createBugsprayMcpServer({ apiRequest: api, authenticatedDiscovery: false, apiToken: "" });
  const client = new Client({ name: "catalog-d1", version: "1.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b); await client.connect(a);
  try {
    const created = await client.callTool({ name: "create_product", arguments: { requestId: "d1-mcp", name: "Hosted MCP" } });
    assert.ok(!created.isError, JSON.stringify(created));
    const id = (created.structuredContent as { result: { id: string } }).result.id;
    assert.equal((await api(`/products/${id}`) as { author: string }).author, "user:d1-reviewer");
    const reader = createWorkerMcpApiRequest(env, undefined, "read_only");
    assert.equal((await reader(`/products/${id}`) as { capabilities: { canUpdateProduct: boolean } }).capabilities.canUpdateProduct, false);
    await assert.rejects(reader("/products", { method: "POST", body: JSON.stringify({ requestId: "denied", name: "Denied" }) }), /role cannot perform/);
  } finally { await client.close(); await server.close(); }
  console.log("Actual D1 catalog concurrency, retries, zero-row guards, rollback, FKs and constraints passed");
} finally { await proxy.dispose(); await rm(directory, { recursive: true, force: true }); }
