import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  addBlueprintExampleSchema, blueprintIdSchema, editBlueprintFields, selectBlueprintSchema, submitBlueprintCheckSchema, suggestBlueprintSchema,
  type AgentBlueprint, type BlueprintDetail
} from "../../shared/blueprints.js";
import { catalogRequestId, catalogVersion } from "../../shared/catalog.js";
import { catalogMcpCall, searchQuery, sendJson, type CatalogMcpApi } from "./catalog-mcp-call.js";

const blueprintId = blueprintIdSchema.describe("The published blueprint ID, such as bp_starter-list-with-side-panel.");
const handoff = "Before you hand off, call list_blueprint_checks for your screen (blueprintId, route, repository): if the latest check has returned set, a reviewer sent it back, so address returned.note and call check_blueprint again.";
const authoring = "Authoring tool for people who own blueprints (reviewer role); agents building a screen must never call it to make their own check pass.";
const retry = "Reuse requestId (and the same expectedVersion) when retrying. expectedVersion is the blueprint's version from get_blueprint or a previous authoring call; when omitted, the current version is read first. A version_conflict means someone else changed it: re-read and decide again.";
const requestId = catalogRequestId.describe("A new UUID for this change; reuse it only to retry the same change.");
const expectedVersion = catalogVersion.optional().describe("The blueprint version you last read (get_blueprint returns it). Omit to use the current version.");
const flow = "Start with select_blueprint before designing a new screen or grading an existing one. Read the published blueprint that fits the user's task and the layout and interactions it needs, then use check_blueprint to grade the rendered screen. When asked for a grade, report it in the grading format check_blueprint describes.";
/** How agents present a grade of a screen against its blueprint and design rules (also in build-with-blueprints' SKILL.md). */
const gradingReport = "When the user asks for a grade, return a short review organized by what each rule applies to, from the actual evidence and the applicable blueprint and design rules. " +
  "1) Review boundary: in one or two sentences name the screen and the part graded, how it sits in the larger UI, and any distinct areas (such as a report tab inside a tabbed page, or a settings editor opened from a table row). " +
  "2) A heading \"[Blueprint name] — Bugspray check\" when a published blueprint was checked with check_blueprint, or \"— Manual review\" for a grade against a documented contract. State the overall result and its basis; mark any material point you could not complete Unverified and say what evidence is missing. Summarize what passed in one or two sentences, then number blueprint-level failures. " +
  "3) A heading \"[Section name] — Pass, Fail or Unverified\" for each relevant section, with numbered findings: **the issue a user experiences** (Applies to …), then bullets: what you observed with a link to the evidence, each proposed change in its own bullet (naming the owner — the app, a shared component or a blueprint — when useful, and saying when a rule is proposed), and one short bullet on how to verify. " +
  "The parentheses only say where the rule applies, in plain labels such as (Applies to all reports), (Applies to all charts), (Applies to charts in reports) or (Applies to settings sections in reports). A passing section gets one numbered entry with a short bullet on what was verified. Report each issue once, at the level that owns the fix (a failure owned by a section or component goes under it), and lead with the issues that most affect users.";

/** Blueprints for agents, over the same HTTP API the Blueprints pages use. */
export function registerBlueprintTools(server: McpServer, api: CatalogMcpApi) {
  const send = (method: string, path: string, body?: unknown) => sendJson(api, method, path, body);

  server.registerTool("select_blueprint", {
    title: "Pick the blueprint for a screen",
    description: `${flow} Pass the screen (route such as /exceptions, repository owner/name, optionally its main file) and purpose, a sentence describing the user's task and its layout or interaction needs. The top three candidates are ranked by wording and prior checks. Judge semantic fit using the published usage guidance, examples, checklist and alternatives. A low score or a page that diverges from a suitable blueprint does not justify a new layout. Before declaring no match, pass includeLibrary: true to inspect every active published blueprint's name and usage guidance.`,
    inputSchema: selectBlueprintSchema, annotations: { readOnlyHint: true }
  }, input => catalogMcpCall(() => send("POST", "/blueprint-selection", input)));

  server.registerTool("get_blueprint", {
    title: "Read a blueprint before building or reviewing",
    description: `${flow} Returns the published revision only (drafts are never shown to agents): name, kind, useWhen, examples to follow and to avoid (imageUrl for uploaded pictures, or a sketch template), the checklist your screen is checked against (method says how: screenshot, phone for a screenshot at most 480px wide, wording for the visible copy you send, interaction for Bugspray probe observations; an optional pass says which check pass a point runs in, otherwise phone points are phone, focus and keyboard probes keyboard, row-opens-record and disabled-when-unavailable micro, no-horizontal-overflow phone and the rest shape; required points must pass before you hand off) and alternatives with when to use them instead. A specific version includes its parent's items, marked inheritedFrom. An archived blueprint answers with the blueprint to use instead.`,
    inputSchema: z.strictObject({ blueprintId }), annotations: { readOnlyHint: true }
  }, ({ blueprintId: id }) => catalogMcpCall(async () => agentView(await send("GET", `/blueprints/${encodeURIComponent(id)}`) as BlueprintDetail)));

  server.registerTool("check_blueprint", {
    title: "Check a finished screen against its blueprint",
    description: `${flow} passes picks the check passes to grade: shape (layout, wording and main-path behavior), phone, keyboard, micro (small interactions), refine (keyboard and micro) or all; omitted runs all. While iterating send ["shape"]; run refine, and phone when the page is used on phones, before merging to the default branch or when asked. settings says where the page is used (desk, phone, wall; omitted means desk and phone): without phone, phone-pass points are not_applicable. Send 1–4 screenshots (base64 PNG, JPEG or WebP, at most 2 MiB each, with the viewport they were taken at; include one at most 480px wide when the phone pass runs), the visible text for wording points, and probe-stamped observations from Bugspray's canonical probe helpers for interaction points (unstamped ones are ignored). Each checklist point carries its pass and comes back pass, fail (with now and shouldBe, and where it shows in which image), unverified (with the missing evidence as reason), deferred (its pass was not requested, named in deferredPass; never graded, even when evidence was sent) or not_applicable (a phone point on a page not used on phones): missing evidence is never a pass, and your own say-so never passes a point. handoffReady is true when every required point in the requested passes passed; shapeReady when every required shape point passed; shipReady when every required point that applies passed, so any deferred point keeps it false. passesRun, settings and deferredPointIds say what this check covered. The check is stored with its screenshots for the blueprint's owners and shows on the blueprint's Screens list; it comes back with returned null (set later if a reviewer sends it back) and movedTo null. ${handoff} ${gradingReport}`,
    inputSchema: submitBlueprintCheckSchema, annotations: { readOnlyHint: false, openWorldHint: true }
  }, input => catalogMcpCall(() => send("POST", "/blueprint-checks", input)));

  server.registerTool("list_blueprint_checks", {
    title: "List checks of a blueprint",
    description: `List a blueprint's checks newest first, optionally for one screen route and repository, each with its revision, counts of pass, fail, unverified, deferred and not_applicable points, passesRun, settings, deferredPointIds, handoffReady, shapeReady and shipReady (before merging to the default branch, a screen whose latest check is not shipReady still needs its deferred passes), outdated (a newer revision was published since, so check again), returned ({ note, by, at } when a reviewer sent the check back to you; null otherwise) and movedTo ({ checkId, blueprint } when a reviewer re-checked the screen against another blueprint: follow that blueprint from now on). ${handoff} Resume with nextCursor.`,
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

  server.registerTool("edit_blueprint", {
    title: "Reword a blueprint or change its checklist and alternatives",
    description: `${authoring} Changes a blueprint's own wording, checklist and alternative links without resending the rest: name, useWhen, points, example captions and alternatives. points are matched by ID (get_blueprint lists them): a known ID changes only the fields you pass (probe or exampleId null clears it); a new ID adds a point at the end and needs text, method and required. removePoints drops points; examples that showed a removed point stay, no longer tied to it. examples rewords captions by example ID (add_blueprint_example adds or swaps pictures). alternatives links other published blueprints as { blueprintId, when } (when says when to use that one instead); a blueprint already linked gets the new when, and removeAlternatives unlinks blueprints by ID. Points, examples and alternatives marked inheritedFrom belong to the parent blueprint: edit them there. It is saved to the blueprint's draft for review in Bugspray; publish: true publishes it right away, so agents see it at once (refused while the draft holds other unpublished edits). Published checks of screens are not re-run; a new revision marks them outdated. Returns the blueprint's new version, its checklist, examples and alternatives. ${retry}`,
    inputSchema: editBlueprintFields.extend({ blueprintId, expectedVersion }), annotations: { readOnlyHint: false, destructiveHint: false }
  }, ({ blueprintId: id, expectedVersion: version, ...input }) => catalogMcpCall(async () =>
    authorView(await send("POST", `/blueprints/${encodeURIComponent(id)}/edits`, { ...input, expectedVersion: version ?? await currentVersion(id) }) as BlueprintDetail)));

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
    description: "Propose a reusable layout only after reviewing the published library and finding no semantic match, including the layout and interactions the task needs. In a review-only task, report the gap unless the user asked for a proposal. Pass the screen, why the closest published blueprints do not fit, and content with name, kind, useWhen, checklist and alternatives. Leave examples empty. A reviewer must publish the suggestion before it can be selected or checked. Reuse requestId when retrying.",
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

/** What an authoring tool returns: the new version, where the blueprint stands and the wording, checklist and examples people and agents will see. */
function authorView(detail: BlueprintDetail) {
  const shown = detail.draft?.content ?? detail.published?.content;
  return {
    id: detail.id, name: shown?.name ?? null, status: detail.status, version: detail.version,
    publishedRevision: detail.published?.sequence ?? null, hasDraft: !!detail.draft,
    archivedRedirect: detail.archivedRedirect,
    useWhen: shown?.useWhen ?? null,
    checklist: (shown?.checklist ?? []).map(({ inheritedFrom, ...point }) => ({ ...point, ...(inheritedFrom ? { inheritedFrom } : {}) })),
    alternatives: (shown?.alternatives ?? []).map(({ when, blueprintId, blueprint, inheritedFrom }) =>
      ({ when, blueprintId, name: blueprint?.name ?? null, ...(inheritedFrom ? { inheritedFrom } : {}) })),
    examples: (shown?.examples ?? []).map(({ id, verdict, caption, pointId, imageUrl, inheritedFrom }) =>
      ({ id, verdict, caption, ...(pointId ? { pointId } : {}), imageUrl, ...(inheritedFrom ? { inheritedFrom } : {}) }))
  };
}
