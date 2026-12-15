import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { TenantRole } from "../../shared/types.js";
import { withCatalogServer } from "./catalog-api-self-check.js";
import type { BugsprayBindings } from "./cloudflare-storage.js";
import { agentRule } from "./design-rule-repository-self-check.js";
import { createSqliteCatalogStore } from "./catalog-sqlite.js";
import { createBugsprayMcpServer, type BugsprayMcpServerOptions } from "./mcp.js";
import { jsonRequest } from "./self-check-utils.js";
import { createSqliteD1 } from "./sqlite-d1-self-check.js";
import { createUiRuleTraces } from "./ui-rule-traces.js";
import { createWorkerMcpApiRequest } from "./worker-app.js";

const toolNames = ["list_ui_review_projects", "update_ui_review_project", "list_design_rules", "get_design_rule", "create_design_rule",
  "update_design_rule", "delete_design_rule", "list_rule_revisions", "restore_rule_revision", "list_ui_rule_traces", "get_ui_rule_trace", "explain_rule_for_trace",
  "get_ui_change_detection", "create_acorn_project"];
type Result = { isError?: boolean; structuredContent?: unknown };
type Tool = { name: string; description?: string };
const content = (result: Result) => result.structuredContent as Record<string, any>;

async function withClient(options: BugsprayMcpServerOptions, check: (call: (name: string, args?: Record<string, unknown>) => Promise<Result>, tools: Tool[]) => Promise<void>) {
  const server = createBugsprayMcpServer(options);
  const client = new Client({ name: "design-rule-check", version: "1.0" });
  const [local, remote] = InMemoryTransport.createLinkedPair();
  await server.connect(remote); await client.connect(local);
  try {
    await check(async (name, args = {}) => await client.callTool({ name, arguments: args }) as Result, (await client.listTools()).tools);
  } finally { await client.close(); await server.close(); }
}

/**
 * The tools end to end against a workspace holding rule set `forms-ui` and project `acme.forms` (version 1).
 * `read` fetches the same record through the HTTP API the Rules pages use, for UI/MCP parity.
 */
async function checkTools(call: (name: string, args?: Record<string, unknown>) => Promise<Result>, tools: Tool[], read: (path: string) => Promise<any>) {
  const names = tools.map(tool => tool.name);
  for (const name of toolNames) assert.ok(names.includes(name), `${name} is registered`);
  const described = Object.fromEntries(tools.map(tool => [tool.name, tool.description ?? ""]));
  for (const name of ["create_design_rule", "update_design_rule"]) assert.match(described[name], /optional explanation \(two to four short plain-English sentences/, `${name} documents explanation`);
  for (const name of ["get_ui_rule_trace", "explain_rule_for_trace"]) assert.match(described[name], /ruleExplanation/, `${name} documents ruleExplanation`);
  const projects = content(await call("list_ui_review_projects"));
  assert.equal(projects.source, "database"); assert.equal(projects.projects[0].key, "acme.forms");

  const rule = agentRule("forms/primary-button");
  const input = { ruleSet: "forms-ui", requestId: "mcp-create", rule };
  const created = await call("create_design_rule", input);
  assert.ok(!created.isError, JSON.stringify(created));
  const revisionId = content(created).result.revisionId as string;
  assert.equal(content(await call("create_design_rule", input)).replayed, true, "requestId reuse replays");
  const invalid = await call("create_design_rule", { ruleSet: "forms-ui", requestId: "mcp-invalid", rule: { ...rule, id: "forms/other", enforcement: "lint" } });
  assert.equal(invalid.isError, true); assert.equal(content(invalid).code, "validation"); assert.ok(content(invalid).fieldErrors);
  assert.equal((await read(`/design-rule-sets/forms-ui/rules/${encodeURIComponent(rule.id)}`)).rule.agent.check, rule.agent.check, "MCP edits are visible to the UI API");

  const explanation = "Each group has one main button. People find the next step at a glance. For example, Save is primary and Cancel is not.";
  const updated = await call("update_design_rule", { ruleSet: "forms-ui", ruleId: rule.id, requestId: "mcp-update", expectedRevisionId: revisionId, rule: { ...rule, explanation, agent: { check: "One primary button." } } });
  assert.ok(!updated.isError, JSON.stringify(updated));
  const stale = await call("update_design_rule", { ruleSet: "forms-ui", ruleId: rule.id, requestId: "mcp-stale", expectedRevisionId: revisionId, rule });
  assert.equal(content(stale).code, "version_conflict");
  const old = content(await call("get_design_rule", { ruleSet: "forms-ui", ruleId: rule.id, revisionId }));
  assert.deepEqual([old.rule.agent.check, old.current], [rule.agent.check, false]);
  assert.equal(content(await call("get_design_rule", { ruleSet: "forms-ui", ruleId: rule.id })).rule.agent.check, "One primary button.");
  assert.equal(content(await call("get_design_rule", { ruleSet: "forms-ui", ruleId: rule.id })).rule.explanation, explanation, "the explanation round-trips over MCP");
  assert.equal((await read(`/design-rule-sets/forms-ui/rules/${encodeURIComponent(rule.id)}`)).rule.explanation, explanation, "and reaches the Rules page API");
  assert.equal(old.rule.explanation, undefined, "the earlier revision had none");

  const bySet = content(await call("list_design_rules", { ruleSet: "forms-ui", limit: 10 }));
  assert.deepEqual(bySet.items.map((item: { rule: { id: string } }) => item.rule.id), [rule.id]);
  const byProject = content(await call("list_design_rules", { project: "acme.forms" }));
  assert.equal(byProject.items[0].hiddenBy, null);
  assert.equal((await call("list_design_rules", { project: "acme.forms", ruleSet: "forms-ui" })).isError, true, "exactly one of project or ruleSet");

  const revisions = content(await call("list_rule_revisions", { ruleSet: "forms-ui", ruleId: rule.id, limit: 5 }));
  assert.deepEqual(revisions.items.map((item: { operation: string }) => item.operation), ["update", "create"]);
  const restored = await call("restore_rule_revision", { ruleSet: "forms-ui", revisionId, requestId: "mcp-restore", ruleId: rule.id });
  assert.ok(!restored.isError, JSON.stringify(restored));
  const current = content(await call("get_design_rule", { ruleSet: "forms-ui", ruleId: rule.id }));
  assert.equal(current.rule.agent.check, rule.agent.check);
  const removed = await call("delete_design_rule", { ruleSet: "forms-ui", ruleId: rule.id, requestId: "mcp-delete", expectedRevisionId: current.revisionId });
  assert.ok(!removed.isError, JSON.stringify(removed));
  assert.equal(content(await call("get_design_rule", { ruleSet: "forms-ui", ruleId: rule.id })).status, 404);

  const renamed = await call("update_ui_review_project", { key: "acme.forms", requestId: "mcp-project", expectedVersion: 1, name: "Forms (MCP)", clefMinConfidence: 0.75 });
  assert.ok(!renamed.isError, JSON.stringify(renamed));
  assert.equal(content(await call("update_ui_review_project", { key: "acme.forms", requestId: "mcp-project-stale", expectedVersion: 1, name: "Stale" })).code, "version_conflict");
  assert.equal((await read("/ui-review/projects/acme.forms")).name, "Forms (MCP)");

  assert.ok(Array.isArray(content(await call("list_ui_rule_traces", { project: "acme.forms", limit: 5 })).items));
  assert.equal((await call("list_ui_rule_traces", { outcome: "skipped" })).isError, true, "outcome narrows a rule filter");
  assert.equal(content(await call("get_ui_rule_trace", { traceId: "trc_unknown123" })).status, 404);

  // The feedback and requiredStates extensions survive storage, as select_ui_rules and review_ui need them.
  const copyRule = { ...agentRule("forms/status-matches-save"), enforcement: "judge", agent: undefined,
    feedback: { title: "Keep the status true to the Save button", fixType: "Copy", recommended: "Show “No unsaved changes” only while Save is disabled." },
    judge: { criterion: "The status agrees with the Save button.", requiredText: ["status", "save"], requiredStates: [{ id: "save", state: "disabled" }] } };
  assert.ok(!(await call("create_design_rule", { ruleSet: "forms-ui", requestId: "mcp-copy", rule: copyRule })).isError);
  const storedCopy = (await read(`/design-rule-sets/forms-ui/rules/${encodeURIComponent(copyRule.id)}`)).rule;
  assert.deepEqual([storedCopy.feedback, storedCopy.judge.requiredStates], [copyRule.feedback, copyRule.judge.requiredStates]);

  // Change detection: unconfigured until set through update_ui_review_project, then the custom settings and lint packages.
  const unset = content(await call("get_ui_change_detection", { project: "acme.forms" }));
  assert.deepEqual([unset.detection, unset.lintPackages], [null, []]); assert.match(unset.notices[0], /Acorn preset/);
  const lint = { ...agentRule("forms/tokens"), enforcement: "lint", agent: undefined, lint: { tool: "eslint", rule: "acme/tokens", introducedIn: { package: "@acme/ui-lint", version: "3.1.0" } } };
  assert.ok(!(await call("create_design_rule", { ruleSet: "forms-ui", requestId: "mcp-lint", rule: lint })).isError);
  const custom = { preset: "custom", componentSources: [{ packages: ["@acme/ui"], tagPrefix: null, namePrefix: null }], surfaces: { wizard: ["Stepper"] } };
  assert.ok(!(await call("update_ui_review_project", { key: "acme.forms", requestId: "mcp-detect", expectedVersion: 2, changeDetection: custom })).isError);
  const configured = content(await call("get_ui_change_detection", { project: "acme.forms" }));
  assert.deepEqual(configured, { project: "acme.forms", configured: true, lintPackages: ["@acme/ui-lint"], notices: [],
    detection: { preset: null, componentSources: custom.componentSources, surfaces: custom.surfaces } });
  assert.deepEqual(configured, await read("/ui-review/projects/acme.forms/change-detection"), "MCP and the HTTP API agree");
  assert.equal(content(await call("get_ui_change_detection", { project: "acme.none" })).status, 404);

  const setup = { requestId: "acorn-start", key: "demo.app", name: "Demo" };
  const started = content(await call("create_acorn_project", setup));
  assert.equal(started.extension, "demo-app", JSON.stringify(started));
  assert.equal(started.link.path, ".bugspray/ui-review.json");
  assert.deepEqual(JSON.parse(started.link.content), { version: 1, project: "demo.app" });
  assert.equal(content(await call("create_acorn_project", setup)).replayed, true);
  const loaded = await read("/ui-review/projects/demo.app");
  assert.deepEqual(loaded.ruleSets.map((set: { name: string }) => set.name), ["acorn-ui", "demo-app"]);
  assert.deepEqual(loaded.changeDetection, { preset: "acorn" });
  const add = (set: string, id: string) => call("create_design_rule", { ruleSet: set, requestId: `${set}-${id}`, rule: agentRule(id) });
  await add("demo-app", "demo/details");
  await add("demo-app", "forms/shared");
  await add("acorn-ui", "forms/later");
  const list = content(await call("list_design_rules", { project: "demo.app" }));
  assert.deepEqual(list.items.map((item: { reference: string }) => item.reference), ["AC-002", "AC-001", "DEMO-APP-001", "DEMO-APP-002"]);
  assert.equal(list.items.at(-1).hiddenBy.name, "acorn-ui");
  assert.equal(content(await call("get_design_rule", { ruleSet: "acorn-ui", ruleId: "AC-001" })).rule.id, "forms/shared");
  assert.equal((await call("get_design_rule", { ruleSet: "demo-app", ruleId: "AC-001" })).isError, true);
  const collision = { requestId: "second-start", name: "Another", key: "demo-app" };
  assert.equal(content(await call("create_acorn_project", collision)).code, "extension_conflict");
  assert.equal(content(await call("create_acorn_project", { ...collision, extension: "another" })).extension, "another");
  const second = content(await call("list_design_rules", { project: "demo-app" }));
  assert.deepEqual(second.items.map((item: { reference: string }) => item.reference), ["AC-002", "AC-001"]);
}

const seed = [
  ["/design-rule-sets", { requestId: "seed-core", name: "acorn-ui" }],
  ["/design-rule-sets/acorn-ui/rules", { requestId: "seed-shared", rule: agentRule("forms/shared") }],
  ["/design-rule-sets", { requestId: "seed-set", name: "forms-ui" }],
  ["/ui-review/projects", { requestId: "seed-project", key: "acme.forms", name: "Forms", ruleSets: ["forms-ui"] }]
] as const;

// Local: the stdio/HTTP MCP server against a spawned Express + SQLite server (index.ts wiring).
await withCatalogServer(async base => {
  for (const [route, body] of seed) assert.equal((await fetch(`${base}/api${route}`, jsonRequest("POST", body))).status, 201);
  await withClient({ apiBaseUrl: base, apiToken: "", authenticatedDiscovery: false }, (call, tools) =>
    checkTools(call, tools, async route => (await fetch(`${base}/api${route}`)).json()));
});

// Hosted: MCP tools dispatch in-process through createWorkerMcpApiRequest on D1, with member roles enforced.
const database = new DatabaseSync(":memory:");
database.exec("PRAGMA foreign_keys = ON");
const migrations = path.resolve(import.meta.dirname, "../../../migrations");
for (const file of (await readdir(migrations)).filter(name => name.endsWith(".sql")).sort()) database.exec(await readFile(path.join(migrations, file), "utf8"));
const bindings = {
  DB: createSqliteD1(database), BUGSPRAY_ADMIN_PASSWORD: "design-rule-check-password", BUGSPRAY_DATA_KEY: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
  BUGSPRAY_TENANT_ID: "design-rules", BUGSPRAY_TENANT_NAME: "Design rules check", QA_SUITE_PUBLIC_URL: "https://design-rules.bugspray.example",
  QA_SUITE_TOKEN: "design-rule-check-token-at-least-32-characters"
} as unknown as BugsprayBindings;
const hosted = (role?: TenantRole) => createWorkerMcpApiRequest(bindings, undefined, role, role ? { type: "user", id: `member-${role}`, email: `${role}@example.com`, name: role } : undefined);
const reviewer = hosted("reviewer"), readOnly = hosted("read_only"), admin = hosted("admin");
await assert.rejects(reviewer("/design-rule-sets", jsonRequest("POST", seed[0][1])), /reviewer bugspray role cannot perform POST/);
for (const [route, body] of seed) await admin(route, jsonRequest("POST", body));
await withClient({ apiRequest: readOnly }, async call => {
  assert.ok(!(await call("list_ui_review_projects")).isError);
  const denied = await call("create_design_rule", { ruleSet: "forms-ui", requestId: "read-only", rule: agentRule("forms/denied") });
  assert.equal(denied.isError, true); assert.match(content(denied).error, /read_only bugspray role cannot perform POST/);
});
await withClient({ apiRequest: reviewer }, async call => {
  assert.equal((await call("create_acorn_project", { key: "denied", name: "Denied", requestId: "no" })).isError, true);
  const denied = await call("update_ui_review_project", { key: "acme.forms", requestId: "reviewer-project", expectedVersion: 1, name: "Nope" });
  assert.equal(denied.isError, true, "project changes are admin work");
});
// Rule traces read through the same in-process API for every member, rule IDs with slashes included.
const traceRule = { ruleId: "forms/primary-button", ruleSet: { id: "rs_forms", name: "forms-ui" }, revisionId: "rev_1", source: "rule-set:forms-ui",
  enforcement: "agent" as const, priority: "P2" as const, summary: "One primary button.",
  explanation: { outcome: "no_match" as const, summary: "Not recommended: no appliesTo condition matched (checked component Button).",
    conditions: [{ kind: "component" as const, value: "Button", matched: false, evidence: [], checked: "The change renders Table; not Button." }] } };
const seededTrace = await createUiRuleTraces(createSqliteCatalogStore(database)).create({ project: "acme.forms", origin: "select", screen: { name: "Forms" },
  change: { changedFiles: ["src/Forms.vue"], components: ["Table"] }, considerations: [traceRule] });
await withClient({ apiRequest: readOnly }, async call => {
  assert.deepEqual(content(await call("list_ui_rule_traces", { rule: traceRule.ruleId, outcome: "skipped" })).items.map((item: { id: string }) => item.id), [seededTrace]);
  assert.equal(content(await call("get_ui_rule_trace", { traceId: seededTrace })).screen.name, "Forms");
  const explained = content(await call("explain_rule_for_trace", { traceId: seededTrace, ruleId: traceRule.ruleId, ruleSet: "rs_forms" }));
  assert.deepEqual([explained.rule.key, explained.explanation.conditions[0].checked], ["forms/primary-button@rs_forms", "The change renders Table; not Button."]);
  assert.equal(content(await call("explain_rule_for_trace", { traceId: seededTrace, ruleId: "forms/other-rule" })).status, 404);
});
// Service tokens (no member role) administer, like the mcp scope over HTTP.
await withClient({ apiRequest: hosted() }, (call, tools) => checkTools(call, tools, route => admin(route)));
console.log("design rule MCP tools passed locally and through the hosted in-process API, with roles enforced");
