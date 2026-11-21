import assert from "node:assert/strict";
import { checkBlueprintTools, withMcpClient } from "./blueprints-api-self-check.js";
import { r2BlueprintAssetStorage } from "./blueprints-assets.js";
import { checkBlueprintLifecycle, pngBase64 } from "./blueprints-self-check.js";
import { createD1CatalogStore } from "./catalog-d1.js";
import type { BugsprayBindings } from "./cloudflare-storage.js";
import { withMigratedD1AndR2 } from "./d1-r2-self-check-fixture.js";
import { createWorkerMcpApiRequest } from "./worker-app.js";

/** Blueprints on Cloudflare D1 and R2 (every migration applied), and the hosted MCP tools through the worker's in-process API with roles. */

await withMigratedD1AndR2("blueprints-check", "00000000-0000-0000-0000-000000000067", async platform => {
  const db = platform.DB;
  const { listId } = await checkBlueprintLifecycle(createD1CatalogStore(db), r2BlueprintAssetStorage(platform));

  const env = { DB: db, ARTIFACTS: platform.ARTIFACTS, BUGSPRAY_ADMIN_PASSWORD: "blueprints-d1-fixture", BUGSPRAY_DATA_KEY: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    BUGSPRAY_TENANT_ID: "blueprints-d1", BUGSPRAY_TENANT_NAME: "Blueprints D1 check", QA_SUITE_PUBLIC_URL: "https://blueprints.example",
    QA_SUITE_TOKEN: "blueprints-fixture-token-at-least-32-characters" } as BugsprayBindings;
  const member = (role: "read_only" | "reviewer") => createWorkerMcpApiRequest(env, undefined, role, { type: "user", id: `d1-${role}`, email: `${role}@example.com`, name: role });
  await withMcpClient({ apiRequest: member("reviewer") }, async (call, tools) => {
    const { checked } = await checkBlueprintTools(call, tools, listId);
    assert.match(checked.images[0].url, /^https:\/\/blueprints\.example\/api\/blueprint-assets\/bpa_/);
    const key = `blueprint-assets/${checked.images[0].url.split("/").at(-1)}`;
    assert.ok(await platform.ARTIFACTS.head(key), "hosted check screenshots are stored in R2");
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
    for (const [name, args] of [["add_blueprint_example", { blueprintId: listId, requestId: "read-only-example", expectedVersion: 1, verdict: "do", caption: "X.", image: { contentType: "image/png", base64: pngBase64() } }],
      ["archive_blueprint", { blueprintId: listId, requestId: "read-only-archive", expectedVersion: 1 }]] as const) {
      const refused = await call(name, args);
      assert.equal(refused.isError, true, name); assert.match(JSON.stringify(refused.structuredContent), /read_only bugspray role cannot perform POST/, name);
    }
  });
  const readOnly = member("read_only");
  await assert.rejects(readOnly("/blueprints", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ requestId: "ro", start: "scratch", kind: "list" }) }), /read_only bugspray role cannot perform POST/);
  console.log("blueprints D1 self-check passed");
});
