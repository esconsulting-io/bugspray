import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  acornProjectSchema, createDesignRuleSchema, deleteDesignRuleSchema, designRuleIdSchema, restoreRuleRevisionSchema,
  uiReviewProjectKeySchema, updateDesignRuleSchema, updateUiReviewProjectSchema
} from "../../shared/design-rule-sets.js";
import { uiRuleTraceIdSchema } from "../../shared/ui-review.js";
import { catalogMcpCall, searchQuery, sendJson, type CatalogMcpApi } from "./catalog-mcp-call.js";

const ruleSet = z.string().min(1).max(64).describe("Rule set ID or name, such as acorn-ui.");
const ruleShape = "rule is one design rule object: id (<area>/<kebab-slug>), summary (for agents), optional explanation (two to four short plain-English sentences for people reading the Rules page, with no tier jargon: what the rule asks for, why it matters to the user, and one \"for example\"; the page shows summary when it is absent), source (manifest-relative .md#anchor or https GitHub link), priority P0–P3, optional appliesTo {components, surfaces, paths, css, regions, match} (regions are app map conditions such as [{kind: \"drawer\", facts: {saves: \"itself\"}}], set aside when the change has no app map; conditions are OR-ed, so a region narrows a rule only with match \"all\" beside a component; match: \"all\" needs every kind listed to match, such as a component and a surface; surfaces are open lowercase keys named by the project's change detection settings; Acorn uses table, dialog, form, settings, collection, detail), and enforcement with its matching block: lint {tool: eslint|stylelint, rule, introducedIn?: {package, version}} only records which linter rule applies (the rule itself ships in a lint package; introducedIn is the package release that added it, so older installs are reported upgrade_required), probe {id, steps, expect?}, judge {criterion, requiredText, appliesWhen?, requiredImages?, requiredStates?: [{id, state: visible|focused|disabled|present}]} or agent {check}. Any rule may add feedback {title, fixType?, recommended?}: how a failure reads in review_ui's plain-language feedback (title, fix type heading such as Copy or Layout, and the recommended change). Field errors come back per field.";
const instant = "Edits take effect immediately for select_ui_rules and review_ui and append an immutable revision; nothing is committed to GitHub until an admin exports the set.";
const retry = "Reuse requestId when retrying the same change.";
const page = { limit: z.number().int().min(1).max(200).optional(), cursor: z.string().min(1).max(4096).optional() };
const traceId = uiRuleTraceIdSchema.describe("The traceId select_ui_rules or review_ui returned.");
const traceRuleSet = z.string().min(1).max(512).describe("The rule's set key: its rule set ID, or the manifest identity (owner/repo:path) for a rule with no rule set. Only needed when two sets define the same rule ID.");

/** Design rule sets and UI review projects over the same HTTP API the Rules pages use. */
export function registerDesignRuleTools(server: McpServer, api: CatalogMcpApi) {
  const send = (method: string, path: string, body?: unknown) => catalogMcpCall(() => sendJson(api, method, path, body));
  const segment = (value: string) => encodeURIComponent(value);
  const rulePath = (set: string, ruleId: string) => `/design-rule-sets/${segment(set)}/rules/${segment(ruleId)}`;

  server.registerTool("list_ui_review_projects", {
    description: "List the workspace's UI review projects (the project keys select_ui_rules and review_ui take) with their rule sets in precedence order, version and Clef confidence threshold, plus repositories: the repositories (owner/name, lowercased, most recently seen first) whose .bugspray/ui-review.json project link named the project in select_ui_rules or review_ui. source is database once any project is saved, environment while the BUGSPRAY_UI_REVIEW_PROJECTS fallback is in use, or none; environment describes that fallback.",
    inputSchema: z.strictObject({}), annotations: { readOnlyHint: true }
  }, async () => send("GET", "/ui-review/projects"));
  server.registerTool("create_acorn_project", {
    description: `Admin only. Create a UI review project with shared acorn-ui first, an empty project extension set and Acorn detection. Pass key, name and requestId. Optionally specify extension for a name conflict. Save the returned link.content at link.path in the new repository after verifying the key. ${retry}`,
    inputSchema: acornProjectSchema
  }, async input => send("POST", "/ui-review/projects", { ...input, setup: "acorn" }));
  server.registerTool("update_ui_review_project", {
    description: `Edit an existing UI review project by key using its last-read expectedVersion: rename it, replace its ordered ruleSets (IDs or names; the first set wins a duplicated rule ID) set clefMinConfidence (null clears it) or set changeDetection, how describe-ui-change finds components and surfaces: {preset: "acorn"} follows the built-in Acorn preset, {preset: "custom", componentSources: [{packages: ["@acme/ui-*"], tagPrefix: "Acme" | null, namePrefix: "Acme" | null}], surfaces: {table: ["DataTable"], ...}} holds your own, and null clears it. Admins can create Acorn projects with create_acorn_project. Use Settings for custom setup or deletion. Admin role required. ${retry} A version_conflict means re-read with list_ui_review_projects.`,
    inputSchema: updateUiReviewProjectSchema.safeExtend({ key: uiReviewProjectKeySchema })
  }, async ({ key, ...input }) => send("PATCH", `/ui-review/projects/${segment(key)}`, input));

  server.registerTool("get_ui_change_detection", {
    description: "Read how a UI review project detects design-system components and surfaces in changed files, plus the lint packages its rules' introducedIn name. Save the result to a file and pass it to describe-ui-change.mjs --detection <file> (or pipe it with --detection -) so the change you send to select_ui_rules and review_ui uses the project's settings and reports installed lint package versions. detection is null when the project has none configured; the script then falls back to the built-in Acorn preset and warns.",
    inputSchema: z.strictObject({ project: uiReviewProjectKeySchema }), annotations: { readOnlyHint: true }
  }, async ({ project }) => send("GET", `/ui-review/projects/${segment(project)}/change-detection`));
  server.registerTool("list_design_rules", {
    description: "List design rules either for a project (every rule of its sets in precedence order; hiddenBy names the higher-precedence set whose rule with the same ID wins, so hidden rows are not applied) or for one rule set (current rules with a bounded cursor). Use reference for human citations and rule.id for writes. Each rule carries the revisionId that last changed it; pass it as expectedRevisionId when editing.",
    inputSchema: z.strictObject({ project: uiReviewProjectKeySchema.optional(), ruleSet: ruleSet.optional(), ...page })
      .refine(input => Boolean(input.project) !== Boolean(input.ruleSet), "Pass either project or ruleSet."),
    annotations: { readOnlyHint: true }
  }, async ({ project, ruleSet: set, ...cursor }) => project
    ? send("GET", `/ui-review/projects/${segment(project)}/rules`)
    : send("GET", `/design-rule-sets/${segment(set!)}/rules${searchQuery(cursor)}`));
  server.registerTool("get_design_rule", {
    description: "Read by rule ID or numbered reference (such as AC-001). Get the current content, or its exact content as of revisionId (current tells whether that is still the live version). A rule that did not exist at that revision is unavailable (404); the latest is never substituted.",
    inputSchema: z.strictObject({ ruleSet, ruleId: z.union([designRuleIdSchema, z.string().regex(/^[A-Z0-9-]+(?:~\d+)?-\d{3,}$/i).max(100)]), revisionId: z.string().min(1).max(64).optional() }), annotations: { readOnlyHint: true }
  }, async ({ ruleSet: set, ruleId, revisionId }) => send("GET", `${rulePath(set, ruleId)}${searchQuery({ revisionId })}`));
  server.registerTool("create_design_rule", {
    description: `Add a rule to a rule set. ${ruleShape} ${instant} ${retry}`,
    inputSchema: createDesignRuleSchema.safeExtend({ ruleSet })
  }, async ({ ruleSet: set, ...input }) => send("POST", `/design-rule-sets/${segment(set)}/rules`, input));
  server.registerTool("update_design_rule", {
    description: `Replace a rule's content. rule.id must equal ruleId (rename by deleting and creating). Supply the rule's last-read revisionId as expectedRevisionId; a conflict means someone else changed it, so re-read with get_design_rule. ${ruleShape} ${instant} ${retry}`,
    inputSchema: updateDesignRuleSchema.safeExtend({ ruleSet, ruleId: designRuleIdSchema })
  }, async ({ ruleSet: set, ruleId, ...input }) => send("PATCH", rulePath(set, ruleId), input));
  server.registerTool("delete_design_rule", {
    description: `Remove a rule from a rule set using its last-read revisionId as expectedRevisionId. The deletion is a revision too, so restore_rule_revision can bring the rule back. ${instant} ${retry}`,
    inputSchema: deleteDesignRuleSchema.safeExtend({ ruleSet, ruleId: designRuleIdSchema })
  }, async ({ ruleSet: set, ruleId, ...input }) => send("DELETE", rulePath(set, ruleId), input));
  server.registerTool("list_rule_revisions", {
    description: "Read a rule set's immutable revisions newest first, each with its operation (create, update, delete, restore, import), author and per-rule before/after diff. Filter to one ruleId; resume with nextCursor.",
    inputSchema: z.strictObject({ ruleSet, ruleId: designRuleIdSchema.optional(), ...page }), annotations: { readOnlyHint: true }
  }, async ({ ruleSet: set, ...input }) => send("GET", `/design-rule-sets/${segment(set)}/revisions${searchQuery(input)}`));
  server.registerTool("list_ui_rule_traces", {
    description: "List rule traces newest first. A trace records, for one screen, why select_ui_rules recommended or skipped each design rule and what review_ui then found (evidence IDs and verdicts). Filter by screen (exact name), project, or rule (a rule ID, optionally narrowed to one ruleSet set key, and outcome recommended or skipped to find screens where that rule did or did not apply). counts.failed is the number of rules whose latest verdict is fail. facets lists screens and projects with traces. Resume with nextCursor.",
    inputSchema: z.strictObject({
      screen: z.string().trim().min(1).max(200).optional(), project: uiReviewProjectKeySchema.optional(), rule: designRuleIdSchema.optional(), ruleSet: traceRuleSet.optional(),
      outcome: z.enum(["recommended", "skipped"]).optional(), limit: z.number().int().min(1).max(100).optional(), cursor: page.cursor
    }).refine(input => input.rule || (!input.ruleSet && !input.outcome), "ruleSet and outcome narrow the rule filter; pass rule too."),
    annotations: { readOnlyHint: true }
  }, async input => send("GET", `/ui-review/traces${searchQuery(input)}`));
  server.registerTool("get_ui_rule_trace", {
    description: "Read one rule trace: the screen, the change it was selected for (changed files, components, surfaces, detections with file and line), and every rule considered, recommended and explicit first. Each rule is identified by ruleId plus ruleSet and revisionId (the exact revision used) and carries its summary, ruleExplanation (the rule's plain-English explanation as it was when traced, when it has one), explanation (why it was or was not recommended: each appliesTo condition, whether it matched, with evidence), its latest verdict, and a timeline of recommended, evidence, verdict and delegated events. Traces hold IDs, verdicts and short reasons only, never URLs, screenshots or visible text.",
    inputSchema: z.strictObject({ traceId }), annotations: { readOnlyHint: true }
  }, async ({ traceId: id }) => send("GET", `/ui-review/traces/${segment(id)}`));
  server.registerTool("explain_rule_for_trace", {
    description: "Explain why one design rule was or was not recommended for a trace's screen: outcome (recommended, explicit, no_match, or duplicate with hiddenBy naming the earlier rule set that won), a one-sentence summary of that outcome, and every appliesTo condition checked with what matched (file and line) or what was compared on a miss. A rule left for a later check pass carries deferredPass, and its summary ends \"Deferred to the <pass> pass.\" rule carries the rule's summary and, when it has one, ruleExplanation (its plain-English explanation as it was when traced). others lists rows with the same rule ID from other sets. A rule the trace never considered is unavailable (404).",
    inputSchema: z.strictObject({ traceId, ruleId: designRuleIdSchema, ruleSet: traceRuleSet.optional() }), annotations: { readOnlyHint: true }
  }, async ({ traceId: id, ruleId, ruleSet: set }) => send("GET", `/ui-review/traces/${segment(id)}/rules/${segment(ruleId)}${searchQuery({ ruleSet: set })}`));
  server.registerTool("restore_rule_revision", {
    description: `Restore the rules a revision touched to their content as of that revision (only ruleId when given). Restoring appends a new revision and never rewrites history. ${instant} ${retry}`,
    inputSchema: restoreRuleRevisionSchema.safeExtend({ ruleSet, revisionId: z.string().min(1).max(64) })
  }, async ({ ruleSet: set, revisionId, ...input }) => send("POST", `/design-rule-sets/${segment(set)}/revisions/${segment(revisionId)}/restore`, input));
}
