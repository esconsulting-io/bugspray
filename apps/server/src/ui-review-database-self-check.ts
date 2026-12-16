import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { UI_REVIEW_PROJECT_LINK_PATH, UI_REVIEW_PROJECT_REPOSITORY_LIMIT, type RuleSetRef } from "../../shared/design-rule-sets.js";
import { designRuleManifestSchema, type DesignRule } from "../../shared/design-rules.js";
import { uiReviewEvidenceSchema } from "../../shared/ui-review.js";
import { DatabaseSync } from "node:sqlite";
import { CatalogError } from "./catalog-common.js";
import { createSqliteCatalogStore, initializeCatalog } from "./catalog-sqlite.js";
import type { ProjectRuleSets } from "./design-rule-types.js";
import { createDesignRules } from "./design-rules.js";
import { initializeDesignRules } from "./design-rules-sqlite.js";
import { ENVIRONMENT_FALLBACK_NOTICE, ENVIRONMENT_REPOSITORY_NOTICE, reviewUi, selectUiRules, type UiRuleSource } from "./ui-review.js";
import { createHostedUiReview } from "./ui-review-hosted.js";
import { serveUiReviewMcp } from "./ui-review-self-check-helpers.js";
import { fixtureManifestCommit, fixtureManifestSource, uiReviewFixtureManifest, uiReviewFixtureManifestProjects } from "./ui-review-fixture.js";

/** UI review over workspace rule sets: source resolution, precedence, rule identity, and per-request replacement. */

const core: RuleSetRef = { id: "rs_core", name: "acorn-ui" };
const app: RuleSetRef = { id: "rs_app", name: "webhooks-app" };
const inventoryRule = "workflows/inventory-required-behaviors-first";
const appRule: DesignRule = { id: "webhooks/delivery-log-stays-visible", summary: "Delivery logs stay visible after a retry.", source: "webhooks.md#logs",
  priority: "P2", enforcement: "agent", appliesTo: undefined, agent: { check: "Retry a delivery and confirm its log row is still listed." } };
// The app set also defines the core inventory rule; the core set is listed first, so this copy is hidden.
const shadowRule: DesignRule = { id: inventoryRule, summary: "App copy of the inventory rule.", source: "inventory.md", priority: "P3", enforcement: "agent",
  appliesTo: undefined, agent: { check: "HIDDEN: the app copy must never be selected." } };
const coreRevision = (index: number) => `rev_core_${index % 3 + 1}`;

const project: ProjectRuleSets["project"] = { id: "prj_1", key: "webhooks", name: "Webhooks", clefMinConfidence: 0.8, changeDetection: null, version: 1, author: "user:1",
  createdAt: "2026-11-01T00:00:00.000Z", updatedAt: "2026-11-01T00:00:00.000Z", ruleSets: [{ ...core, position: 0 }, { ...app, position: 1 }], repositories: [] };
const webhooks: ProjectRuleSets = { project, ruleSets: [
  { ...core, owner: "acorn-ui", headRevisionId: "rev_core_3",
    repository: { repository: fixtureManifestSource.repository, repositoryId: fixtureManifestSource.repositoryId, path: fixtureManifestSource.path, branch: "main" },
    rules: uiReviewFixtureManifest.rules.map((rule, index) => ({ rule, revisionId: coreRevision(index) })) },
  { ...app, owner: "webhooks-app", headRevisionId: "rev_app_2", repository: null,
    rules: [{ rule: shadowRule, revisionId: "rev_app_1" }, { rule: appRule, revisionId: "rev_app_2" }] }
] };

// A project whose lint rule needs a newer lint package than the change reports.
const tokensRule: DesignRule = { id: "css/tokens", summary: "Tokens only.", source: "css.md", priority: "P1", appliesTo: undefined, enforcement: "lint",
  lint: { tool: "eslint", rule: "acme/tokens", introducedIn: { package: "@acme/ui-lint", version: "1.4.0" } } };
const spacingRule: DesignRule = { ...tokensRule, id: "css/spacing", lint: { tool: "eslint", rule: "acme/spacing" } };
const lintSet: RuleSetRef = { id: "rs_lint", name: "acme-lint" };
const tokens: ProjectRuleSets = { project: { ...project, id: "prj_2", key: "tokens", ruleSets: [{ ...lintSet, position: 0 }] }, ruleSets: [
  { ...lintSet, owner: "acme-lint", headRevisionId: "rev_lint_1", repository: null,
    rules: [{ rule: tokensRule, revisionId: "rev_lint_1" }, { rule: spacingRule, revisionId: "rev_lint_1" }] }
] };

/** The injected source: what createDesignRules provides, over an in-memory map. */
function fakeRules(projects: ProjectRuleSets[], options: { failRecord?: boolean } = {}): UiRuleSource & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    async countProjects() { calls.push("count"); return projects.length; },
    async listProjects() { calls.push("list"); return projects.map(item => item.project); },
    async recordProjectRepository(key, repository) {
      calls.push(`record:${key}:${repository}`);
      if (options.failRecord) throw new Error("D1 is unavailable.");
    },
    async loadProjectRuleSets(key) {
      calls.push(`load:${key}`);
      const found = projects.find(item => item.project.key === key);
      if (!found) throw new CatalogError(404, "not_found", "UI review project not found.");
      return found;
    }
  };
}

const reads: string[] = [];
const readManifest = async (repository: { id: number; fullName: string }, commit: string, path: string) => {
  reads.push(`${repository.fullName}@${commit}:${path}`);
  return { status: "found" as const, text: JSON.stringify(uiReviewFixtureManifest) };
};
const change = { changedFiles: ["src/views/Webhooks.vue"], components: ["Table", "ConfirmationDialog", "Button"], surfaces: ["table" as const] };
type Rule = { id: string; ruleSet: RuleSetRef | null; revisionId: string | null; source: { url: string | null; revision: string; provenance: string; manifest: string };
  instructions?: { check?: string }; verdict?: string };
type Selection = { project: string; configurationSource: string; notices: string[]; considered: number; skipped: number; tiers: Record<string, Rule[]>;
  ruleSources: { ruleSet: RuleSetRef | null; headRevisionId: string | null; provenance: string; repository: string | null; branch?: string; commit: string | null; rules: number }[] };
type Review = { configurationSource: string; clefMinConfidence: number; notices: string[]; results: Rule[]; delegated: { lint: Rule[]; agent: Rule[] };
  ruleSources: Selection["ruleSources"] };
const allRules = (selection: Selection) => Object.values(selection.tiers).flat();
const expectedRevision = (rule: Rule) => rule.ruleSet?.id === core.id
  ? coreRevision(uiReviewFixtureManifest.rules.findIndex(item => item.id === rule.id))
  : webhooks.ruleSets[1].rules.find(item => item.rule.id === rule.id)!.revisionId;
const assertDatabaseIdentity = (rules: Rule[], label: string) => {
  assert(rules.length, `${label}: expected selected rules`);
  for (const rule of rules) {
    assert(rule.ruleSet, `${label}: ${rule.id} has no ruleSet`);
    assert.equal(rule.revisionId, expectedRevision(rule), `${label}: ${rule.id} revisionId`);
    assert.equal(rule.source.provenance, "database", `${label}: ${rule.id} provenance`);
  }
};

// 1. Source resolution. No database project: the env var is used exactly as before, with a notice.
const environment = () => uiReviewFixtureManifestProjects;
const empty = fakeRules([]);
const fallback = await selectUiRules({ project: "acorn-app", change, manifests: [{ repository: fixtureManifestSource.repository, commit: fixtureManifestCommit }] },
  { rules: empty, environment }, { readManifest });
assert.equal(fallback.configurationSource, "environment");
assert.equal(fallback.notices[0], ENVIRONMENT_FALLBACK_NOTICE);
assert.match(ENVIRONMENT_FALLBACK_NOTICE, /until a UI review project is created in Bugspray Settings/);
assert.deepEqual(empty.calls, ["count"], "no project lookup while the database is empty");
await assert.rejects(selectUiRules({ project: "acorn-app", change }, { rules: empty }), /Create a UI review project and its rule sets in Bugspray Settings/);
// Once a database project exists the env var is ignored entirely: not parsed (an invalid one does not fail) and never searched.
const rules = fakeRules([webhooks, tokens]);
const ignoredEnvironment = () => { throw new Error("The env var must not be read once the database has a project."); };
const fromDatabase = await selectUiRules({ project: "webhooks", change: { ...change, detectionSource: { source: "project", preset: null } } }, { rules, environment: ignoredEnvironment });
assert.equal(fromDatabase.configurationSource, "database");
assert.deepEqual(fromDatabase.notices, []);
// Without project detection settings the agent hears that the Acorn preset detected the change, and why.
for (const detectionSource of [undefined, { source: "default" as const, preset: "acorn" as const, warning: "No --detection file; using the Acorn preset." }]) {
  const defaulted = await selectUiRules({ project: "webhooks", change: { ...change, detectionSource } }, { rules });
  assert.equal(defaulted.notices.length, 1);
  assert.match(defaulted.notices[0], /built-in Acorn preset because no project change detection settings were passed\. Call get_ui_change_detection/);
  if (detectionSource) assert.match(defaulted.notices[0], /describe-ui-change warned: No --detection file/);
}
await assert.rejects(selectUiRules({ project: "acorn-app", change }, { rules, environment }), (error: Error) => {
  assert.equal(error.message, `No UI review project "acorn-app" exists in this workspace. Check "project" in ${UI_REVIEW_PROJECT_LINK_PATH} `
    + "(the repository's project link). Available projects: webhooks, tokens. Call list_ui_review_projects to see them.");
  return true;
}, "an env-only project key is not found once the database is the source");
// The environment branch refuses an unknown key the same way, listing the env keys.
await assert.rejects(selectUiRules({ project: "nope", change }, { rules: empty, environment }), (error: Error) => {
  assert.match(error.message, /No UI review project "nope" exists in this workspace\. Check "project" in \.bugspray\/ui-review\.json/);
  assert.ok(error.message.includes(`Available projects: ${uiReviewFixtureManifestProjects.map(item => item.id).join(", ")}.`), error.message);
  return true;
});

// The project link's repository is recorded on database projects only, and echoed back.
rules.calls.length = 0;
const linked = await selectUiRules({ project: "webhooks", change, repository: "Acme/Webhooks" }, { rules });
assert.equal(linked.repository, "Acme/Webhooks");
assert.deepEqual(rules.calls.filter(call => call.startsWith("record")), ["record:webhooks:Acme/Webhooks"]);
rules.calls.length = 0;
assert.equal((await selectUiRules({ project: "webhooks", change }, { rules })).repository, undefined);
assert.deepEqual(rules.calls.filter(call => call.startsWith("record")), [], "nothing is recorded without repository");
const environmentLinked = await selectUiRules({ project: "acorn-app", change, repository: "acme/web",
  manifests: [{ repository: fixtureManifestSource.repository, commit: fixtureManifestCommit }] }, { rules: empty, environment }, { readManifest });
assert.ok(environmentLinked.notices.includes(ENVIRONMENT_REPOSITORY_NOTICE));
assert.ok(!empty.calls.some(call => call.startsWith("record")), "environment projects record nothing");
// A failure to record is logged and never fails the call.
const failing = fakeRules([webhooks], { failRecord: true });
const logged: unknown[] = [];
const consoleError = console.error;
console.error = (entry: unknown) => { logged.push(entry); };
try {
  const minimal = uiReviewEvidenceSchema.parse({ screen: "Webhooks", scope: "records", viewport: { width: 1280, height: 800 }, observations: [], text: [] });
  assert.equal((await selectUiRules({ project: "webhooks", change, repository: "acme/web" }, { rules: failing })).configurationSource, "database");
  assert.equal((await reviewUi({ project: "webhooks", evidence: minimal, ruleIds: [appRule.id], repository: "acme/web" }, { rules: failing })).repository, "acme/web");
} finally {
  console.error = consoleError;
}
assert.deepEqual(failing.calls.filter(call => call.startsWith("record")), ["record:webhooks:acme/web", "record:webhooks:acme/web"]);
assert.deepEqual(logged.map(entry => {
  const { event, tool, project, repository, error } = entry as { event: string; tool: string; project: string; repository: string; error: { message: string } };
  return [event, tool, project, repository, error.message];
}), [["ui_review_repository_record_failed", "select_ui_rules", "webhooks", "acme/web", "D1 is unavailable."],
  ["ui_review_repository_record_failed", "review_ui", "webhooks", "acme/web", "D1 is unavailable."]]);
// Tools are registered without the env var whenever a rule source exists.
assert.equal(createHostedUiReview({}), undefined);
const hosted = createHostedUiReview({ AI: { async run() {
  return { model: "stub-clef", answers: { applies: { type: "noul", noul: 0.97 }, criterion: { type: "choice", choice: "pass", confidence: 0.9 } } };
} } }, { rules, readManifest });
assert(hosted);

const endpoint = await serveUiReviewMcp(hosted);
const client = new Client({ name: "ui-review-database", version: "1.0.0" });
try {
  await client.connect(new StreamableHTTPClientTransport(endpoint.url));
  const tools = (await client.listTools()).tools.map(tool => tool.name);
  assert(tools.includes("select_ui_rules") && tools.includes("review_ui"));
  const call = async <T>(name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    assert(!result.isError, JSON.stringify(result.content));
    return result.structuredContent as T;
  };
  const callError = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    assert(result.isError, `${name} should fail: ${JSON.stringify(args.manifests)}`);
    return JSON.stringify(result.content);
  };

  // 2 + 3. select_ui_rules from the database: precedence, identity on every rule, set-relative prose links.
  const selection = await call<Selection>("select_ui_rules", { project: "webhooks", change });
  assert.equal(selection.configurationSource, "database");
  assert.equal(selection.considered, uiReviewFixtureManifest.rules.length + 2);
  assertDatabaseIdentity(allRules(selection), "select_ui_rules tiers");
  const agentTier = selection.tiers.agent;
  assert.deepEqual(agentTier.map(rule => [rule.id, rule.ruleSet?.name]), [[inventoryRule, "acorn-ui"], [appRule.id, "webhooks-app"]], "P1 before P2");
  assert.doesNotMatch(String(agentTier.find(rule => rule.id === inventoryRule)?.instructions?.check), /HIDDEN/, "the core set wins the duplicated rule ID");
  assert.deepEqual(selection.ruleSources.map(source => [source.ruleSet?.name, source.headRevisionId, source.provenance, source.repository, source.branch ?? null, source.rules]),
    [["acorn-ui", "rev_core_3", "database", fixtureManifestSource.repository, "main", uiReviewFixtureManifest.rules.length], ["webhooks-app", "rev_app_2", "database", null, null, 2]]);
  const row = allRules(selection).find(rule => rule.id === "workflows/actionable-row-opens-record")!;
  assert.equal(row.source.url, `https://github.com/${fixtureManifestSource.repository}/blob/main/context/product-design/examples/workflows/collection-detail.md#keep-the-path-usable-with-keyboard-and-limited-space`);
  assert.equal(row.source.revision, "main");
  const unbound = agentTier.find(rule => rule.id === appRule.id)!;
  assert.deepEqual([unbound.source.url, unbound.source.revision, unbound.source.manifest], [null, "unbound", "rule-set:webhooks-app"]);
  assert.equal(reads.length, 1, "database projects need no manifests[].commit and read nothing from GitHub");

  // review_ui from the database: results and delegated rules carry identity; clefMinConfidence comes from the project.
  const evidence = uiReviewEvidenceSchema.parse({ screen: "Webhooks", scope: "records", viewport: { width: 1280, height: 800 }, observations: [],
    text: [{ id: "action-label", text: "Delete webhook" }, { id: "confirmation-body", text: "This permanently deletes the webhook." }],
    images: [{ id: "confirmation", contentType: "image/png", base64: "iVBORw0K" }] });
  const review = await call<Review>("review_ui", { project: "webhooks", evidence, change });
  assert.equal(review.configurationSource, "database");
  assert.equal(review.clefMinConfidence, 0.8);
  assertDatabaseIdentity(review.results, "review_ui results");
  assertDatabaseIdentity([...review.delegated.lint, ...review.delegated.agent], "review_ui delegated");
  assert.equal(review.results.find(rule => rule.id === "information-clarity/destructive-action-names-target-and-consequence")?.verdict, "pass");
  assert(!review.delegated.agent.some(rule => rule.instructions?.check?.includes("HIDDEN")));
  const named = await call<Review>("review_ui", { project: "webhooks", evidence, ruleIds: [appRule.id, inventoryRule] });
  assert.deepEqual(named.delegated.agent.map(rule => [rule.id, rule.ruleSet?.name, rule.revisionId]).sort(),
    [[appRule.id, "webhooks-app", "rev_app_2"], [inventoryRule, "acorn-ui", coreRevision(uiReviewFixtureManifest.rules.findIndex(rule => rule.id === inventoryRule))]].sort());

  // Lint rules the installed package cannot report: listed with the upgrade, unverified in review_ui, never delegated as runnable.
  const lintChange = { changedFiles: ["src/App.vue"], lintPackages: [{ name: "@acme/ui-lint", version: "1.0.0", source: "lockfile" }], packageManager: "npm",
    detectionSource: { source: "project", preset: null } };
  const upgradeCommand = "npm install --save-dev @acme/ui-lint@^1.4.0";
  const lintSelection = await call<Selection>("select_ui_rules", { project: "tokens", change: lintChange });
  assert.deepEqual(lintSelection.tiers.lint.map(rule => [rule.id, (rule as { status?: string }).status ?? null]), [["css/spacing", null], ["css/tokens", "upgrade_required"]]);
  assert.deepEqual(lintSelection.notices, ["Upgrade required before linting: css/tokens needs @acme/ui-lint 1.4.0 (installed: 1.0.0). review_ui reports these rules unverified until the package is upgraded."]);
  assert.match((lintSelection as { next?: string }).next ?? "", /^Upgrade the lint packages/);
  for (const request of [{ change: lintChange }, { change: lintChange, ruleIds: ["css/tokens", "css/spacing"] }]) {
    const lintReview = await call<Review>("review_ui", { project: "tokens", evidence, ...request });
    const upgraded = lintReview.results.find(rule => rule.id === "css/tokens") as Rule & { reason: string; upgrade: { command: string } };
    assert.equal(upgraded.verdict, "unverified");
    assert.match(upgraded.reason, /@acme\/ui-lint 1\.0\.0 is installed but 1\.4\.0 or newer is required/);
    assert(upgraded.reason.includes(upgradeCommand)); assert.equal(upgraded.upgrade.command, upgradeCommand);
    assert.deepEqual(lintReview.delegated.lint.map(rule => rule.id), ["css/spacing"], "only runnable lint rules are delegated");
    assert(!lintReview.results.some(rule => rule.verdict === "pass"));
  }

  // 4. A submitted manifest replaces one set for this request (named with ruleSet; repository is optional).
  const experiment = designRuleManifestSchema.parse({ version: 1, owner: "webhooks-app", rules: [{ ...appRule, agent: { check: "Experiment: confirm the retry toast names the webhook." } }] });
  const replaced = await call<Review>("review_ui", { project: "webhooks", evidence, change, manifests: [{ ruleSet: "webhooks-app", content: JSON.stringify(experiment) }] });
  const replacedRule = replaced.delegated.agent.find(rule => rule.id === appRule.id)!;
  assert.deepEqual([replacedRule.ruleSet, replacedRule.revisionId, replacedRule.source.provenance], [app, null, "submitted"]);
  assert.match(String(replacedRule.instructions?.check), /^Experiment:/);
  assertDatabaseIdentity(replaced.results, "core results while the app set is replaced");
  assert.deepEqual(replaced.ruleSources.map(source => [source.ruleSet?.name, source.provenance, source.rules]), [["acorn-ui", "database", uiReviewFixtureManifest.rules.length], ["webhooks-app", "submitted", 1]]);
  assert.match(replaced.notices.join(" "), /Rule set webhooks-app was replaced for this request by submitted rules/);
  // The bound repository names a set too, and a commit alone reads it from GitHub through the existing reader.
  const experimentCommit = "e".repeat(40);
  const readsBefore = reads.length;
  const fromCommit = await call<Selection>("select_ui_rules", { project: "webhooks", change, manifests: [{ repository: fixtureManifestSource.repository, commit: experimentCommit }] });
  const pinnedRow = allRules(fromCommit).find(rule => rule.id === row.id)!;
  assert.deepEqual([pinnedRow.ruleSet, pinnedRow.revisionId, pinnedRow.source.provenance, pinnedRow.source.revision], [core, null, "github", experimentCommit]);
  assert.equal(pinnedRow.source.url, row.source.url!.replace("/blob/main/", `/blob/${experimentCommit}/`));
  assert.deepEqual(fromCommit.ruleSources.map(source => [source.provenance, source.commit]), [["github", experimentCommit], ["database", null]]);
  assert.equal(reads.length, readsBefore + 1, "the commit is read through the GitHub reader");
  assert.equal(reads.at(-1), `${fixtureManifestSource.repository}@${experimentCommit}:${fixtureManifestSource.path}`);

  // Descriptive errors for entries that do not identify exactly one set.
  assert.match(await callError("select_ui_rules", { project: "webhooks", change, manifests: [{ ruleSet: "nope", content: JSON.stringify(experiment) }] }),
    /nope is not a rule set of project webhooks. Rule sets: acorn-ui, webhooks-app/);
  assert.match(await callError("select_ui_rules", { project: "webhooks", change, manifests: [{ repository: "someone/else", commit: fixtureManifestCommit }] }),
    /someone\/else is not bound to a rule set of project webhooks. Bound repositories: esconsulting-io\/agentflow-ui-neutral \(acorn-ui\)/);
  assert.match(await callError("select_ui_rules", { project: "webhooks", change, manifests: [{ ruleSet: "webhooks-app", commit: fixtureManifestCommit }] }),
    /webhooks-app is not bound to a repository, so Bugspray cannot read it at a commit/);
  assert.match(await callError("select_ui_rules", { project: "webhooks", change, manifests: [{ ruleSet: "webhooks-app", repository: "someone/else", content: "{}" }] }),
    /webhooks-app is not bound to a repository, not someone\/else/);
  assert.match(await callError("select_ui_rules", { project: "webhooks", change, manifests: [
    { ruleSet: "acorn-ui", content: JSON.stringify(uiReviewFixtureManifest) }, { repository: fixtureManifestSource.repository, commit: fixtureManifestCommit }] }),
  /Two manifests\[\] entries replace rule set acorn-ui/);
  assert.match(await callError("select_ui_rules", { project: "webhooks", change, manifests: [{ content: "{}" }] }), /Name the rule set \(ruleSet\) or its repository/);
  // The project link's repository: owner/name only, recorded and echoed by review_ui over MCP.
  for (const repository of ["webhooks", "acme/web/extra", "acme web/x"]) {
    assert.match(await callError("select_ui_rules", { project: "webhooks", change, repository }), /Use owner\/name/);
    assert.match(await callError("review_ui", { project: "webhooks", evidence, repository }), /Use owner\/name/);
  }
  rules.calls.length = 0;
  assert.equal((await call<Review & { repository: string }>("review_ui", { project: "webhooks", evidence, ruleIds: [appRule.id], repository: "acme/web" })).repository, "acme/web");
  assert.deepEqual(rules.calls.filter(item => item.startsWith("record")), ["record:webhooks:acme/web"]);
  assert.match(await callError("review_ui", { project: "nope", evidence }), /No UI review project \W+nope\W+ exists in this workspace\. Check \W+project\W+ in \.bugspray\/ui-review\.json .*Available projects: webhooks, tokens\./);
  assert.match(await callError("select_ui_rules", { project: "webhooks", change, manifests: [{ ruleSet: "webhooks-app", content: "{\"version\":2}" }] }),
    /does not match design rule manifest version 1/);
} finally {
  await client.close();
  await endpoint.close();
}

// The real wiring: createDesignRules over in-memory SQLite, read-only as the Worker builds it.
const db = new DatabaseSync(":memory:");
try {
  initializeCatalog(db); initializeDesignRules(db);
  const store = createSqliteCatalogStore(db);
  const context = { principal: "user:admin", canWrite: true, administer: true, baseUrl: "http://localhost" };
  const admin = createDesignRules(store, context);
  const readOnly = createDesignRules(store, { ...context, principal: "service:mcp", canWrite: false, administer: false });
  await admin.createRuleSet({ requestId: "core", name: "acorn-ui", repository: { repository: fixtureManifestSource.repository,
    repositoryId: fixtureManifestSource.repositoryId, path: fixtureManifestSource.path } });
  await admin.importRules("acorn-ui", uiReviewFixtureManifest, { repository: fixtureManifestSource.repository, path: fixtureManifestSource.path, commit: fixtureManifestCommit }, "import");
  await admin.createRuleSet({ requestId: "app", name: "webhooks-app" });
  await admin.createRule("webhooks-app", { requestId: "shadow", rule: shadowRule });
  await admin.createRule("webhooks-app", { requestId: "app-rule", rule: appRule });
  const configuration = { rules: readOnly, environment };
  assert.equal((await selectUiRules({ project: "acorn-app", change, manifests: [{ repository: fixtureManifestSource.repository, commit: fixtureManifestCommit }] },
    configuration, { readManifest })).configurationSource, "environment", "no database project yet: the env var applies");
  await admin.createProject({ requestId: "project", key: "webhooks", name: "Webhooks", ruleSets: ["acorn-ui", "webhooks-app"], clefMinConfidence: 0.8 });
  const real = await selectUiRules({ project: "webhooks", change }, configuration);
  assert.equal(real.configurationSource, "database");
  const stored = new Map<string, string>();
  for (const name of ["acorn-ui", "webhooks-app"]) for (const item of (await readOnly.listRules(name)).items) stored.set(`${name}:${item.rule.id}`, item.revisionId);
  const selected = Object.values(real.tiers).flat();
  for (const rule of selected) assert.match(rule.reference!, rule.ruleSet?.name === "acorn-ui" ? /^AC-\d+$/ : /^WEBHOOKS-APP-\d+$/);
  assert(selected.length);
  for (const rule of selected) assert.equal(rule.revisionId, stored.get(`${rule.ruleSet?.name}:${rule.id}`), `${rule.id} cites its stored revision`);
  assert.equal(real.tiers.agent.find(rule => rule.id === inventoryRule)?.ruleSet?.name, "acorn-ui", "the first set wins in the real store too");
  assert.deepEqual(real.ruleSources.map(source => [source.ruleSet?.name, source.headRevisionId]),
    await Promise.all(["acorn-ui", "webhooks-app"].map(async name => [name, (await readOnly.getRuleSet(name)).headRevisionId])));
  await assert.rejects(selectUiRules({ project: "acorn-app", change }, configuration),
    /No UI review project "acorn-app" exists in this workspace\. Check "project" in \.bugspray\/ui-review\.json .*Available projects: webhooks\./);

  // Repositories recorded by the read-only tools: lowercased, newest first, refreshed on repeat, capped.
  const repositories = async () => (await readOnly.getProject("webhooks")).repositories;
  const pause = () => new Promise(resolve => setTimeout(resolve, 3));
  assert.deepEqual(await repositories(), []);
  await selectUiRules({ project: "webhooks", change }, configuration);
  assert.deepEqual(await repositories(), [], "nothing is recorded without repository");
  await selectUiRules({ project: "webhooks", change, repository: "Acme/Web" }, configuration);
  const first = await repositories();
  assert.deepEqual(first.map(item => item.repository), ["acme/web"]);
  await pause();
  const minimal = uiReviewEvidenceSchema.parse({ screen: "Webhooks", scope: "records", viewport: { width: 1280, height: 800 }, observations: [], text: [] });
  const reviewed = await reviewUi({ project: "webhooks", evidence: minimal, ruleIds: [appRule.id], repository: "acme/billing" }, configuration);
  assert.match(reviewed.feedback.text, /WEBHOOKS-APP-002/);
  const numbered = await reviewUi({ project: "webhooks", evidence: minimal, ruleIds: ["webhooks-app-002", "WEBHOOKS-APP-001"] }, configuration);
  assert.match(numbered.feedback.text, /WEBHOOKS-APP-002/);
  assert.ok(numbered.notices.some(message => message.includes("WEBHOOKS-APP-001")), "hidden references cannot select the Acorn rule");
  assert.deepEqual((await repositories()).map(item => item.repository), ["acme/billing", "acme/web"], "review_ui records too, most recent first");
  await pause();
  await reviewUi({ project: "webhooks", evidence: minimal, ruleIds: [appRule.id], repository: "ACME/web" }, configuration);
  const repeated = await repositories();
  assert.deepEqual(repeated.map(item => item.repository), ["acme/web", "acme/billing"], "a repeat moves the repository first without a duplicate");
  assert.ok(repeated[0].lastSeenAt > first[0].lastSeenAt, "a repeat refreshes lastSeenAt");
  for (let i = 0; i < UI_REVIEW_PROJECT_REPOSITORY_LIMIT + 2; i++) {
    await pause();
    await selectUiRules({ project: "webhooks", change, repository: `acme/app-${String(i).padStart(2, "0")}` }, configuration);
  }
  const capped = await repositories();
  assert.deepEqual(capped.map(item => item.repository),
    Array.from({ length: UI_REVIEW_PROJECT_REPOSITORY_LIMIT }, (_, i) => `acme/app-${String(UI_REVIEW_PROJECT_REPOSITORY_LIMIT + 1 - i).padStart(2, "0")}`));
  assert.equal(Number(db.prepare("SELECT COUNT(*) AS n FROM ui_review_project_repositories").get()?.n), UI_REVIEW_PROJECT_REPOSITORY_LIMIT, "older rows are pruned, not just hidden");
  assert.deepEqual((await readOnly.listProjects())[0].repositories, capped);
  const project = await readOnly.getProject("webhooks");
  await admin.deleteProject("webhooks", { requestId: "delete", expectedVersion: project.version });
  assert.equal(Number(db.prepare("SELECT COUNT(*) AS n FROM ui_review_project_repositories").get()?.n), 0, "deleting the project deletes its repositories");
} finally {
  db.close();
}

console.log("ui review database self-check passed");
