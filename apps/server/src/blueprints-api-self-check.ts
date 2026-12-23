import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { AgentBlueprint, BlueprintCheck, BlueprintChecksPage, BlueprintDetail, BlueprintList, BlueprintSelection } from "../../shared/blueprints.js";
import { withCatalogServer } from "./catalog-api-self-check.js";
import { createBugsprayMcpServer, type BugsprayMcpServerOptions } from "./mcp.js";
import { pngBase64, pngBytes } from "./blueprints-self-check.js";
import { jsonRequest } from "./self-check-utils.js";

/** The local server end to end (index.ts wiring, body limits, image routes) and the MCP tools over its HTTP API. */

export const blueprintToolNames = ["select_blueprint", "get_blueprint", "check_blueprint", "list_blueprint_checks", "suggest_blueprint", "add_blueprint_example", "edit_blueprint", "archive_blueprint", "restore_blueprint"];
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

/** The agent flow and the authoring tools; `blueprintId` is an active, published blueprint with no draft. */
export async function checkBlueprintTools(call: (name: string, args?: Record<string, unknown>) => Promise<Result>, tools: string[], blueprintId: string) {
  for (const name of blueprintToolNames) assert.ok(tools.includes(name), name);
  const screen = { route: "/exceptions", repository: "acme/ops" };
  const selected = content(await call("select_blueprint", { screen, purpose: "Ops staff work through a list of delivery exceptions one at a time." }));
  assert.equal(selected.candidates[0].blueprint.id, blueprintId, JSON.stringify(selected));
  const librarySelection = content(await call("select_blueprint", { screen, purpose: "Ops staff work through a list of delivery exceptions one at a time.", includeLibrary: true })) as BlueprintSelection;
  assert.deepEqual(librarySelection.candidates, selected.candidates);
  assert.ok(librarySelection.library?.some(item => item.blueprint.id === blueprintId && item.useWhen));
  const agentView = content(await call("get_blueprint", { blueprintId })) as AgentBlueprint;
  assert.equal(agentView.id, blueprintId); assert.ok(agentView.revisionSequence >= 1); assert.ok(agentView.content.checklist.length);
  assert.equal(Object.hasOwn(agentView, "draft"), false, "agents never see drafts");
  const checked = content(await call("check_blueprint", { blueprintId, screen, source: { agent: "MCP check" },
    screenshots: [{ id: "phone", label: "Phone", viewport: { width: 390, height: 844 }, contentType: "image/png", base64: pngBase64() }] })) as BlueprintCheck;
  assert.equal(checked.blueprint.id, blueprintId); assert.equal(checked.results.length, agentView.content.checklist.length);
  assert.equal(checked.images[0].label, "Phone");
  assert.equal(checked.returned, null); assert.equal(checked.movedTo, null);
  const listed = content(await call("list_blueprint_checks", { blueprintId, route: "/exceptions", limit: 1 }));
  assert.equal(listed.items[0].id, checked.id); assert.equal(listed.items[0].returned, null);
  // A desk-only screen sends widths "desktop": phone points come back out of scope, never as passes, and lists show the scope.
  const desk = content(await call("check_blueprint", { blueprintId, screen: { route: "/desk-only", repository: "acme/ops" }, widths: "desktop",
    screenshots: [{ id: "desktop", label: "Desktop", viewport: { width: 1440, height: 900 }, contentType: "image/png", base64: pngBase64() }] })) as BlueprintCheck;
  const phonePoints = agentView.content.checklist.filter(point => point.method === "phone").length;
  assert.ok(phonePoints > 0, "the blueprint has a phone point to scope out");
  assert.equal(desk.widths, "desktop"); assert.equal(desk.counts["out-of-scope"], phonePoints);
  assert.ok(desk.results.filter(result => result.method === "phone").every(result => result.outcome === "out-of-scope"));
  const deskListed = content(await call("list_blueprint_checks", { blueprintId, route: "/desk-only", limit: 1 })) as BlueprintChecksPage;
  assert.equal(deskListed.items[0].widths, "desktop"); assert.deepEqual(deskListed.items[0].counts, desk.counts);
  assert.equal(content(await call("list_blueprint_checks", { blueprintId, route: "/exceptions", limit: 1 })).items[0].widths, "desktop-and-phone");
  assert.equal((await call("check_blueprint", { blueprintId, screen, widths: "phone",
    screenshots: [{ id: "desktop", label: "Desktop", viewport: { width: 1440, height: 900 }, contentType: "image/png", base64: pngBase64() }] })).isError, true, "widths are validated");
  const invalid = await call("check_blueprint", { blueprintId, screen: { route: "https://example.com/x" }, screenshots: [] });
  assert.equal(invalid.isError, true);
  const suggested = content(await call("suggest_blueprint", { requestId: `suggest-${blueprintId}`, screen: { route: "/map" }, reason: "Nothing fits a full-screen map.",
    content: { name: "Full-screen map", kind: "workspace", useWhen: "People track vehicles on a live map.", checklist: [{ id: "legend", text: "A legend explains the markers.", method: "screenshot", required: true }], alternatives: [] } })) as BlueprintDetail;
  assert.equal(suggested.status, "suggested"); assert.equal(suggested.draft?.origin, "agent");
  const unpublished = await call("get_blueprint", { blueprintId: suggested.id });
  assert.equal(unpublished.isError, true); assert.equal(content(unpublished).status, 409);
  await checkAuthoringTools(call, blueprintId, agentView, suggested);
  return { checked, suggested };
}

/** add_blueprint_example (published straight away, then to the draft), edit_blueprint, and removing and restoring a blueprint. */
async function checkAuthoringTools(call: (name: string, args?: Record<string, unknown>) => Promise<Result>, blueprintId: string, before: AgentBlueprint, suggested: BlueprintDetail) {
  const image = { contentType: "image/png", base64: pngBase64() };
  const ownAvoids = before.content.examples.filter(example => example.verdict === "avoid" && !example.inheritedFrom).length;
  const published = content(await call("add_blueprint_example", { blueprintId, requestId: `example-publish-${blueprintId}`, expectedVersion: before.version,
    verdict: "do", caption: "The open row is highlighted and the list stays in view.", image, publish: true, note: "Screenshot from the ops console." }));
  assert.equal(published.hasDraft, false); assert.equal(published.publishedRevision, before.revisionSequence + 1); assert.equal(published.version, before.version + 1);
  const added = published.examples.find((example: { caption: string }) => example.caption.startsWith("The open row is highlighted"));
  assert.match(added.id, /^do-[a-z0-9]{8}$/); assert.match(added.imageUrl, /\/api\/blueprint-assets\/bpa_/);
  const after = content(await call("get_blueprint", { blueprintId })) as AgentBlueprint;
  assert.ok(after.content.examples.some(example => example.id === added.id && example.imageUrl), "agents see a published example at once");
  // A retry with the same requestId and version replays the change instead of adding a second example.
  const retried = content(await call("add_blueprint_example", { blueprintId, requestId: `example-publish-${blueprintId}`, expectedVersion: before.version,
    verdict: "do", caption: "The open row is highlighted and the list stays in view.", image, publish: true, note: "Screenshot from the ops console." }));
  assert.equal(retried.version, published.version); assert.equal(retried.examples.length, published.examples.length);

  // Without publish (and without expectedVersion: the tool reads it) the example waits in the draft.
  const drafted = content(await call("add_blueprint_example", { blueprintId, requestId: `example-draft-${blueprintId}`,
    verdict: "avoid", caption: "A popup hides the list.", image }));
  assert.equal(drafted.hasDraft, true); assert.equal(drafted.publishedRevision, published.publishedRevision);
  assert.ok(drafted.examples.some((example: { caption: string }) => example.caption === "A popup hides the list."));
  assert.equal((content(await call("get_blueprint", { blueprintId })) as AgentBlueprint).content.examples.length, after.content.examples.length, "agents never see the draft");
  const pending = await call("add_blueprint_example", { blueprintId, requestId: `example-pending-${blueprintId}`, verdict: "do", caption: "Another.", image, publish: true });
  assert.equal(pending.isError, true); assert.equal(content(pending).code, "draft_pending");
  // Each kind holds 3: the fourth is refused with a pointer to replaces, which swaps one out in place.
  for (let index = ownAvoids + 1; index < 3; index++) {
    assert.ok(!(await call("add_blueprint_example", { blueprintId, requestId: `example-avoid-${index}-${blueprintId}`, verdict: "avoid", caption: `Avoid ${index}.`, image })).isError);
  }
  const full = await call("add_blueprint_example", { blueprintId, requestId: `example-full-${blueprintId}`, verdict: "avoid", caption: "One too many.", image });
  assert.equal(full.isError, true); assert.match(content(full).error, /already has 3 “avoid” examples.*replaces/);
  const drafts = content(await call("add_blueprint_example", { blueprintId, requestId: `example-full-${blueprintId}-2`, verdict: "avoid", caption: "A replacement.", image,
    replaces: drafted.examples.find((example: { caption: string }) => example.caption === "A popup hides the list.").id }));
  assert.ok(drafts.examples.some((example: { caption: string }) => example.caption === "A replacement."));
  assert.ok(!drafts.examples.some((example: { caption: string }) => example.caption === "A popup hides the list."));
  const notImage = await call("add_blueprint_example", { blueprintId, requestId: `example-bad-${blueprintId}`, verdict: "do", caption: "Not a PNG.", image: { contentType: "image/png", base64: "aGVsbG8gd29ybGQ=" } });
  assert.equal(notImage.isError, true); assert.match(content(notImage).error, /not a PNG image/);

  // edit_blueprint rewords and changes the checklist by ID in the draft; agents keep the published wording.
  const ownPoint = before.content.checklist.find(point => !point.inheritedFrom)!;
  const draftPending = await call("edit_blueprint", { blueprintId, requestId: `edit-pending-${blueprintId}`, useWhen: "Reworded.", publish: true });
  assert.equal(draftPending.isError, true); assert.equal(content(draftPending).code, "draft_pending");
  const edited = content(await call("edit_blueprint", { blueprintId, requestId: `edit-${blueprintId}`,
    useWhen: "People work through a queue one item at a time and keep the list in view.",
    points: [{ id: ownPoint.id, text: "The open item stands out in the list." }, { id: "empty-queue", text: "An empty queue says so.", method: "screenshot", required: false }],
    alternatives: [{ blueprintId: suggested.id, when: "The queue is a map of vehicles." }] }));
  assert.equal(edited.hasDraft, true); assert.equal(edited.useWhen, "People work through a queue one item at a time and keep the list in view.");
  const reworded = edited.checklist.find((point: { id: string }) => point.id === ownPoint.id);
  assert.equal(reworded.text, "The open item stands out in the list."); assert.equal(reworded.method, ownPoint.method); assert.equal(reworded.required, ownPoint.required);
  assert.equal(edited.checklist.at(-1).id, "empty-queue");
  assert.deepEqual(edited.alternatives.at(-1), { when: "The queue is a map of vehicles.", blueprintId: suggested.id, name: suggested.draft!.content.name });
  const relinked = content(await call("edit_blueprint", { blueprintId, requestId: `edit-relink-${blueprintId}`, alternatives: [{ blueprintId: suggested.id, when: "People track vehicles on a map." }] }));
  assert.equal(relinked.alternatives.filter((link: { blueprintId: string }) => link.blueprintId === suggested.id).length, 1);
  assert.equal(relinked.alternatives.at(-1).when, "People track vehicles on a map.");
  assert.equal((content(await call("get_blueprint", { blueprintId })) as AgentBlueprint).content.useWhen, before.content.useWhen, "agents never see the draft");
  const removedPoint = content(await call("edit_blueprint", { blueprintId, requestId: `edit-remove-${blueprintId}`, removePoints: ["empty-queue"], removeAlternatives: [suggested.id] }));
  assert.ok(!removedPoint.checklist.some((point: { id: string }) => point.id === "empty-queue"));
  assert.ok(!removedPoint.alternatives.some((link: { blueprintId: string }) => link.blueprintId === suggested.id));
  const notLinked = await call("edit_blueprint", { blueprintId, requestId: `edit-unlinked-${blueprintId}`, removeAlternatives: [suggested.id] });
  assert.equal(notLinked.isError, true); assert.match(content(notLinked).error, /no alternative linking to that blueprint/);
  const selfLink = await call("edit_blueprint", { blueprintId, requestId: `edit-self-${blueprintId}`, alternatives: [{ blueprintId, when: "Always." }] });
  assert.equal(selfLink.isError, true); assert.match(content(selfLink).error, /cannot be its own alternative/);
  const halfPoint = await call("edit_blueprint", { blueprintId, requestId: `edit-half-${blueprintId}`, points: [{ id: "brand-new", text: "Something." }] });
  assert.equal(halfPoint.isError, true); assert.match(content(halfPoint).error, /give its text, method and required/);
  const noExample = await call("edit_blueprint", { blueprintId, requestId: `edit-example-${blueprintId}`, examples: [{ id: "do-missing1", caption: "Nope." }] });
  assert.equal(noExample.isError, true); assert.match(content(noExample).error, /no example with this ID/);
  const nothing = await call("edit_blueprint", { blueprintId, requestId: `edit-nothing-${blueprintId}` });
  assert.equal(nothing.isError, true);

  // Removing is archiving: the suggestion leaves the library and restoring brings it back where it was.
  const removed = content(await call("archive_blueprint", { blueprintId: suggested.id, requestId: `remove-${suggested.id}` }));
  assert.equal(removed.status, "archived");
  const restored = content(await call("restore_blueprint", { blueprintId: suggested.id, requestId: `restore-${suggested.id}`, expectedVersion: removed.version }));
  assert.equal(restored.status, "suggested");
  const stale = await call("archive_blueprint", { blueprintId: suggested.id, requestId: `remove-stale-${suggested.id}`, expectedVersion: removed.version });
  assert.equal(stale.isError, true); assert.equal(content(stale).code, "version_conflict");

  // publish: true publishes the edit straight away; a never-published suggestion has no other edits waiting.
  const renamed = content(await call("edit_blueprint", { blueprintId: suggested.id, requestId: `edit-publish-${suggested.id}`, expectedVersion: restored.version,
    name: "Live vehicle map", points: [{ id: "legend", required: false }], publish: true, note: "Renamed." }));
  assert.equal(renamed.status, "active"); assert.equal(renamed.hasDraft, false); assert.equal(renamed.publishedRevision, 1);
  const live = content(await call("get_blueprint", { blueprintId: suggested.id })) as AgentBlueprint;
  assert.equal(live.content.name, "Live vehicle map"); assert.equal(live.content.checklist[0].required, false);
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

    // Send back and re-check, over HTTP (reviewer work), on their own route so the agent flow below is unaffected.
    const settings = list.items.find(item => item.kind === "page")!;
    const toReturn = (await api("/blueprint-checks", jsonRequest("POST", { blueprintId: child.id, screen: { route: "/api-recheck", repository: "acme/ops" },
      text: [{ id: "count", text: "3 exceptions left" }], screenshots: [shot("desktop")] }))).body as BlueprintCheck;
    const sent = await api(`/blueprint-checks/${toReturn.id}/return`, jsonRequest("POST", { requestId: "api-return", note: "Show how many are left." }));
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    assert.equal((sent.body as BlueprintCheck).returned?.note, "Show how many are left.");
    assert.equal((await api(`/blueprint-checks/${toReturn.id}/return`, jsonRequest("POST", { requestId: "api-return-empty", note: "" }))).status, 400);
    const getReturn = await api(`/blueprint-checks/${toReturn.id}/return`);
    assert.equal(getReturn.status, 405); assert.equal(getReturn.headers.get("allow"), "POST");
    assert.equal((await api("/blueprint-checks/bpc_doesnotexist/return", jsonRequest("POST", { requestId: "api-return-missing", note: "Fix it." }))).status, 404);
    const sameTarget = await api(`/blueprint-checks/${toReturn.id}/recheck`, jsonRequest("POST", { requestId: "api-recheck-same", blueprintId: child.id }));
    assert.equal(sameTarget.status, 400); assert.ok((sameTarget.body as { fieldErrors?: Record<string, string[]> }).fieldErrors?.blueprintId, JSON.stringify(sameTarget.body));
    const rechecked = await api(`/blueprint-checks/${toReturn.id}/recheck`, jsonRequest("POST", { requestId: "api-recheck", blueprintId: settings.id }));
    assert.equal(rechecked.status, 201, JSON.stringify(rechecked.body));
    const moved = rechecked.body as BlueprintCheck;
    assert.equal(moved.blueprint.id, settings.id); assert.deepEqual(moved.images.map(image => image.url), toReturn.images.map(image => image.url));
    assert.equal(((await api(`/blueprint-checks/${toReturn.id}/recheck`, jsonRequest("POST", { requestId: "api-recheck", blueprintId: settings.id }))).body as BlueprintCheck).id, moved.id);
    assert.equal((await api(`/blueprint-checks/${toReturn.id}/recheck`, jsonRequest("POST", { requestId: "api-recheck-again", blueprintId: settings.id }))).status, 409);
    const movedFrom = (await api(`/blueprint-checks/${toReturn.id}`)).body as BlueprintCheck;
    assert.deepEqual(movedFrom.movedTo, { checkId: moved.id, blueprint: moved.blueprint });

    await withMcpClient({ apiBaseUrl: base, apiToken: "", authenticatedDiscovery: false }, async (call, tools) => {
      await checkBlueprintTools(call, tools, child.id);
      // Agents read the note and the move from list_blueprint_checks, and the tool descriptions say to look before hand-off.
      const page = content(await call("list_blueprint_checks", { blueprintId: child.id, route: "/api-recheck", repository: "acme/ops" })) as BlueprintChecksPage;
      assert.equal(page.items[0].id, toReturn.id);
      assert.equal(page.items[0].returned?.note, "Show how many are left."); assert.deepEqual(page.items[0].movedTo, movedFrom.movedTo);
    });
    const server = createBugsprayMcpServer({ apiBaseUrl: base, apiToken: "", authenticatedDiscovery: false });
    const client = new Client({ name: "blueprint-descriptions", version: "1.0" });
    const [local, remote] = InMemoryTransport.createLinkedPair();
    await server.connect(remote); await client.connect(local);
    try {
      const described = Object.fromEntries((await client.listTools()).tools.map(tool => [tool.name, tool.description ?? ""]));
      for (const name of ["check_blueprint", "list_blueprint_checks"]) assert.match(described[name], /Before you hand off, call list_blueprint_checks for your screen.*returned/, name);
      assert.match(described.check_blueprint, /widths: "desktop" when the screen is built for desk use only.*out-of-scope/);
      assert.match(described.get_blueprint, /phone points can be scoped out/);
      const checkInput = (await client.listTools()).tools.find(tool => tool.name === "check_blueprint")!.inputSchema as { properties: Record<string, { description?: string; enum?: string[] }> };
      assert.deepEqual(checkInput.properties.widths.enum, ["desktop", "desktop-and-phone"]);
      assert.match(checkInput.properties.widths.description ?? "", /desktop means it's used at a desk only, so phone points don't apply/);
    } finally { await client.close(); await server.close(); }
  });
  console.log("blueprint API and local MCP self-check passed");
}
