import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { getPlatformProxy, unstable_splitSqlQuery } from "wrangler";
import { checkBlueprintTools, withMcpClient } from "./blueprints-api-self-check.js";
import { r2BlueprintAssetStorage } from "./blueprints-assets.js";
import { checkBlueprintLifecycle, pngBase64 } from "./blueprints-self-check.js";
import { createD1CatalogStore } from "./catalog-d1.js";
import type { BugsprayBindings } from "./cloudflare-storage.js";
import { createWorkerMcpApiRequest } from "./worker-app.js";

/** Blueprints on Cloudflare D1 and R2 (every migration applied), and the hosted MCP tools through the worker's in-process API with roles. */

const root = path.resolve(import.meta.dirname, "../../..");
const directory = await mkdtemp(path.join(tmpdir(), "bugspray-blueprints-d1-"));
const configPath = path.join(directory, "wrangler.json");
await writeFile(configPath, JSON.stringify({ name: "blueprints-check", compatibility_date: "2026-07-13", r2_buckets: [{ binding: "ARTIFACTS", bucket_name: "blueprints-check" }],
  d1_databases: [{ binding: "DB", database_name: "blueprints-check", database_id: "00000000-0000-0000-0000-000000000067" }] }));
const proxy = await getPlatformProxy<{ DB: D1Database; ARTIFACTS: R2Bucket }>({ configPath, envFiles: [], remoteBindings: false, persist: { path: path.join(directory, "state") } });
try {
  const db = proxy.env.DB;
  for (const file of (await readdir(path.join(root, "migrations"))).filter(name => name.endsWith(".sql")).sort()) {
    await db.batch(unstable_splitSqlQuery(await readFile(path.join(root, "migrations", file), "utf8")).map(sql => db.prepare(sql)));
  }
  const { listId } = await checkBlueprintLifecycle(createD1CatalogStore(db), r2BlueprintAssetStorage(proxy.env));

  const env = { DB: db, ARTIFACTS: proxy.env.ARTIFACTS, BUGSPRAY_ADMIN_PASSWORD: "blueprints-d1-fixture", BUGSPRAY_DATA_KEY: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    BUGSPRAY_TENANT_ID: "blueprints-d1", BUGSPRAY_TENANT_NAME: "Blueprints D1 check", QA_SUITE_PUBLIC_URL: "https://blueprints.example",
    QA_SUITE_TOKEN: "blueprints-fixture-token-at-least-32-characters" } as BugsprayBindings;
  const member = (role: "read_only" | "reviewer") => createWorkerMcpApiRequest(env, undefined, role, { type: "user", id: `d1-${role}`, email: `${role}@example.com`, name: role });
  await withMcpClient({ apiRequest: member("reviewer") }, async (call, tools) => {
    const { checked } = await checkBlueprintTools(call, tools, listId);
    assert.match(checked.images[0].url, /^https:\/\/blueprints\.example\/api\/blueprint-assets\/bpa_/);
    const key = `blueprint-assets/${checked.images[0].url.split("/").at(-1)}`;
    assert.ok(await proxy.env.ARTIFACTS.head(key), "hosted check screenshots are stored in R2");
  });
  // Read-only members pick, read and check (the agent path) but cannot suggest or edit.
  await withMcpClient({ apiRequest: member("read_only") }, async call => {
    assert.ok(!(await call("select_blueprint", { screen: { route: "/settings" }, purpose: "People change their account settings." })).isError);
    const checked = await call("check_blueprint", { blueprintId: listId, screen: { route: "/inbox" },
      screenshots: [{ id: "desktop", label: "Desktop", viewport: { width: 1280, height: 800 }, contentType: "image/png", base64: pngBase64() }] });
    assert.ok(!checked.isError, JSON.stringify(checked.structuredContent));
    const denied = await call("suggest_blueprint", { requestId: "read-only-suggest", screen: { route: "/x" }, reason: "Nothing fits.",
      content: { name: "X", kind: "page", useWhen: "Never.", checklist: [], alternatives: [] } });
    assert.equal(denied.isError, true); assert.match(JSON.stringify(denied.structuredContent), /read_only bugspray role cannot perform POST/);
  });
  const readOnly = member("read_only");
  await assert.rejects(readOnly("/blueprints", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ requestId: "ro", start: "scratch", kind: "list" }) }), /read_only bugspray role cannot perform POST/);
  console.log("blueprints D1 self-check passed");
} finally {
  await proxy.dispose();
  await rm(directory, { recursive: true, force: true });
}
