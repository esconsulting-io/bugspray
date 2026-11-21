import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  addBlueprintExampleSchema, blueprintIdSchema, selectBlueprintSchema, submitBlueprintCheckSchema, suggestBlueprintSchema,
  type AgentBlueprint, type BlueprintDetail
} from "../../shared/blueprints.js";
import { catalogRequestId, catalogVersion } from "../../shared/catalog.js";
import { catalogMcpCall, searchQuery, sendJson, type CatalogMcpApi } from "./catalog-mcp-call.js";

const blueprintId = blueprintIdSchema.describe("The blueprint ID select_blueprint returned, such as bp_starter-list-with-side-panel.");
const handoff = "Before you hand off, call list_blueprint_checks for your screen (blueprintId, route, repository): if the latest check has returned set, a reviewer sent it back, so address returned.note and call check_blueprint again.";
const authoring = "Authoring tool for people who own blueprints (reviewer role); agents building a screen must never call it to make their own check pass.";
const retry = "Reuse requestId (and the same expectedVersion) when retrying. expectedVersion is the blueprint's version from get_blueprint or a previous authoring call; when omitted, the current version is read first. A version_conflict means someone else changed it: re-read and decide again.";
const requestId = catalogRequestId.describe("A new UUID for this change; reuse it only to retry the same change.");
const expectedVersion = catalogVersion.optional().describe("The blueprint version you last read (get_blueprint returns it). Omit to use the current version.");
const flow = "Blueprints are approved page shapes: call select_blueprint before building a screen, get_blueprint to read the one you picked, then check_blueprint with screenshots of the finished screen.";

/** Blueprints for agents, over the same HTTP API the Blueprints pages use. */
export function registerBlueprintTools(server: McpServer, api: CatalogMcpApi) {
  const send = (method: string, path: string, body?: unknown) => sendJson(api, method, path, body);

  server.registerTool("select_blueprint", {
    title: "Pick the blueprint for a screen",
    description: `${flow} Pass the screen (route such as /exceptions, never a URL; repository owner/name; optionally its main file) and purpose, one sentence on what the screen is for. Returns up to three published blueprints ranked by fit, each with its "use this when" sentence and why it was offered. noneFit true means nothing fit well: build what the product needs and call suggest_blueprint so a person can review the shape.`,
    inputSchema: selectBlueprintSchema, annotations: { readOnlyHint: true }
  }, input => catalogMcpCall(() => send("POST", "/blueprint-selection", input)));

  server.registerTool("get_blueprint", {
    title: "Read a blueprint before building",
    description: `${flow} Returns the published revision only (drafts are never shown to agents): name, kind, useWhen, examples to follow and to avoid (imageUrl for uploaded pictures, or a sketch template), the checklist your screen is checked against (method says how: screenshot, phone for a screenshot at most 480px wide, wording for the visible copy you send, interaction for Bugspray probe observations; required points must pass before you hand off) and alternatives with when to use them instead. A specific version includes its parent's items, marked inheritedFrom. An archived blueprint answers with the blueprint to use instead.`,
    inputSchema: z.strictObject({ blueprintId }), annotations: { readOnlyHint: true }
  }, ({ blueprintId: id }) => catalogMcpCall(async () => agentView(await send("GET", `/blueprints/${encodeURIComponent(id)}`) as BlueprintDetail)));

  server.registerTool("check_blueprint", {
    title: "Check a finished screen against its blueprint",
    description: `${flow} Send 1–4 screenshots (base64 PNG, JPEG or WebP, at most 2 MiB each, with the viewport they were taken at; include one at most 480px wide when the blueprint has phone points), the visible text for wording points, and probe-stamped observations from Bugspray's canonical probe helpers for interaction points (unstamped ones are ignored). Each checklist point comes back pass, fail (with now and shouldBe, and where it shows in which image) or unverified (with the missing evidence as reason): missing evidence is never a pass, and your own say-so never passes a point. handoffReady is true when every required point passed. The check is stored with its screenshots for the blueprint's owners and shows on the blueprint's Screens list; it comes back with returned null (set later if a reviewer sends it back) and movedTo null. ${handoff}`,
    inputSchema: submitBlueprintCheckSchema, annotations: { readOnlyHint: false, openWorldHint: true }
  }, input => catalogMcpCall(() => send("POST", "/blueprint-checks", input)));

  server.registerTool("list_blueprint_checks", {
    title: "List checks of a blueprint",
    description: `List a blueprint's checks newest first, optionally for one screen route and repository, each with its revision, counts of pass, fail and unverified points, outdated (a newer revision was published since, so check again), returned ({ note, by, at } when a reviewer sent the check back to you; null otherwise) and movedTo ({ checkId, blueprint } when a reviewer re-checked the screen against another blueprint: follow that blueprint from now on). ${handoff} Resume with nextCursor.`,
    inputSchema: z.strictObject({
      blueprintId, route: z.string().trim().min(1).max(200).optional(), repository: z.string().min(1).max(200).optional(),
      limit: z.number().int().min(1).max(100).optional(), cursor: z.string().min(1).max(4096).optional()
    }), annotations: { readOnlyHint: true }
  }, ({ blueprintId: id, ...query }) => catalogMcpCall(() => send("GET", `/blueprints/${encodeURIComponent(id)}/checks${searchQuery(query)}`)));

  server.registerTool("add_blueprint_example", {
    title: "Add a screenshot example to a blueprint",
    description: `${authoring} Uploads one screenshot (base64 PNG, JPEG or WebP, at most 2 MiB) as a "do" example (what the screen should look like) or an "avoid" example (a mistake to stay away from), with a caption saying what it shows, such as "The list stays put; the open item is highlighted." pointId ties it to one checklist point. Each blueprint holds up to 3 of each kind; pass replaces with an example ID to swap one out. It is saved to the blueprint's draft for review in Bugspray; publish: true publishes it right away, so agents see it at once (refused while the draft holds other unpublished edits). Returns the blueprint's new version and its examples. ${retry}`,
    inputSchema: addBlueprintExampleSchema.extend({ blueprintId, expectedVersion }), annotations: { readOnlyHint: false, destructiveHint: false }
  }, ({ blueprintId: id, expectedVersion: version, ...input }) => catalogMcpCall(async () =>
    authorView(await send("POST", `/blueprints/${encodeURIComponent(id)}/examples`, { ...input, expectedVersion: version ?? await currentVersion(id) }) as BlueprintDetail)));

  server.registerTool("archive_blueprint", {
    title: "Remove (archive) a blueprint",
    description: `${authoring} Removes a blueprint from the library: it is archived with its specific versions, select_blueprint stops offering it, and agents that ask for it are sent to redirectTo (an active, published blueprint) when given. Its checks and history are kept, and restore_blueprint (or Restore in Bugspray) brings it back. ${retry}`,
    inputSchema: z.strictObject({ blueprintId, requestId, expectedVersion, redirectTo: blueprintIdSchema.optional().describe("The blueprint agents should use instead.") }),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true }
  }, ({ blueprintId: id, expectedVersion: version, ...input }) => catalogMcpCall(async () =>
    authorView(await send("POST", `/blueprints/${encodeURIComponent(id)}/archive`, { ...input, expectedVersion: version ?? await currentVersion(id) }) as BlueprintDetail)));

  server.registerTool("restore_blueprint", {
    title: "Restore an archived blueprint",
    description: `${authoring} Brings an archived blueprint back into the library (restore its parent first for a specific version). ${retry}`,
    inputSchema: z.strictObject({ blueprintId, requestId, expectedVersion }), annotations: { readOnlyHint: false, idempotentHint: true }
  }, ({ blueprintId: id, expectedVersion: version, ...input }) => catalogMcpCall(async () =>
    authorView(await send("POST", `/blueprints/${encodeURIComponent(id)}/restore`, { ...input, expectedVersion: version ?? await currentVersion(id) }) as BlueprintDetail)));

  async function currentVersion(id: string) {
    return (await send("GET", `/blueprints/${encodeURIComponent(id)}`) as BlueprintDetail).version;
  }

  server.registerTool("suggest_blueprint", {
    title: "Suggest a blueprint when none fit",
    description: "Propose a new blueprint after select_blueprint returned noneFit. Pass the screen you were building, reason (why nothing in the library fit) and content: name, kind (list, page, workspace or step), useWhen (one plain-language sentence), checklist points (id, text that can be seen true or false, method, required) and alternatives; examples stay empty because people add pictures. It is saved as a suggestion that a person reviews and publishes; agents cannot use it until then. Reuse requestId when retrying.",
    inputSchema: suggestBlueprintSchema, annotations: { readOnlyHint: false }
  }, input => catalogMcpCall(() => send("POST", "/blueprint-suggestions", input)));
}

/** The published revision as agents read it; archived and unpublished blueprints are errors naming what to do instead. */
function agentView(detail: BlueprintDetail): AgentBlueprint {
  if (detail.status === "archived") {
    const target = detail.archivedRedirect;
    throw Object.assign(new Error(target ? `This blueprint was archived. Use “${target.name}” (${target.id}) instead.` : "This blueprint was archived. Call select_blueprint to pick another."),
      { status: 410, code: "archived" });
  }
  if (!detail.published) throw Object.assign(new Error("This blueprint has not been published yet, so agents cannot use it."), { status: 409, code: "not_published" });
  return { id: detail.id, revisionSequence: detail.published.sequence, version: detail.version, content: detail.published.content };
}

/** What an authoring tool returns: the new version, where the blueprint stands and the examples people and agents will see. */
function authorView(detail: BlueprintDetail) {
  const shown = detail.draft?.content ?? detail.published?.content;
  return {
    id: detail.id, name: shown?.name ?? null, status: detail.status, version: detail.version,
    publishedRevision: detail.published?.sequence ?? null, hasDraft: !!detail.draft,
    archivedRedirect: detail.archivedRedirect,
    examples: (shown?.examples ?? []).map(({ id, verdict, caption, pointId, imageUrl, inheritedFrom }) =>
      ({ id, verdict, caption, ...(pointId ? { pointId } : {}), imageUrl, ...(inheritedFrom ? { inheritedFrom } : {}) }))
  };
}
