import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  createDesignRuleSchema, deleteDesignRuleSchema, designRuleIdSchema, restoreRuleRevisionSchema,
  uiReviewProjectKeySchema, updateDesignRuleSchema, updateUiReviewProjectSchema
} from "../../shared/design-rule-sets.js";
import { catalogMcpCall } from "./catalog-mcp-call.js";

const ruleSet = z.string().min(1).max(64).describe("Rule set ID or name, such as acorn-ui.");
const ruleShape = "rule is one design rule object: id (<area>/<kebab-slug>), summary, source (manifest-relative .md#anchor or https GitHub link), priority P0–P3, optional appliesTo {components, surfaces, paths, css}, and enforcement with its matching block: lint {tool: eslint|stylelint, rule} only records which linter rule applies (the rule itself ships in a lint package), probe {id, steps, expect?}, judge {criterion, requiredText, appliesWhen?, requiredImages?} or agent {check}. Field errors come back per field.";
const instant = "Edits take effect immediately for select_ui_rules and review_ui and append an immutable revision; nothing is committed to GitHub until an admin exports the set.";
const retry = "Reuse requestId when retrying the same change.";
const page = { limit: z.number().int().min(1).max(200).optional(), cursor: z.string().min(1).max(4096).optional() };

/** Design rule sets and UI review projects over the same HTTP API the Rules pages use. */
export function registerDesignRuleTools(server: McpServer, api: (path: string, init?: RequestInit) => Promise<unknown>) {
  const send = (method: string, path: string, body?: unknown) => catalogMcpCall(() => api(path, body === undefined ? { method } : { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }));
  const segment = (value: string) => encodeURIComponent(value);
  const rulePath = (set: string, ruleId: string) => `/design-rule-sets/${segment(set)}/rules/${segment(ruleId)}`;
  const search = (input: Record<string, unknown>) => {
    const query = new URLSearchParams(Object.entries(input).filter(([, value]) => value !== undefined).map(([key, value]) => [key, String(value)])).toString();
    return query ? `?${query}` : "";
  };

  server.registerTool("list_ui_review_projects", {
    description: "List the workspace's UI review projects (the project keys select_ui_rules and review_ui take) with their rule sets in precedence order, version and Clef confidence threshold, plus repositories: the repositories (owner/name, lowercased, most recently seen first) whose .bugspray/ui-review.json project link named the project in select_ui_rules or review_ui. source is database once any project is saved, environment while the BUGSPRAY_UI_REVIEW_PROJECTS fallback is in use, or none; environment describes that fallback.",
    inputSchema: z.strictObject({}), annotations: { readOnlyHint: true }
  }, async () => send("GET", "/ui-review/projects"));
  server.registerTool("update_ui_review_project", {
    description: `Edit an existing UI review project by key using its last-read expectedVersion: rename it, replace its ordered ruleSets (IDs or names; the first set wins a duplicated rule ID) or set clefMinConfidence (null clears it). Projects are created and deleted by admins in the Bugspray UI. Admin role required. ${retry} A version_conflict means re-read with list_ui_review_projects.`,
    inputSchema: updateUiReviewProjectSchema.safeExtend({ key: uiReviewProjectKeySchema })
  }, async ({ key, ...input }) => send("PATCH", `/ui-review/projects/${segment(key)}`, input));

  server.registerTool("list_design_rules", {
    description: "List design rules either for a project (every rule of its sets in precedence order; hiddenBy names the higher-precedence set whose rule with the same ID wins, so hidden rows are not applied) or for one rule set (current rules with a bounded cursor). Each rule carries the revisionId that last changed it; pass it as expectedRevisionId when editing.",
    inputSchema: z.strictObject({ project: uiReviewProjectKeySchema.optional(), ruleSet: ruleSet.optional(), ...page })
      .refine(input => Boolean(input.project) !== Boolean(input.ruleSet), "Pass either project or ruleSet."),
    annotations: { readOnlyHint: true }
  }, async ({ project, ruleSet: set, ...cursor }) => project
    ? send("GET", `/ui-review/projects/${segment(project)}/rules`)
    : send("GET", `/design-rule-sets/${segment(set!)}/rules${search(cursor)}`));
  server.registerTool("get_design_rule", {
    description: "Read one rule's current content, or its exact content as of revisionId (current tells whether that is still the live version). A rule that did not exist at that revision is unavailable (404); the latest is never substituted.",
    inputSchema: z.strictObject({ ruleSet, ruleId: designRuleIdSchema, revisionId: z.string().min(1).max(64).optional() }), annotations: { readOnlyHint: true }
  }, async ({ ruleSet: set, ruleId, revisionId }) => send("GET", `${rulePath(set, ruleId)}${search({ revisionId })}`));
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
  }, async ({ ruleSet: set, ...input }) => send("GET", `/design-rule-sets/${segment(set)}/revisions${search(input)}`));
  server.registerTool("restore_rule_revision", {
    description: `Restore the rules a revision touched to their content as of that revision (only ruleId when given). Restoring appends a new revision and never rewrites history. ${instant} ${retry}`,
    inputSchema: restoreRuleRevisionSchema.safeExtend({ ruleSet, revisionId: z.string().min(1).max(64) })
  }, async ({ ruleSet: set, revisionId, ...input }) => send("POST", `/design-rule-sets/${segment(set)}/revisions/${segment(revisionId)}/restore`, input));
}
