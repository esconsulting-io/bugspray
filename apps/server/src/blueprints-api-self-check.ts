import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { AgentBlueprint, BlueprintCheck, BlueprintDetail, BlueprintList } from "../../shared/blueprints.js";
import { withCatalogServer } from "./catalog-api-self-check.js";
import { createBugsprayMcpServer, type BugsprayMcpServerOptions } from "./mcp.js";
import { pngBase64, pngBytes } from "./blueprints-self-check.js";
import { jsonRequest } from "./self-check-utils.js";

/** The local server end to end (index.ts wiring, body limits, image routes) and the MCP tools over its HTTP API. */

export const blueprintToolNames = ["select_blueprint", "get_blueprint", "check_blueprint", "list_blueprint_checks", "suggest_blueprint"];
type Result = { isError?: boolean; structuredContent?: unknown };
const content = (result: Result) => result.structuredContent as Record<string, any>;

export async function withMcpClient(options: BugsprayMcpServerOptions, check: (call: (name: string, args?: Record<string, unknown>) => Promise<Result>, tools: string[]) => Promise<unknown>) {
  const server = createBugsprayMcpServer(options);
  const client = new Client({ name: "blueprint-check", version: "1.0" });
  const [local, remote] = InMemoryTransport.createLinkedPair();
  await server.connect(remote); await client.connect(local);
  try { await check(async (name, args = {}) => await client.callTool({ name, arguments: args }) as Result, (await client.listTools()).tools.map(tool => tool.name)); }
  finally { await client.close(); await server.close(); }
}

/** The agent flow through the five tools; `blueprintId` is an active, published blueprint. */
export async function checkBlueprintTools(call: (name: string, args?: Record<string, unknown>) => Promise<Result>, tools: string[], blueprintId: string) {
  for (const name of blueprintToolNames) assert.ok(tools.includes(name), name);
  const screen = { route: "/exceptions", repository: "acme/ops" };
  const selected = content(await call("select_blueprint", { screen, purpose: "Ops staff work through a list of delivery exceptions one at a time." }));
  assert.equal(selected.candidates[0].blueprint.id, blueprintId, JSON.stringify(selected));
  const agentView = content(await call("get_blueprint", { blueprintId })) as AgentBlueprint;
  assert.equal(agentView.id, blueprintId); assert.ok(agentView.revisionSequence >= 1); assert.ok(agentView.content.checklist.length);
  assert.equal(Object.hasOwn(agentView, "draft"), false, "agents never see drafts");
  const checked = content(await call("check_blueprint", { blueprintId, screen, source: { agent: "MCP check" },
    screenshots: [{ id: "phone", label: "Phone", viewport: { width: 390, height: 844 }, contentType: "image/png", base64: pngBase64() }] })) as BlueprintCheck;
  assert.equal(checked.blueprint.id, blueprintId); assert.equal(checked.results.length, agentView.content.checklist.length);
  assert.equal(checked.images[0].label, "Phone");
  const listed = content(await call("list_blueprint_checks", { blueprintId, route: "/exceptions", limit: 1 }));
  assert.equal(listed.items[0].id, checked.id);
  const invalid = await call("check_blueprint", { blueprintId, screen: { route: "https://example.com/x" }, screenshots: [] });
  assert.equal(invalid.isError, true);
  const suggested = content(await call("suggest_blueprint", { requestId: `suggest-${blueprintId}`, screen: { route: "/map" }, reason: "Nothing fits a full-screen map.",
    content: { name: "Full-screen map", kind: "workspace", useWhen: "People track vehicles on a live map.", checklist: [{ id: "legend", text: "A legend explains the markers.", method: "screenshot", required: true }], alternatives: [] } })) as BlueprintDetail;
  assert.equal(suggested.status, "suggested"); assert.equal(suggested.draft?.origin, "agent");
  const unpublished = await call("get_blueprint", { blueprintId: suggested.id });
  assert.equal(unpublished.isError, true); assert.equal(content(unpublished).status, 409);
  return { checked, suggested };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  await withCatalogServer(async base => {
    const api = async (path: string, init?: RequestInit) => {
      const response = await fetch(`${base}/api${path}`, init);
      return { status: response.status, headers: response.headers, body: response.headers.get("content-type")?.includes("json") ? await response.json() : new Uint8Array(await response.arrayBuffer()) };
    };
    // The first read seeds the starter library (the engine stub's until the engine branch lands).
    const list = (await api("/blueprints")).body as BlueprintList;
    assert.ok(list.items.length >= 2); assert.equal(list.capabilities.canEdit, true);
    const starter = list.items.find(item => item.kind === "list")!;
    assert.match(starter.id, /^bp_starter-/);

    const created = await api("/blueprints", jsonRequest("POST", { requestId: "api-create", start: "specific", parentId: starter.id, name: "Exceptions queue" }));
    assert.equal(created.status, 201);
    const child = created.body as BlueprintDetail;
    const own = { name: "Exceptions queue", kind: "list", useWhen: "Ops staff work through delivery exceptions one at a time.", examples: [],
      checklist: [{ id: "count", text: "The queue shows how many exceptions are left.", method: "wording", required: true }], alternatives: [] };
    const saved = await api(`/blueprints/${child.id}/draft`, jsonRequest("PUT", { requestId: "api-save", expectedVersion: 1, content: own }));
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    const stale = await api(`/blueprints/${child.id}/draft`, jsonRequest("PUT", { requestId: "api-stale", expectedVersion: 1, content: own }));
    assert.equal(stale.status, 409); assert.equal((stale.body as { code: string }).code, "version_conflict");
    assert.equal((await api(`/blueprints/${child.id}/publish`, jsonRequest("POST", { requestId: "api-publish", expectedVersion: 2 }))).status, 200);
    const wrongMethod = await api(`/blueprints/${child.id}/publish`);
    assert.equal(wrongMethod.status, 405); assert.equal(wrongMethod.headers.get("allow"), "POST");
    assert.equal((await api("/blueprints/bp_doesnotexist")).status, 404);
    assert.equal((await api("/blueprints?status=gone")).status, 400);

    // Images: raw bytes in, signature checked, served back with the stored type and nosniff.
    const upload = (bytes: Uint8Array, type: string) => api("/blueprint-assets", { method: "POST", headers: { "Content-Type": type }, body: Buffer.from(bytes) });
    const uploaded = await upload(pngBytes(), "image/png");
    assert.equal(uploaded.status, 201);
    const { assetId } = uploaded.body as { assetId: string };
    const image = await api(`/blueprint-assets/${assetId}`);
    assert.equal(image.status, 200); assert.equal(image.headers.get("content-type"), "image/png");
    assert.equal(image.headers.get("x-content-type-options"), "nosniff"); assert.deepEqual(image.body, pngBytes());
    assert.equal((await upload(pngBytes(), "text/html")).status, 415);
    assert.equal((await upload(pngBytes(), "image/jpeg")).status, 400);
    assert.equal((await upload(pngBytes(2 * 1024 * 1024 + 1), "image/png")).status, 413);
    assert.equal((await api("/blueprint-assets/bpa_doesnotexist")).status, 404);

    // A check with four large screenshots is over the app-wide 3 MB JSON limit and still accepted.
    const shot = (id: string) => ({ id, label: id, viewport: { width: 1280, height: 800 }, contentType: "image/png", base64: pngBase64(1_500_000) });
    const posted = await api("/blueprint-checks", jsonRequest("POST", { blueprintId: child.id, screen: { route: "/exceptions", repository: "acme/ops" },
      screenshots: [shot("a"), shot("b"), shot("c"), shot("d")] }));
    assert.equal(posted.status, 201, JSON.stringify(posted.body).slice(0, 300));
    const check = posted.body as BlueprintCheck;
    const resolved = ((await api(`/blueprints/${child.id}`)).body as BlueprintDetail).published!.content;
    assert.equal(check.images.length, 4); assert.deepEqual(check.results.map(result => result.pointId), resolved.checklist.map(point => point.id));
    assert.deepEqual((await api(`/blueprint-checks/${check.id}`)).body, check);
    assert.equal(((await api(`/blueprints/${child.id}/screens`)).body as unknown[]).length, 1);
    assert.equal(((await api(`/blueprints/${child.id}/checks?limit=5`)).body as { items: unknown[] }).items.length, 1);
    assert.equal((await api(`/blueprints/${child.id}/failed-checks?days=7`)).status, 200);
    const selection = await api("/blueprint-selection", jsonRequest("POST", { screen: { route: "/exceptions" }, purpose: "A queue of delivery exceptions." }));
    assert.equal(selection.status, 200);

    await withMcpClient({ apiBaseUrl: base, apiToken: "", authenticatedDiscovery: false }, (call, tools) => checkBlueprintTools(call, tools, child.id));
  });
  console.log("blueprint API and local MCP self-check passed");
}
