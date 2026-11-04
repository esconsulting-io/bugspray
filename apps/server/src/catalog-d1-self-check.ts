import { checkSuitePlanBridgeAdapters } from "./suite-plan-bridge-adapter-contract.js";
import { checkSuitePlanBridge } from "./suite-plan-bridge-contract.js";
import { checkVideoHistoryAdapter, checkVideoHistoryTools } from "./catalog-video-history-adapter-self-check.js";
import { checkVideoHistory } from "./catalog-video-history-self-check.js";
import { once } from "node:events";
import { checkPlanningCoordinator } from "./suite-planning-coordinator-contract.js";
import { createD1SuiteRegistryStore } from "./suite-registry-d1.js";
import { checkVideoTransfers } from "./catalog-video-transfer-self-check.js";
import { checkRetrieval, checkRetrievalAdapter, checkRetrievalTools } from "./catalog-retrieval-self-check.js";
import { checkSearch, checkSearchAdapter, checkSearchTools } from "./catalog-search-self-check.js";
import { r2CatalogVideoStorage } from "./catalog-video-storage.js";
import { checkVideos } from "./catalog-video-self-check.js";
import { checkAncestors, checkAncestorAdapter, checkAncestorTools } from "./catalog-ancestor-self-check.js";
import { checkAncestorRaces } from "./catalog-ancestor-race-self-check.js";
import { checkWorkflows, checkWorkflowAdapter, checkWorkflowTools } from "./catalog-workflow-self-check.js";
import { checkAreaAdapter } from "./catalog-area-contract-self-check.js";
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { getPlatformProxy, unstable_splitSqlQuery } from "wrangler";
import { createD1CatalogStore } from "./catalog-d1.js";
import { checkProducts, checkAreas } from "./catalog-self-check.js";
import { createWorkerMcpApiRequest, createWorkerApp } from "./worker-app.js";
import type { BugsprayBindings } from "./cloudflare-storage.js";
import { createBugsprayMcpServer } from "./mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

const root = path.resolve(import.meta.dirname, "../../..");
const directory = await mkdtemp(path.join(tmpdir(), "bugspray-catalog-d1-"));
const configPath = path.join(directory, "wrangler.json");
await writeFile(configPath, JSON.stringify({ name: "catalog-check", compatibility_date: "2026-07-13", r2_buckets: [{ binding: "ARTIFACTS", bucket_name: "catalog-check" }], d1_databases: [{ binding: "DB", database_name: "catalog-check", database_id: "00000000-0000-0000-0000-000000000043" }] }));
const proxy = await getPlatformProxy<{ DB: D1Database; ARTIFACTS: R2Bucket }>({ configPath, envFiles: [], remoteBindings: false, persist: { path: path.join(directory, "state") } });
try {
  const db = proxy.env.DB;
  for (const file of (await readdir(path.join(root, "migrations"))).filter(f => f.endsWith(".sql")).sort()) {
    await db.batch(unstable_splitSqlQuery(await readFile(path.join(root, "migrations", file), "utf8")).map(sql => db.prepare(sql)));
  }
  await db.batch([
    db.prepare("INSERT INTO auth_profiles(id,name,login_url,verify_url,created_at,updated_at) VALUES ('wf-auth','Workflow preservation','https://example.com/login','https://example.com','now','now')"),
    db.prepare("INSERT INTO findings(id,title,description,severity,status,repro_steps,created_at,updated_at) VALUES ('wf-finding','Existing finding','Keep unchanged',5,'open','[]','now','now')"),
    db.prepare(`INSERT INTO surface_coverage_state(id,auth_profile_id,application_origin,route,workflow_key,workflow_label,first_seen_at,last_attempt_at,depth,outcome,finding_ids) VALUES ('wf-coverage','wf-auth','https://example.com','/account','open','Open account','now','now','verified','finding','["wf-finding"]')`)
  ]);
  const snapshot = async () => Promise.all(["findings", "surface_coverage_state"].map(async table => (await db.prepare(`SELECT * FROM ${table}`).all()).results));
  const preserved = await snapshot();
  const store = createD1CatalogStore(db);
  await checkProducts(store);
  await checkAreas(store);
  await checkWorkflows(store);
  await checkSearch(store);
  await checkRetrieval(store);
  const planningFixture = await checkPlanningCoordinator(createD1SuiteRegistryStore(db), store);
  const bridgeFixture = await checkSuitePlanBridge(createD1SuiteRegistryStore(db), store);
  await checkSuitePlanBridgeAdapters(bridgeFixture, createD1SuiteRegistryStore(db));
  await checkAncestors(store);
  await checkAncestorRaces(store);
  await checkVideoTransfers(store, r2CatalogVideoStorage(proxy.env));
  const videoProof = await checkVideos(store, r2CatalogVideoStorage(proxy.env));
  const retained = await db.prepare("SELECT object_key FROM artifacts WHERE id = ?").bind(videoProof.first.artifactId).first<{ object_key: string }>();
  assert.ok(retained && await proxy.env.ARTIFACTS.head(retained.object_key), "actual local R2 retains historical referenced video after cleanup");
  const historyProof = await checkVideoHistory(store, r2CatalogVideoStorage(proxy.env));
  for (const [artifactId, format] of [[historyProof.first, "mp4"], [historyProof.second, "webm"]]) {
    const row = await db.prepare("SELECT object_key FROM artifacts WHERE id=?").bind(artifactId).first<{ object_key: string }>();
    assert.ok(row); const object = await proxy.env.ARTIFACTS.get(row.object_key); assert.ok(object);
    assert.deepEqual(Buffer.from(await object.arrayBuffer()), await readFile(new URL(`./fixtures/catalog-videos/reference.${format}`, import.meta.url)), "historical replaced/detached bytes remain exact in actual local R2");
  }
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
  const env = { DB: db, ARTIFACTS: proxy.env.ARTIFACTS, BUGSPRAY_ADMIN_PASSWORD: "catalog-d1-fixture", BUGSPRAY_DATA_KEY: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", BUGSPRAY_TENANT_ID: "catalog-d1", BUGSPRAY_TENANT_NAME: "Catalog D1 check", QA_SUITE_PUBLIC_URL: "https://catalog.example", QA_SUITE_TOKEN: "catalog-fixture-token-at-least-32-characters" } as BugsprayBindings;
  const planningEnv = { ...env, BUGSPRAY_TENANT_ID: planningFixture.scope.workspaceId, BUGSPRAY_SUITE_PRODUCT_ID: planningFixture.scope.productId,
    BUGSPRAY_SUITE_PLANNING_POLICY: undefined as string | undefined };
  const planningPath = `/suite-planning/${planningFixture.request.candidate}?pr=${planningFixture.request.pr}&repository=${planningFixture.request.repository}`;
  const planningApi = createWorkerMcpApiRequest(planningEnv, undefined, "read_only");
  assert.deepEqual(await planningApi(planningPath), { status: "blocked", blockers: ["trusted_planning_policy_unconfigured"], plan: null });
  planningEnv.BUGSPRAY_SUITE_PLANNING_POLICY = JSON.stringify(planningFixture.policy);
  assert.deepEqual(await planningApi(planningPath), { status: "blocked", blockers: ["github_evidence_provider_unconfigured"], plan: null });
  const planningHttp = createWorkerApp(planningEnv, async () => {}).listen(0, "127.0.0.1"); await once(planningHttp, "listening");
  const planningAddress = planningHttp.address(); assert.ok(planningAddress && typeof planningAddress !== "string");
  try {
    const url = `http://127.0.0.1:${planningAddress.port}/api${planningPath}`;
    assert.equal((await fetch(url)).status, 401);
    const response = await fetch(url, { headers: { Authorization: `Bearer ${planningEnv.QA_SUITE_TOKEN}` } });
    assert.equal(response.status, 200); assert.equal((await response.json() as {status:string}).status, "blocked");
  } finally { await new Promise<void>(resolve => planningHttp.close(() => resolve())); }
  const bridgeEnv = { ...env, BUGSPRAY_TENANT_ID: bridgeFixture.scope.workspaceId, BUGSPRAY_SUITE_PRODUCT_ID: bridgeFixture.scope.productId };
  const bridgeApi = createWorkerMcpApiRequest(bridgeEnv, undefined, "reviewer");
  const storedPlan = await bridgeApi(`/suite-plans/${bridgeFixture.plan.id}?pr=${bridgeFixture.request.pr}`) as { status: string; plan: { id: string } };
  assert.equal(storedPlan.status, "stored"); assert.equal(storedPlan.plan.id, bridgeFixture.plan.id);
  const readOnlyBridgeApi = createWorkerMcpApiRequest(bridgeEnv, undefined, "read_only");
  await assert.rejects(readOnlyBridgeApi("/suite-plans", { method: "POST", body: JSON.stringify(bridgeFixture.submission) }), /cannot perform/);
  const adminBridgeApi = createWorkerMcpApiRequest(bridgeEnv, undefined, "admin");
  const unconfiguredDispatch = await adminBridgeApi(`/suite-plans/${bridgeFixture.plan.id}/dispatch?pr=${bridgeFixture.request.pr}`, { method: "POST", body: "{}" }) as { status: string; blockers: string[] };
  assert.equal(unconfiguredDispatch.status, "blocked"); assert.ok(unconfiguredDispatch.blockers.includes("ci_transport_unconfigured"));
  const api = createWorkerMcpApiRequest(env, undefined, "reviewer", { type: "user", id: "d1-reviewer", email: "reviewer@example.com", name: "Reviewer" });
  await checkAncestorAdapter(api);
  await checkSearchAdapter(api, "d1-search");
  await checkRetrievalAdapter(api, "d1-batch");
  await checkWorkflowAdapter(api);
  const historyAdapter = await checkVideoHistoryAdapter(api, "vh-d1");
  const { id: areaId, parent: areaParent } = await checkAreaAdapter(api);
  const server = createBugsprayMcpServer({ apiRequest: api, authenticatedDiscovery: false, apiToken: "" });
  const client = new Client({ name: "catalog-d1", version: "1.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b); await client.connect(a);
  try {
    await checkAncestorTools(client);
    await checkRetrievalTools(client);
    await checkVideoHistoryTools(client);
    await checkSearchTools(client, "d1-search-tools");
    const created = await client.callTool({ name: "create_product", arguments: { requestId: "d1-mcp", name: "Hosted MCP" } });
    assert.ok(!created.isError, JSON.stringify(created));
    const id = (created.structuredContent as { result: { id: string } }).result.id;
    assert.equal((await api(`/products/${id}`) as { author: string }).author, "user:d1-reviewer");
    const areaInput = { productId: areaParent, requestId: "hosted-area-tool", name: "Hosted tool area" };
    const hostedArea = await client.callTool({ name: "create_product_area", arguments: areaInput });
    assert.ok(!hostedArea.isError, JSON.stringify(hostedArea));
    const hostedId = (hostedArea.structuredContent as { result: { id: string } }).result.id;
    const workflow = await checkWorkflowTools(client, hostedId, areaParent);
    assert.equal(workflow.author, "user:d1-reviewer");
    const replay = await client.callTool({ name: "create_product_area", arguments: areaInput });
    assert.equal((replay.structuredContent as { replayed: boolean }).replayed, true);
    const edited = await client.callTool({ name: "update_product_area", arguments: { areaId: hostedId, requestId: "hosted-area-edit", expectedVersion: 1, name: "Hosted renamed" } });
    assert.ok(!edited.isError, JSON.stringify(edited));
    const staleArea = await client.callTool({ name: "update_product_area", arguments: { areaId: hostedId, requestId: "hosted-area-stale", expectedVersion: 1, name: "Stale" } });
    assert.equal((staleArea.structuredContent as { code: string }).code, "version_conflict");
    const listed = await client.callTool({ name: "list_product_areas", arguments: { productId: areaParent, limit: 1 } });
    assert.ok(!listed.isError, JSON.stringify(listed));
    const areaTool = await client.callTool({ name: "get_product_area", arguments: { areaId, productId: areaParent } });
    assert.equal((areaTool.structuredContent as { author: string }).author, "user:d1-reviewer");
    const reader = createWorkerMcpApiRequest(env, undefined, "read_only");
    for (const [method, suffix] of [["PATCH", ""], ["DELETE", ""], ["POST", "/replace"]]) {
      await assert.rejects(reader(`/product-workflows/${historyAdapter.workflowId}/videos/${historyAdapter.artifact}${suffix}`, { method, body: JSON.stringify({ requestId: "readonly-video-change", expectedVersion: 5 }) }), /role cannot perform/);
    }
    for (const [route, body] of [["resolve-current", { productId: workflow.productId, workflowIds: [workflow.id] }], ["resolve-definitions", { productId: workflow.productId, references: [{ workflowId: workflow.id, definitionId: workflow.definitionId }] }]] as const) {
      assert.ok(await reader(`/product-workflows/${route}`, { method: "POST", body: JSON.stringify(body) }));
    }
    for (const path of [`/products/${id}`, `/product-areas/${areaId}`]) for (const action of ["archive", "restore"]) await assert.rejects(reader(`${path}/${action}`, { method: "POST", body: JSON.stringify({ requestId: "denied-ancestor", expectedVersion: 1 }) }), /role cannot perform/);
    assert.equal((await reader(`/products/${id}`) as { capabilities: { canUpdateProduct: boolean } }).capabilities.canUpdateProduct, false);
    assert.equal((await reader(`/product-areas/${areaId}`) as { capabilities: { canUpdateArea: boolean } }).capabilities.canUpdateArea, false);
    await assert.rejects(reader(`/products/${areaParent}/areas`, { method: "POST", body: JSON.stringify({ requestId: "denied-area", name: "Denied" }) }), /role cannot perform/);
    await assert.rejects(reader(`/product-areas/${areaId}`, { method: "PATCH", body: JSON.stringify({ requestId: "denied-edit", expectedVersion: 2, name: "Denied" }) }), /role cannot perform/);
    assert.equal((await reader(`/product-workflows/${workflow.id}`) as { id: string }).id, workflow.id);
    assert.equal((await reader(`/product-workflows/${workflow.id}/definitions/${workflow.definitionId}`) as { id: string }).id, workflow.definitionId);
    await assert.rejects(reader(`/product-workflows/${workflow.id}`, { method: "PATCH", body: JSON.stringify({ requestId: "denied-workflow-edit", expectedVersion: 2, expectedResult: "Denied" }) }), /role cannot perform/);
    for (const action of ["move", "archive", "restore"]) await assert.rejects(reader(`/product-workflows/${workflow.id}/${action}`, { method: "POST", body: JSON.stringify({ requestId: `denied-${action}`, expectedVersion: 3, ...(action === "move" ? { areaId } : {}) }) }), /role cannot perform/);
    await assert.rejects(reader(`/product-areas/${areaId}/workflows`, { method: "POST", body: JSON.stringify({ requestId: "denied-workflow", name: "Denied", behavior: "Open", expectedResult: "Visible" }) }), /role cannot perform/);
    await assert.rejects(reader("/products", { method: "POST", body: JSON.stringify({ requestId: "denied", name: "Denied" }) }), /role cannot perform/);
  } finally { await client.close(); await server.close(); }
  assert.deepEqual(await snapshot(), preserved, "catalog mutations preserve findings and observed surface coverage");
  console.log("Actual D1 catalog concurrency, retries, zero-row guards, rollback, FKs and constraints passed");
} finally { await proxy.dispose(); await rm(directory, { recursive: true, force: true }); }
