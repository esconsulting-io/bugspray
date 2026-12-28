import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import express from "express";
import { canonicalProbes, maxRulesPerSet, type DesignRule } from "../../shared/design-rules.js";
import { selectUiRulesInputSchema, uiReviewInputSchema } from "../../shared/ui-review.js";
import { ruleRevisionPath, type RuleTraceExplanation, type TraceRule, type UiRuleTrace, type UiRuleTraceList } from "../../shared/ui-rule-traces.js";
import { createSqliteCatalogStore, initializeCatalog } from "./catalog-sqlite.js";
import { registerDesignRuleRoutes } from "./design-rule-routes.js";
import { createDesignRules } from "./design-rules.js";
import { initializeDesignRules } from "./design-rules-sqlite.js";
import { listenSelfCheckApp } from "./mcp-gateway-self-check-helpers.js";
import { createHostedUiReview } from "./ui-review-hosted.js";
import { fixtureManifestCommit, fixtureManifestSource, uiReviewFixtureManifest } from "./ui-review-fixture.js";
import type { RuleConsideration } from "./design-rule-selection.js";
import { createUiRuleTraces } from "./ui-rule-traces.js";

/** Rule traces over real SQLite: select creates, review appends, list/get/explain read back, nothing private is stored. */

const db = new DatabaseSync(":memory:");
db.exec("PRAGMA foreign_keys = ON");
initializeCatalog(db); initializeDesignRules(db); initializeDesignRules(db);
const store = createSqliteCatalogStore(db);
const admin = createDesignRules(store, { principal: "user:admin", canWrite: true, administer: true, baseUrl: "https://bugspray.example" });
const readOnly = createDesignRules(store, { principal: "service:mcp", canWrite: false, administer: false, baseUrl: "https://bugspray.example" });

const rowRule = "workflows/actionable-row-opens-record", destructiveRule = "workflows/irreversible-action-requires-confirmation";
const judgeRule = "information-clarity/destructive-action-names-target-and-consequence", focusRule = "composition/dismissal-returns-focus-to-opener";
const inventory = "workflows/inventory-required-behaviors-first", appRule = "webhooks/delivery-log-stays-visible";
const agent = (id: string, check: string): DesignRule => ({ id, summary: `${id} summary.`, source: "app.md#rules", priority: "P2", enforcement: "agent", appliesTo: undefined, agent: { check } });

await admin.createRuleSet({ requestId: "core-set", name: "acorn-ui", repository: { repository: fixtureManifestSource.repository,
  repositoryId: fixtureManifestSource.repositoryId, path: fixtureManifestSource.path } });
await admin.importRules("acorn-ui", uiReviewFixtureManifest, { repository: fixtureManifestSource.repository, path: fixtureManifestSource.path, commit: fixtureManifestCommit }, "import");
await admin.createRuleSet({ requestId: "app-set", name: "webhooks-app" });
// Longer than the 500 characters other trace text keeps, so the trace must hold it whole.
const appExplanation = `A delivery you retry stays in the log. ${"People rely on the log to see every attempt. ".repeat(11)}For example, retrying one at http://localhost:5173/webhooks keeps its row.`;
for (const rule of [agent(inventory, "App copy, hidden by acorn-ui."), { ...agent(appRule, "Retry a delivery; its log row stays listed."), explanation: appExplanation }]) {
  await admin.createRule("webhooks-app", { requestId: `app-${rule.id}`, rule });
}
for (const [key, ruleSets] of [["webhooks", ["acorn-ui", "webhooks-app"]], ["billing", ["webhooks-app"]]] as const) {
  await admin.createProject({ requestId: `project-${key}`, key, name: key, ruleSets: [...ruleSets], clefMinConfidence: 0.8 });
}
const core = await readOnly.getRuleSet("acorn-ui"), app = await readOnly.getRuleSet("webhooks-app");
const revisionOf = async (set: string, ruleId: string) => (await readOnly.getRule(set, ruleId)).revisionId;

let tick = 0;
const traces = createUiRuleTraces(store, { principal: "service:mcp", now: () => new Date(Date.UTC(2026, 10, 18, 12, 0, tick++)).toISOString() });
let clef = { choice: "fail", confidence: 0.91 };
const invoked: string[] = [];
const review = createHostedUiReview({ AI: { async run(_model, body) {
  invoked.push(body.state);
  return { model: "stub-clef", answers: { applies: { type: "noul", noul: 0.97 },
    criterion: { type: "choice", choice: clef.choice, confidence: clef.confidence, probabilities: { pass: 0.05, fail: 0.91, unverified: 0.04 } } } };
} } }, { rules: readOnly, traces })!;

// select_ui_rules: a trace per call, with the screen, the change and every rule considered.
const kb = "src/views/Webhooks.vue";
const change = {
  changedFiles: [kb], components: ["Button", "ConfirmationDialog"], surfaces: ["dialog" as const],
  screen: { name: "Webhooks http://127.0.0.1:5173/webhooks", file: kb },
  detections: [
    { kind: "component" as const, name: "Button", file: kb, line: 42, match: "<AcornButton href=\"http://localhost:5173/delete\">" },
    { kind: "surface" as const, name: "dialog", via: "ConfirmationDialog", file: kb, line: 50, match: "<AcornConfirmationDialog>" }]
};
const selection = await review.select(selectUiRulesInputSchema.parse({ project: "webhooks", change })) as { traceId: string; next: string; considered: number };
assert.match(selection.traceId, /^trc_[A-Za-z0-9]{32}$/);
assert.match(selection.next, new RegExp(`traceId ${selection.traceId}`));
const selected = await traces.get(selection.traceId);
const rule = (trace: UiRuleTrace, id: string, set = core.id) => trace.rules.find(item => item.ruleId === id && (item.ruleSet?.id ?? item.source) === set)!;
assert.deepEqual([selected.project, selected.origin, selected.screen], ["webhooks", "select", { name: "Webhooks [url]", file: kb }]);
assert.deepEqual(selected.counts, { considered: uiReviewFixtureManifest.rules.length + 2, recommended: 6, failed: 0 });
assert.equal(selected.counts.considered, selection.considered);
assert.deepEqual(selected.change.detections?.[0].match, "<AcornButton href=\"[url]\">");
assert.deepEqual(selected.rules.slice(0, 6).map(item => item.explanation.outcome), Array(6).fill("recommended"), "recommended first");
assert.deepEqual(new Set(selected.rules.slice(6).map(item => item.explanation.outcome)), new Set(["no_match", "duplicate"]));

// The rule's own plain-English explanation is kept beside its summary (URLs redacted); a rule without one has none.
assert.ok(appExplanation.length > 500 && appExplanation.length <= 1000);
assert.equal(rule(selected, appRule, app.id).ruleExplanation, appExplanation.replace("http://localhost:5173/webhooks", "[url]"));
assert.equal(rule(selected, appRule, app.id).summary, `${appRule} summary.`);
assert.ok(!("ruleExplanation" in rule(selected, inventory, app.id)), "no explanation, no field: pages fall back to the summary");
const explainedApp = await traces.explain(selection.traceId, appRule, app.id);
assert.equal(explainedApp.rule.ruleExplanation, rule(selected, appRule, app.id).ruleExplanation);
assert.equal(explainedApp.explanation.outcome, "recommended", "explanation stays the selection reasoning");

// Identity: rule ID plus the rule set revision it was read at; the deep link names that exact revision.
const destructive = rule(selected, destructiveRule);
assert.deepEqual([destructive.ruleSet, destructive.revisionId, destructive.key], [{ id: core.id, name: "acorn-ui" }, await revisionOf("acorn-ui", destructiveRule), `${destructiveRule}@${core.id}`]);
const link = new URL(ruleRevisionPath("webhooks", destructive)!, "https://bugspray.example");
assert.deepEqual(Object.fromEntries(link.searchParams), { project: "webhooks", set: core.id, rule: destructiveRule, revision: destructive.revisionId });
assert.equal((await readOnly.getRule(core.id, destructiveRule, destructive.revisionId!)).rule.id, destructiveRule, "the link resolves to a stored revision");
// Match evidence cites the detection's file and line; a miss lists what was compared.
assert.deepEqual(destructive.explanation.conditions.find(condition => condition.value === "Button")!.evidence,
  [{ text: "component Button, Webhooks.vue:42, <AcornButton href=\"[url]\">", file: kb, line: 42 }]);
assert.deepEqual(destructive.timeline.map(event => event.kind), ["recommended"]);
const row = rule(selected, rowRule);
assert.equal(row.explanation.outcome, "no_match");
assert.deepEqual(row.explanation.conditions.map(condition => [condition.value, condition.matched, condition.checked]), [
  ["Table", false, "The change renders Button, ConfirmationDialog; not Table."], ["DataTable", false, "The change renders Button, ConfirmationDialog; not DataTable."],
  ["table", false, "The change's surfaces are dialog; not table."], ["collection", false, "The change's surfaces are dialog; not collection."]]);
assert.deepEqual(row.timeline, []);
// A duplicate ID in a later set keeps its own row, hidden by the earlier set's revision.
const hidden = rule(selected, inventory, app.id);
assert.match(rule(selected, inventory).reference!, /^AC-\d+$/);
assert.notEqual(hidden.reference, rule(selected, inventory).reference);
assert.deepEqual([hidden.explanation.outcome, hidden.explanation.hiddenBy], ["duplicate", { ruleSet: { id: core.id, name: "acorn-ui" }, revisionId: await revisionOf("acorn-ui", inventory) }]);
assert.equal(rule(selected, inventory).explanation.outcome, "recommended");

// review_ui with traceId appends evidence IDs (stamped or hand-written) and verdicts, including Clef's decision.
const sentinel = "VISIBLE-SENTINEL-7f3a", image = "iVBORw0KGgoSENTINELPAYLOADQUJD";
const stamp = (id: string) => ({ id, version: canonicalProbes[id as keyof typeof canonicalProbes].version, facts: { note: `${sentinel} http://localhost:5173` } });
const evidence = (stampTarget: boolean) => ({ screen: "Webhooks http://localhost:5173/webhooks", scope: "records", viewport: { width: 1280, height: 800 },
  observations: [
    { id: "destructive-opens-confirmation.confirm-dialog", action: "Click Delete", target: "dialog", state: "visible", before: false, after: true, probe: stamp("destructive-opens-confirmation") },
    { id: "destructive-opens-confirmation.target-record", action: "Click Delete", target: "row", state: "present", before: true, after: true, ...(stampTarget ? { probe: stamp("destructive-opens-confirmation") } : {}) },
    { id: "dismiss-returns-focus.launcher", action: "Press Escape", target: "launcher", state: "focused", before: false, after: true, probe: stamp("dismiss-returns-focus") }],
  text: [{ id: "action-label", text: `Delete webhook ${sentinel}` }, { id: "confirmation-body", text: `Permanently deletes ${sentinel} at http://127.0.0.1:5173` }],
  images: [{ id: "confirmation", contentType: "image/png", base64: image }] });
type Review = { traceId: string; results: { id: string; verdict: string }[] };
const reviewed = await review.review(uiReviewInputSchema.parse({ project: "webhooks", traceId: selection.traceId, change, evidence: evidence(false) })) as Review;
assert.equal(reviewed.traceId, selection.traceId);
assert(invoked.at(-1)?.includes(sentinel), "Clef still receives the visible text");
let trace = await traces.get(selection.traceId);
assert.deepEqual([rule(trace, destructiveRule).verdict, rule(trace, judgeRule).verdict, rule(trace, focusRule).verdict], ["unverified", "fail", "pass"]);
assert.equal(trace.counts.failed, 1);
const [, probeEvidence] = rule(trace, destructiveRule).timeline;
assert.deepEqual(probeEvidence, { kind: "evidence", at: probeEvidence.at, revisionId: destructive.revisionId, text: [], images: [], observations: [
  { id: "destructive-opens-confirmation.confirm-dialog", stamped: true, probe: { id: "destructive-opens-confirmation", version: 1 } },
  { id: "destructive-opens-confirmation.target-record", stamped: false }] });
const judged = rule(trace, judgeRule).timeline;
assert.deepEqual(judged.map(event => event.kind), ["recommended", "evidence", "verdict"]);
assert.deepEqual(judged[1], { kind: "evidence", at: judged[1].at, revisionId: rule(trace, judgeRule).revisionId, observations: [], text: ["action-label", "confirmation-body"], images: ["confirmation"] });
assert.deepEqual(judged[2], { kind: "verdict", at: judged[2].at, revisionId: rule(trace, judgeRule).revisionId, verdict: "fail",
  judge: { choice: "fail", confidence: 0.91, threshold: 0.8, applies: 0.97, model: "stub-clef" } });
assert.deepEqual(rule(trace, "composition/native-link-and-button-semantics").timeline.map(event => event.kind), ["recommended", "delegated"]);
assert.deepEqual(rule(trace, appRule, app.id).timeline.at(-1), { kind: "delegated", at: judged[2].at, tier: "agent" });

// A second review on the same trace: failed_count follows the latest verdicts, events keep their order, and a rule
// edited in between is graded at its new revision while the trace row keeps the one it was selected at.
const current = await readOnly.getRule("acorn-ui", destructiveRule);
await admin.updateRule("acorn-ui", destructiveRule, { requestId: "edit-destructive", expectedRevisionId: current.revisionId, rule: { ...current.rule, summary: "Edited between select and review." } });
const edited = await revisionOf("acorn-ui", destructiveRule);
clef = { choice: "pass", confidence: 0.6 };
await review.review(uiReviewInputSchema.parse({ project: "webhooks", traceId: selection.traceId, change, evidence: evidence(true) }));
trace = await traces.get(selection.traceId);
assert.equal(trace.counts.failed, 0, "recomputed, not accumulated");
assert.equal(db.prepare("SELECT failed_count FROM ui_rule_traces WHERE id = ?").get(selection.traceId)?.failed_count, 0);
const again = rule(trace, judgeRule);
assert.deepEqual(again.timeline.map(event => event.kind), ["recommended", "evidence", "verdict", "evidence", "verdict"]);
assert.deepEqual(again.timeline.at(-1), { kind: "verdict", at: again.timeline.at(-1)!.at, revisionId: again.revisionId, verdict: "unverified",
  reason: "Clef confidence 0.60 is below the 0.80 threshold, so this is not a pass or a change request. Its pass probability was 0.05.", judge: { choice: "pass", confidence: 0.6, threshold: 0.8, applies: 0.97, model: "stub-clef" } });
const regraded = rule(trace, destructiveRule);
assert.deepEqual([regraded.verdict, regraded.revisionId], ["pass", destructive.revisionId]);
assert.deepEqual(regraded.timeline.filter(event => event.kind !== "recommended").map(event => "revisionId" in event ? event.revisionId : null),
  [destructive.revisionId, destructive.revisionId, edited, edited]);
const sequences = db.prepare("SELECT sequence FROM ui_rule_trace_events WHERE trace_id = ? ORDER BY sequence").all(selection.traceId).map(item => Number(item.sequence));
assert.deepEqual(sequences, sequences.map((_, index) => index + 1), "one sequence per trace, gap-free");

// ruleIds naming a rule the trace skipped: the row becomes explicit, keeping the conditions checked against the change.
await review.review(uiReviewInputSchema.parse({ project: "webhooks", traceId: selection.traceId, change, ruleIds: [rowRule], evidence: evidence(true) }));
trace = await traces.get(selection.traceId);
const explicit = rule(trace, rowRule);
assert.deepEqual([explicit.explanation.outcome, explicit.verdict, explicit.explanation.conditions.length], ["explicit", "unverified", 4]);
assert.deepEqual(explicit.timeline.map(event => event.kind), ["recommended", "evidence", "verdict"]);
assert.deepEqual((explicit.timeline[1] as { missing?: string[] }).missing, canonicalProbes["row-opens-record"].expect.map(item => `row-opens-record.${item.observation}`));
assert.equal(trace.counts.recommended, 7);

// review_ui without traceId starts its own trace (origin review, screen from the evidence).
const own = await review.review(uiReviewInputSchema.parse({ project: "webhooks", ruleIds: [judgeRule], evidence: evidence(true) })) as Review;
assert.notEqual(own.traceId, selection.traceId);
const reviewTrace = await traces.get(own.traceId);
assert.deepEqual([reviewTrace.origin, reviewTrace.screen, reviewTrace.rules.map(item => [item.ruleId, item.explanation.outcome])],
  ["review", { name: "Webhooks [url]" }, [[judgeRule, "explicit"]]]);
assert.deepEqual(reviewTrace.rules[0].timeline.map(event => event.kind), ["recommended", "evidence", "verdict"]);

// Unknown, cross-project and untraced traceIds fail explicitly.
await assert.rejects(review.review(uiReviewInputSchema.parse({ project: "webhooks", traceId: "trc_doesnotexist", change, evidence: evidence(true) })), /No rule trace trc_doesnotexist exists/);
await assert.rejects(review.review(uiReviewInputSchema.parse({ project: "billing", traceId: selection.traceId, change, evidence: evidence(true) })),
  /belongs to project webhooks, not billing/);
await assert.rejects(createHostedUiReview({}, { rules: readOnly })!.review(uiReviewInputSchema.parse({ project: "webhooks", traceId: selection.traceId, change, evidence: evidence(true) })),
  /does not record rule traces/);
const billing = await review.select(selectUiRulesInputSchema.parse({ project: "billing", change: { changedFiles: ["src/Invoices.vue"], screen: { name: "Invoices" } } })) as { traceId: string };

// Privacy: no URL, localhost address, visible text, probe fact or image payload in any stored row.
for (const table of ["ui_rule_traces", "ui_rule_trace_rules", "ui_rule_trace_events"]) {
  const rows = JSON.stringify(db.prepare(`SELECT * FROM ${table}`).all());
  for (const secret of ["127.0.0.1", "localhost", "http://", sentinel, image, "SENTINELPAYLOAD", "probabilities"]) assert(!rows.includes(secret), `${table} stores ${secret}`);
}

// Stored verdict reasons are redacted and capped at 240 characters, whatever review_ui reports.
const [graded] = (await traces.get(billing.traceId)).rules;
await traces.appendReview(billing.traceId, [{ verdict: "unverified", consideration: { ...graded, explanation: graded.explanation },
  events: [{ kind: "verdict", revisionId: graded.revisionId, verdict: "unverified", reason: `See http://localhost:5173/x ${"long ".repeat(100)}` }] }]);
const reason = (await traces.get(billing.traceId)).rules[0].timeline.at(-1) as { reason: string };
assert(reason.reason.length <= 240 && reason.reason.startsWith("See [url] "), reason.reason);

// list: newest first, filters, facets and cursor pagination.
const ids = (list: UiRuleTraceList) => list.items.map(item => item.id);
const all = await traces.list({});
assert.deepEqual(ids(all), [billing.traceId, own.traceId, selection.traceId]);
assert.deepEqual(all.facets, { screens: ["Invoices", "Webhooks [url]"], projects: ["billing", "webhooks"] });
assert.deepEqual(ids(await traces.list({ screen: "Invoices" })), [billing.traceId]);
assert.deepEqual(ids(await traces.list({ project: "webhooks" })), [own.traceId, selection.traceId]);
assert.deepEqual(ids(await traces.list({ rule: appRule })), [billing.traceId, selection.traceId]);
assert.deepEqual(ids(await traces.list({ rule: inventory, ruleSet: app.id })), [billing.traceId, selection.traceId]);
assert.deepEqual(ids(await traces.list({ rule: inventory, ruleSet: app.id, outcome: "skipped" })), [selection.traceId]);
assert.deepEqual(ids(await traces.list({ rule: judgeRule, outcome: "recommended" })), [own.traceId, selection.traceId]);
assert.deepEqual(ids(await traces.list({ rule: "layout/no-workspace-horizontal-overflow", outcome: "recommended" })), []);
const pages: string[] = [];
for (let cursor: string | undefined, page = 0; page < 5; page++) {
  const list = await traces.list({ limit: "1", ...(cursor ? { cursor } : {}) });
  pages.push(...ids(list));
  if (!list.nextCursor) break;
  cursor = list.nextCursor;
}
assert.deepEqual(pages, ids(all));
await assert.rejects(traces.list({ outcome: "skipped" }), /pass rule too/);
await assert.rejects(traces.list({ limit: "101" }), (error: { status?: number }) => error.status === 400);
await assert.rejects(traces.list({ cursor: "bm9wZQ" }), (error: { code?: string }) => error.code === "invalid_cursor");
await assert.rejects(traces.get("trc_missing1"), (error: { status?: number }) => error.status === 404);

// The HTTP routes every host registers.
const api = express();
api.use(express.json());
registerDesignRuleRoutes(api, store, { baseUrl: "https://bugspray.example" });
const { server, baseUrl } = await listenSelfCheckApp(api);
try {
  const get = async <T>(path: string, status = 200) => {
    const response = await fetch(`${baseUrl}/api/ui-review/traces${path}`);
    assert.equal(response.status, status, path);
    return await response.json() as T;
  };
  const explain = (ruleId: string, query = "") => `/${selection.traceId}/rules/${encodeURIComponent(ruleId)}${query}`;
  assert.deepEqual(ids(await get<UiRuleTraceList>("?project=webhooks&limit=1")), [own.traceId]);
  assert.equal((await get<UiRuleTrace>(`/${selection.traceId}`)).rules.length, trace.rules.length);
  const winner = await get<RuleTraceExplanation>(explain(inventory));
  assert.deepEqual([winner.rule.key, winner.explanation.outcome, winner.others], [`${inventory}@${core.id}`, "recommended", [{ key: `${inventory}@${app.id}`, ruleSet: { id: app.id, name: "webhooks-app" }, outcome: "duplicate" }]]);
  const duplicate = await get<RuleTraceExplanation>(explain(inventory, `?ruleSet=${app.id}`));
  assert.deepEqual(duplicate.explanation.hiddenBy, { ruleSet: { id: core.id, name: "acorn-ui" }, revisionId: await revisionOf("acorn-ui", inventory) });
  assert.equal(duplicate.screen?.name, "Webhooks [url]");
  const miss = await get<RuleTraceExplanation>(`/${own.traceId}/rules/${encodeURIComponent(rowRule)}`, 404);
  assert.match(JSON.stringify(miss), /is not in this trace/);
  assert.deepEqual((await get<TraceRule & { explanation: unknown }>(explain(rowRule))).explanation, rule(trace, rowRule).explanation);
  await get(explain(inventory, "?revisionId=x"), 400);
  await get("?bogus=1", 400);
  await get("?limit=0", 400);
  await get("/not-a-trace", 400);
  await get("/trc_unknown123", 404);
  const post = await fetch(`${baseUrl}/api/ui-review/traces`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
  assert.deepEqual([post.status, post.headers.get("allow")], [405, "GET, HEAD"]);
} finally {
  await new Promise<void>(resolve => server.close(() => resolve()));
}

// A project at the limit (4 full sets) writes in a few multi-row inserts, inside D1's per-invocation budget.
{
  let statements = 0;
  const counted = createUiRuleTraces({ all: store.all, batch: async commands => { statements += commands.length;
    assert(commands.every(command => command.values.length <= 100), "D1 binds at most 100 parameters per statement");
    await store.batch(commands); } });
  const many: RuleConsideration[] = Array.from({ length: 4 * maxRulesPerSet }, (_, index) => ({ ruleId: `bulk/rule-${index}`, ruleSet: { id: `rs_${index % 4}`, name: `set-${index % 4}` },
    revisionId: `rev_${index}`, source: `rule-set:set-${index % 4}`, enforcement: "agent", priority: "P2", summary: `Bulk rule ${index}.`,
    explanation: { outcome: "recommended", summary: "Recommended: global.", conditions: [] }, instructions: { check: "Look." } }));
  const bulk = await counted.create({ project: "webhooks", origin: "select", screen: { name: "/bulk" }, change: { changedFiles: ["src/bulk.vue"] }, considerations: many });
  assert(statements <= 200, `${statements} statements for ${many.length} rules`);
  const read = await counted.get(bulk);
  assert.deepEqual(read.rules.map(item => item.ruleId), many.map(item => item.ruleId), "positions keep selection order across chunks");
  assert(read.rules.every(item => item.timeline.length === 1 && item.timeline[0].kind === "recommended"));
  const sequences = db.prepare("SELECT sequence FROM ui_rule_trace_events WHERE trace_id = ? ORDER BY sequence").all(bulk).map(row => Number(row.sequence));
  assert.deepEqual(sequences, many.map((_, index) => index + 1), "event sequences are contiguous across chunks");
}
db.close();

console.log("ui rule traces self-check passed");
