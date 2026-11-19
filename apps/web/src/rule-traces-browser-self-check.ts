import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { chromium, expect, type Locator, type Page, type Route } from "@playwright/test";
import { withCatalogServer } from "../../server/src/catalog-api-self-check.js";
import type { ProjectDesignRuleList, RuleRevision, UiReviewProject, UiReviewProjectList } from "../../shared/design-rule-sets.js";
import type { DesignRule } from "../../shared/design-rules.js";
import {
  traceRuleKey, traceSetKey, type ConditionCheck, type RuleTraceExplanation, type TraceRule, type UiRuleTrace, type UiRuleTraceList
} from "../../shared/ui-rule-traces.js";

// Setup: pnpm exec playwright install chromium
// Serves the real app and server, and replaces only the rule trace endpoints (plus the project and rule reads the
// Rules page needs) with a contract-typed fake holding synthetic traces. Screenshots go to RULE_TRACES_QA_OUTPUT.
const output = process.env.RULE_TRACES_QA_OUTPUT || path.join(tmpdir(), "bugspray-rule-traces-qa");
await mkdir(output, { recursive: true });

/* ----------------------------------------------------------------------------------------------
 * Synthetic traces
 * -------------------------------------------------------------------------------------------- */

const at = (minute: number) => new Date(Date.UTC(2026, 10, 18, 9, minute)).toISOString();
const core = { id: "rs-core", name: "core" }, app = { id: "rs-app", name: "app" };
const condition = (kind: ConditionCheck["kind"], value: string, matched: boolean, evidence: string[], checked = ""): ConditionCheck =>
  ({ kind, value, matched, evidence: evidence.map((text) => ({ text, file: "src/kb/KnowledgeBaseList.vue", line: 42 })), checked });

type RuleSeed = Omit<TraceRule, "key" | "source" | "verdict" | "timeline"> & Partial<Pick<TraceRule, "source" | "verdict" | "timeline">>;
const traceRule = (seed: RuleSeed): TraceRule => {
  const source = seed.source ?? `rule-set:${seed.ruleSet?.name}`;
  return { verdict: null, timeline: [], ...seed, source, key: traceRuleKey({ ...seed, source }) };
};

const verbLabels = traceRule({
  ruleId: "buttons/verb-labels", ruleSet: core, revisionId: "rev-12", enforcement: "judge", priority: "P1", summary: "Buttons start with a verb.", verdict: "fail",
  explanation: { outcome: "recommended", summary: "Recommended: component Button matched (KnowledgeBaseList.vue:42).", conditions: [condition("component", "Button", true, ["component Button, KnowledgeBaseList.vue:42, <AcornButton>"])] },
  timeline: [
    { kind: "recommended", at: at(1), instructions: { requiredText: ["primary-action"], requiredImages: ["toolbar"], criterion: "Buttons start with a verb." } },
    { kind: "evidence", at: at(5), revisionId: "rev-12", observations: [{ id: "obs-toolbar", stamped: true, probe: { id: "text-capture", version: 2 } }, { id: "obs-note", stamped: false }], text: ["primary-action"], images: ["toolbar"], missing: ["secondary-action"] },
    { kind: "verdict", at: at(6), revisionId: "rev-12", verdict: "fail", reason: "The primary button reads 'Article list' instead of an action.", judge: { choice: "no", confidence: 0.82, threshold: 0.7, model: "clef-synthetic" } }
  ]
});
const numericAlignment = traceRule({
  ruleId: "tables/numeric-alignment", ruleSet: app, revisionId: "rev-20", enforcement: "agent", priority: "P3", summary: "Numbers align to the end of table cells.", verdict: "pass",
  explanation: { outcome: "recommended", summary: "Recommended: surface table matched.", conditions: [condition("surface", "table", true, ["surface table via Table, KnowledgeBaseList.vue:18"])] },
  timeline: [
    { kind: "recommended", at: at(1), instructions: { check: "Inspect numeric columns." } },
    { kind: "delegated", at: at(5), tier: "agent" },
    // Graded after someone edited the rule: the event names a newer revision than the trace recorded.
    { kind: "verdict", at: at(7), revisionId: "rev-21", verdict: "pass" }
  ]
});
const rawHex = traceRule({
  ruleId: "color/no-raw-hex", ruleSet: core, revisionId: "rev-5", enforcement: "lint", priority: "P2", summary: "Use color tokens instead of raw hex values.",
  explanation: { outcome: "recommended", summary: "Recommended: a stylesheet changed.", conditions: [condition("css", "css", true, ["style change, src/kb/list.css:7"])] },
  timeline: [{ kind: "recommended", at: at(1), instructions: { command: "pnpm exec stylelint src/kb/list.css", rule: "acorn/no-raw-hex" } }, { kind: "delegated", at: at(5), tier: "lint" }]
});
const legacyLabels = traceRule({
  ruleId: "forms/visible-labels", ruleSet: null, revisionId: null, source: "example/web:design/rules.json", enforcement: "agent", priority: "P2", summary: "Every field has a visible label.",
  explanation: { outcome: "explicit", summary: "Requested by ID in review_ui.", conditions: [] }
});
const escapeCloses = traceRule({
  ruleId: "dialogs/escape-closes", ruleSet: core, revisionId: "rev-7", enforcement: "probe", priority: "P0", summary: "Escape closes a dialog and returns focus.",
  explanation: { outcome: "no_match", summary: "Skipped: no condition matched.", conditions: [
    condition("component", "Dialog", false, [], "The change renders Button, Table; not Dialog."),
    condition("surface", "dialog", false, [], "The change affects table; not dialog.")
  ] }
});
const primaryCore = traceRule({
  ruleId: "dialogs/primary-action", ruleSet: core, revisionId: "rev-3", enforcement: "judge", priority: "P1", summary: "Dialogs name their primary action.",
  explanation: { outcome: "no_match", summary: "Skipped: no condition matched.", conditions: [condition("component", "Dialog", false, [], "The change renders Button, Table; not Dialog.")] }
});
const primaryApp = traceRule({
  ruleId: "dialogs/primary-action", ruleSet: app, revisionId: "rev-22", enforcement: "judge", priority: "P1", summary: "App dialogs end with a verb.",
  explanation: { outcome: "duplicate", summary: "Skipped: core defines the same rule ID earlier in precedence order.", conditions: [], hiddenBy: { ruleSet: core, revisionId: "rev-3" } }
});

function trace(id: string, minute: number, project: string, screen: UiRuleTrace["screen"], changedFiles: string[], rules: TraceRule[], change: Omit<UiRuleTrace["change"], "changedFiles"> = {}): UiRuleTrace {
  const recommended = rules.filter((rule) => rule.explanation.outcome === "recommended" || rule.explanation.outcome === "explicit");
  return {
    id, project, origin: "review", screen, changedFiles, createdAt: at(minute), updatedAt: at(minute + 5),
    counts: { considered: rules.length, recommended: recommended.length, failed: rules.filter((rule) => rule.verdict === "fail").length },
    change: { changedFiles, ...change }, rules
  };
}

const knowledgeBase = trace("trace-kb", 0, "web-app", { name: "Knowledge base list", file: "src/kb/KnowledgeBaseList.vue" },
  ["src/kb/KnowledgeBaseList.vue", "src/kb/list.css", "src/kb/api.ts", "src/kb/types.ts"],
  [verbLabels, numericAlignment, rawHex, legacyLabels, escapeCloses, primaryCore, primaryApp],
  {
    components: ["Button", "Table"], surfaces: ["table"], styleChanged: true,
    detections: [
      { kind: "component", name: "Button", file: "src/kb/KnowledgeBaseList.vue", line: 42, match: "<AcornButton>" },
      { kind: "surface", name: "table", via: "Table", file: "src/kb/KnowledgeBaseList.vue", line: 18, match: "<AcornTable>" },
      { kind: "style", name: "style", file: "src/kb/list.css", line: 7, match: "color: #333" }
    ]
  });
const settingsScreen = trace("trace-settings", -30, "web-app", { name: "Settings page", file: "src/settings/Settings.vue" }, ["src/settings/Settings.vue"], [{ ...verbLabels, verdict: "pass", timeline: [] }, escapeCloses]);
const checkout = trace("trace-checkout", -60, "store", null, ["src/checkout/Pay.vue"], [rawHex]);
const allTraces = [knowledgeBase, settingsScreen, checkout];

/** Rules page reads: one project over the two sets, and one historical revision of buttons/verb-labels. */
const project: UiReviewProject = {
  id: "project-1", key: "web-app", name: "Web app", version: 1, author: "user:synthetic", createdAt: at(0), updatedAt: at(0), clefMinConfidence: null,
  ruleSets: [{ ...core, position: 0 }, { ...app, position: 1 }], repositories: [], changeDetection: null
};
const verbRule: DesignRule = { id: "buttons/verb-labels", summary: "Buttons start with a verb.", source: "design/buttons.md", priority: "P1", appliesTo: { components: ["Button"] }, enforcement: "judge", judge: { criterion: "Button labels start with a verb.", requiredText: ["primary-action"] } };
const revision = (id: string, sequence: number, summary: string): RuleRevision => ({
  id, ruleSet: core, sequence, operation: "update", author: "user:synthetic", createdAt: at(sequence), restoredFrom: null, source: null,
  changes: [{ ruleId: verbRule.id, before: verbRule, after: { ...verbRule, summary }, diff: [{ path: "summary", before: verbRule.summary, after: summary }] }]
});
const revisions = [revision("rev-14", 14, "Buttons start with a verb, like Save."), revision("rev-12", 12, verbRule.summary)];

/* ----------------------------------------------------------------------------------------------
 * Contract-typed fake of the trace endpoints
 * -------------------------------------------------------------------------------------------- */

class TraceApiFake {
  /** Query strings the list endpoint received, newest last. */
  readonly listQueries: URLSearchParams[] = [];
  /** Answers list reads with a 500 while set (development StrictMode reads twice, so one-shot failures are unreliable). */
  failLists = false;
  empty = false;
  /** The fake pages two traces at a time so cursor paging is exercised. */
  private readonly pageSize = 2;

  private considers(candidate: UiRuleTrace, ruleId: string, ruleSet: string | null) {
    return candidate.rules.some((rule) => rule.ruleId === ruleId && (!ruleSet || traceSetKey(rule) === ruleSet));
  }

  private list(query: URLSearchParams): UiRuleTraceList {
    const source = this.empty ? [] : allTraces;
    const matching = source.filter((candidate) => (!query.get("screen") || candidate.screen?.name === query.get("screen"))
      && (!query.get("project") || candidate.project === query.get("project"))
      && (!query.get("rule") || this.considers(candidate, query.get("rule")!, query.get("ruleSet"))));
    const offset = Number(query.get("cursor") ?? 0), size = Math.min(Number(query.get("limit") ?? 50), this.pageSize);
    const items = matching.slice(offset, offset + size).map(({ change: _change, rules: _rules, ...summary }) => summary);
    return {
      items, nextCursor: offset + size < matching.length ? String(offset + size) : null,
      facets: { screens: source.flatMap((candidate) => candidate.screen ? [candidate.screen.name] : []), projects: [...new Set(source.map((candidate) => candidate.project))] }
    };
  }

  private explain(found: UiRuleTrace, ruleId: string, setKey: string | null): RuleTraceExplanation | null {
    const rule = found.rules.find((candidate) => candidate.ruleId === ruleId && traceSetKey(candidate) === setKey);
    if (!rule) return null;
    const { key, ruleSet, revisionId, source, summary, enforcement, explanation } = rule;
    const others = found.rules.filter((candidate) => candidate.ruleId === ruleId && candidate.key !== key).map((other) => ({ key: other.key, ruleSet: other.ruleSet, outcome: other.explanation.outcome }));
    return { traceId: found.id, screen: found.screen, rule: { ruleId, ruleSet, revisionId, source, key, summary, enforcement }, explanation, others };
  }

  private projectRules(): ProjectDesignRuleList {
    const stored = (ruleSet: typeof core, rule: DesignRule, revisionId: string) => ({ ruleSet, rule, revisionId, author: "user:synthetic", updatedAt: at(14), position: ruleSet === core ? 0 : 1, hiddenBy: null });
    return { project, items: [stored(core, { ...verbRule, summary: revisions[0].changes[0].after!.summary }, "rev-14")], capabilities: { canEdit: false } };
  }

  async handle(route: Route) {
    const url = new URL(route.request().url());
    // Split before decoding: rule IDs arrive as one %2F-encoded segment.
    const [area, kind, id, child, ruleId] = url.pathname.split("/").slice(2).map(decodeURIComponent);
    const reply = (json: unknown, status = 200) => route.fulfill({ status, json });
    const missing = () => reply({ error: "Not found", code: "not_found" }, 404);
    if (area === "design-rule-sets") {
      if (id === "revisions") return reply({ ruleSet: core, items: revisions, nextCursor: null });
      const revisionId = url.searchParams.get("revisionId") ?? "rev-14";
      const content = revisions.find((entry) => entry.id === revisionId)?.changes[0].after;
      return content ? reply({ ruleSet: core, rule: content, revisionId, author: "user:synthetic", updatedAt: at(12), current: revisionId === "rev-14" }) : missing();
    }
    if (kind === "projects") {
      if (!id) return reply({ source: "database", projects: [project], environment: { configured: false, valid: true, projects: [] }, capabilities: { canAdminister: false } } satisfies UiReviewProjectList);
      return id === project.key && child === "rules" ? reply(this.projectRules()) : missing();
    }
    if (kind !== "traces") return missing();
    if (!id) {
      this.listQueries.push(url.searchParams);
      if (this.failLists) {
        return reply({ error: "Synthetic trace store outage" }, 500);
      }
      return reply(this.list(url.searchParams));
    }
    const found = allTraces.find((candidate) => candidate.id === id);
    if (!found) return missing();
    if (child !== "rules") return reply(found);
    const explanation = this.explain(found, ruleId, url.searchParams.get("ruleSet"));
    return explanation ? reply(explanation) : missing();
  }
}

/* ----------------------------------------------------------------------------------------------
 * Page helpers
 * -------------------------------------------------------------------------------------------- */

/** Pages scroll inside the shell's content pane, so a capture first scrolls the part it is about into view. */
async function capture(page: Page, name: string, about?: Locator) {
  if (about) await about.evaluate((element) => element.scrollIntoView({ block: "start" }));
  await page.screenshot({ path: path.join(output, `${name}.png`), animations: "disabled" });
}

/** Picks an option from an Acorn Select by opening its combobox trigger and clicking inside the listbox it controls. */
async function pick(page: Page, label: string, option: string) {
  const combobox = page.getByRole("combobox", { name: label, exact: true });
  await combobox.click();
  const listboxId = await combobox.getAttribute("aria-controls");
  assert.ok(listboxId, `${label} has no listbox`);
  await page.locator(`[id="${listboxId}"]`).getByRole("option", { name: option, exact: true }).click();
}

/** Presses Tab until the target holds focus; the target must be reachable within `limit` presses. */
async function tabTo(page: Page, target: Locator, name: string, limit = 80) {
  for (let presses = 0; presses < limit; presses++) {
    await page.keyboard.press("Tab");
    if (await target.evaluate((element) => element.matches(":focus, :focus-within"))) return;
  }
  assert.fail(`${name} was not reachable with the keyboard`);
}

const sidewaysScroll = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
/** The shell's content pane scrolls on its own, so too-wide page content shows up here rather than on the document. */
const paneOverflow = (page: Page) => page.locator("main.bugspray-next-content").evaluate((pane) => pane.scrollWidth - pane.clientWidth);
const lastQuery = (fake: TraceApiFake) => Object.fromEntries(fake.listQueries.at(-1) ?? []);
const traceRows = (page: Page) => page.getByRole("table", { name: /Rule traces/ }).locator("tbody tr");

/* ----------------------------------------------------------------------------------------------
 * Journeys
 * -------------------------------------------------------------------------------------------- */

async function listJourney(base: string, page: Page, fake: TraceApiFake) {
  // Entry from the Rules page, then counts, labels and cursor paging.
  await page.goto(`${base}/next/rules?project=web-app`);
  await page.getByRole("link", { name: "Rule traces" }).click();
  await expect(page).toHaveURL(/\/next\/rules\/traces\?project=web-app$/);
  await expect(page.getByRole("heading", { name: "Rule traces", level: 1 })).toBeVisible();
  await expect(traceRows(page)).toHaveCount(2);
  await page.goto(`${base}/next/rules/traces`);
  const first = traceRows(page).first();
  await expect(first.getByRole("rowheader")).toContainText("Knowledge base list");
  await expect(first.getByRole("rowheader")).toContainText("src/kb/KnowledgeBaseList.vue");
  await expect(first).toContainText("4 files");
  await expect(first).toContainText("src/kb/KnowledgeBaseList.vue, src/kb/list.css, src/kb/api.ts +1");
  await expect(first).toContainText("4 recommended of 7");
  await expect(first).toContainText("1 failed");
  assert.match(await first.locator("time").getAttribute("title") ?? "", /2026/, "time shows the absolute date on hover");
  await capture(page, "traces-list");
  await page.getByRole("button", { name: "Next page" }).click();
  await expect(traceRows(page)).toHaveCount(1);
  await expect(traceRows(page).first()).toContainText("Unnamed screen");
  assert.equal(lastQuery(fake).cursor, "2");
  await page.getByRole("button", { name: "First page" }).click();
  await expect(traceRows(page)).toHaveCount(2);

  // Filters live in the URL, reach the API and survive a reload; a filter change drops the cursor.
  await pick(page, "Screen", "Settings page");
  await expect(page).toHaveURL(/screen=Settings\+page/);
  await expect(traceRows(page)).toHaveCount(1);
  await expect(traceRows(page).first()).toContainText("Settings page");
  assert.equal(lastQuery(fake).screen, "Settings page");
  await page.getByRole("button", { name: "Clear filters" }).click();
  await pick(page, "Project", "store");
  await expect(traceRows(page)).toHaveCount(1);
  assert.equal(lastQuery(fake).project, "store");
  await page.reload();
  await expect(traceRows(page)).toHaveCount(1);
  await expect(traceRows(page).first()).toContainText("store");
  await page.getByRole("button", { name: "Clear filters" }).click();
  const ruleField = page.getByRole("searchbox", { name: "Rule ID" });
  await ruleField.fill("color/no-raw-hex");
  await ruleField.press("Enter");
  await expect(page).toHaveURL(/rule=color%2Fno-raw-hex/);
  // Only the knowledge base and checkout traces considered it.
  await expect(traceRows(page).nth(1)).toContainText("Unnamed screen");
  await expect(traceRows(page)).toHaveCount(2);
  assert.equal(lastQuery(fake).rule, "color/no-raw-hex");
  await page.goto(`${base}/next/rules/traces?rule=nothing%2Fmatches`);
  await expect(page.getByRole("heading", { name: "No traces match these filters" })).toBeVisible();
  await capture(page, "traces-no-match");
  await page.getByRole("button", { name: "Clear filters" }).first().click();
  await expect(traceRows(page)).toHaveCount(2);

  // Keyboard: every filter, a trace link and the pager are reachable with Tab.
  await page.goto(`${base}/next/rules/traces`);
  await expect(traceRows(page)).toHaveCount(2);
  await page.getByRole("heading", { name: "Rule traces", level: 1 }).click();
  for (const [target, name] of [
    [page.getByRole("combobox", { name: "Screen", exact: true }), "Screen filter"],
    [page.getByRole("combobox", { name: "Project", exact: true }), "Project filter"],
    [page.getByRole("searchbox", { name: "Rule ID" }), "Rule filter"],
    [traceRows(page).first().getByRole("link"), "first trace"],
    [page.getByRole("button", { name: "Next page" }), "Next page"]
  ] as const) await tabTo(page, target, name);
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/next\/rules\/traces\/trace-/);

  // Error then retry, and the empty state.
  fake.failLists = true;
  await page.goto(`${base}/next/rules/traces`);
  await expect(page.getByText("Rule traces could not be loaded.")).toBeVisible();
  await expect(page.getByText("Synthetic trace store outage")).toBeVisible();
  await capture(page, "traces-error");
  fake.failLists = false;
  await page.getByRole("button", { name: "Retry" }).click();
  await expect(traceRows(page)).toHaveCount(2);
  fake.empty = true;
  await page.goto(`${base}/next/rules/traces`);
  await expect(page.getByRole("heading", { name: "No rule traces yet" })).toBeVisible();
  await capture(page, "traces-empty");
  fake.empty = false;
}

async function detailJourney(base: string, page: Page) {
  await page.goto(`${base}/next/rules/traces`);
  await traceRows(page).first().getByRole("link").click();
  await expect(page).toHaveURL(/\/next\/rules\/traces\/trace-kb$/);
  await expect(page.getByRole("heading", { name: "Knowledge base list", level: 1 })).toBeVisible();
  await expect(page.getByRole("navigation", { name: "Breadcrumb" })).toContainText("Rule traces");

  // (a) Screen and change, with detections at file:line.
  const change = page.locator("section", { has: page.getByRole("heading", { name: "Screen and change" }) });
  await expect(change).toContainText("src/kb/list.css");
  await expect(change).toContainText("Button, Table");
  await expect(change).toContainText("Yes, a stylesheet changed");
  const detections = change.getByRole("list", { name: "Detections" });
  await expect(detections).toContainText("component Button · src/kb/KnowledgeBaseList.vue:42 · <AcornButton>");
  await expect(detections).toContainText("surface table via Table · src/kb/KnowledgeBaseList.vue:18");

  // (b) Recommended rules grouped by kind, each with its inline why, verdict and exact revision link.
  const groups = page.locator("section[aria-label$=' rules']");
  assert.deepEqual(await groups.evaluateAll((sections) => sections.map((section) => section.getAttribute("aria-label"))), ["Lint rules", "Judge rules", "Agent check rules"]);
  const judge = page.getByRole("region", { name: "Judge rules" });
  await expect(judge.getByRole("list", { name: "Why buttons/verb-labels was recommended" })).toContainText("component Button, KnowledgeBaseList.vue:42, <AcornButton>");
  const verbCard = page.getByRole("article", { name: "buttons/verb-labels" });
  await expect(verbCard.getByText("Fail", { exact: true }).first()).toBeVisible();
  const verbLink = verbCard.getByRole("link", { name: "buttons/verb-labels" });
  assert.equal(await verbLink.getAttribute("href"), "/next/rules?project=web-app&set=rs-core&rule=buttons%2Fverb-labels&revision=rev-12");
  const legacy = page.getByRole("article", { name: "forms/visible-labels" });
  await expect(legacy.getByRole("link")).toHaveCount(0);
  await expect(legacy).toContainText("Requested");
  await expect(legacy).toContainText("example/web:design/rules.json");

  // (c) Timeline order, evidence, Clef confidence, delegation and a revision mismatch.
  const timeline = verbCard.getByRole("list", { name: "Timeline for buttons/verb-labels" });
  assert.deepEqual(await timeline.locator(":scope > li").evaluateAll((items) => items.map((item) => item.getAttribute("data-event"))), ["recommended", "evidence", "verdict"]);
  await expect(timeline).toContainText("primary-action");
  await expect(timeline).toContainText("Stamped");
  await expect(timeline).toContainText("Hand-written");
  await expect(timeline).toContainText("text-capture@2");
  await expect(timeline).toContainText("secondary-action");
  await expect(timeline).toContainText("Clef chose no with confidence 0.82 (threshold 0.70)");
  await expect(timeline).not.toContainText("Different revision");
  const tableTimeline = page.getByRole("list", { name: "Timeline for tables/numeric-alignment" });
  await expect(tableTimeline).toContainText("Delegated (agent)");
  await expect(tableTimeline).toContainText("Different revision");
  assert.match(await tableTimeline.getByRole("link", { name: "rev-21" }).getAttribute("href") ?? "", /set=rs-app&rule=tables%2Fnumeric-alignment&revision=rev-21$/);
  // The lint tier is one step: its command once, not counted as rules to review, each covered rule a row that opens.
  const lintStep = page.getByRole("group", { name: "Lint step" });
  await expect(lintStep.getByRole("list", { name: "Lint commands" })).toContainText("pnpm exec stylelint src/kb/list.css");
  await expect(page.getByRole("heading", { name: /^Recommended rules/ })).toContainText("plus a lint step covering");
  await expect(page.getByRole("list", { name: "Timeline for color/no-raw-hex" })).toHaveCount(0);
  await lintStep.locator("summary").filter({ hasText: "color/no-raw-hex" }).click();
  await expect(page.getByRole("list", { name: "Timeline for color/no-raw-hex" })).toContainText("pnpm exec stylelint src/kb/list.css");
  await capture(page, "trace-detail");
  await capture(page, "trace-detail-recommended", page.getByRole("heading", { name: /^Recommended rules/ }));
  await capture(page, "trace-detail-timeline", page.getByRole("region", { name: "Judge rules" }));

  // Skipped rules start collapsed; search expands and filters them.
  const skipped = page.getByRole("region", { name: "Skipped rule list" });
  const toggle = page.getByRole("button", { name: "Show skipped rules" });
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(skipped).toBeHidden();
  const search = page.getByRole("searchbox", { name: "Search skipped rules" });
  await search.fill("escape");
  await expect(skipped).toBeVisible();
  await expect(skipped.getByRole("listitem")).toHaveCount(1);
  await expect(skipped).toContainText("dialogs/escape-closes");
  await search.fill("App dialogs");
  await expect(skipped.getByRole("listitem")).toHaveCount(1);
  await expect(skipped).toContainText("Duplicate");
  await search.fill("zzz");
  await expect(skipped).toContainText("No skipped rules match “zzz”.");
  await search.fill("");
  await expect(skipped).toBeHidden();

  // Keyboard: open the skipped rules, then ask "Why not?" for the no_match rule.
  await search.focus();
  await page.keyboard.press("Tab");
  await expect(toggle).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("button", { name: "Hide skipped rules" })).toHaveAttribute("aria-expanded", "true");
  await expect(skipped.getByRole("listitem")).toHaveCount(3);
  const whyEscape = skipped.getByRole("button", { name: "Why not dialogs/escape-closes from core?" });
  await tabTo(page, whyEscape, "Why not? on a skipped rule");
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/why=dialogs%2Fescape-closes%40rs-core/);
  await expect(page.getByRole("heading", { name: "Why not?" })).toBeFocused();
  const explanation = page.getByRole("region", { name: "Explanation for dialogs/escape-closes" });
  const conditions = explanation.getByRole("list", { name: "Conditions checked" });
  await expect(conditions.locator(":scope > li")).toHaveCount(2);
  await expect(conditions).toContainText("Not matched");
  await expect(conditions).toContainText("The change renders Button, Table; not Dialog.");
  await expect(conditions).toContainText("The change affects table; not dialog.");
  await capture(page, "skipped-rules", page.getByRole("heading", { name: /^Skipped rules/ }));
  await capture(page, "why-not-no-match", page.getByRole("heading", { name: "Why not?" }));

  // The select lists every considered rule, telling apart the two sets' dialogs/primary-action.
  await pick(page, "Rule to explain", "dialogs/primary-action · app · Duplicate");
  await expect(page).toHaveURL(/why=dialogs%2Fprimary-action%40rs-app/);
  const duplicate = page.getByRole("region", { name: "Explanation for dialogs/primary-action" });
  await expect(duplicate).toContainText("Hidden by core revision rev-3.");
  assert.equal(await duplicate.getByRole("link", { name: "Open the winning rule" }).getAttribute("href"), "/next/rules?project=web-app&set=rs-core&rule=dialogs%2Fprimary-action&revision=rev-3");
  await expect(duplicate).toContainText("Same rule ID elsewhere in this trace");
  await expect(duplicate).toContainText("Its conditions were not checked because the earlier rule took its place.");
  await capture(page, "why-not-duplicate", page.getByRole("heading", { name: "Why not?" }));
  await duplicate.getByRole("button", { name: "Explain dialogs/primary-action from core" }).click();
  await expect(page).toHaveURL(/why=dialogs%2Fprimary-action%40rs-core/);
  await expect(page.getByRole("region", { name: "Explanation for dialogs/primary-action" })).toContainText("Not matched");

  // A matched rule explains why it matched; the URL alone restores the panel.
  await page.goto(`${base}/next/rules/traces/trace-kb?why=${encodeURIComponent(verbLabels.key)}`);
  const matched = page.getByRole("region", { name: "Explanation for buttons/verb-labels" });
  await expect(matched).toContainText("Matched");
  await expect(matched).toContainText("component Button, KnowledgeBaseList.vue:42, <AcornButton>");
  // Only the shell's content pane scrolls; screen-reader-only text must not stretch the document.
  const documentHeight = await page.evaluate(() => document.documentElement.scrollHeight - document.documentElement.clientHeight);
  assert.ok(documentHeight <= 0, `the trace page makes the document itself scroll by ${documentHeight}px`);


  // The revision link opens that exact revision on the Rules page.
  await page.getByRole("article", { name: "buttons/verb-labels" }).getByRole("link", { name: "buttons/verb-labels" }).click();
  await expect(page).toHaveURL(/\/next\/rules\?project=web-app&set=rs-core&rule=buttons%2Fverb-labels&revision=rev-12$/);
  await expect(page.getByRole("button", { name: "Back to current" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Rule content" })).toContainText("Buttons start with a verb.");

  // A missing trace.
  await page.goto(`${base}/next/rules/traces/trace-gone`);
  await expect(page.getByText("This trace was not found.")).toBeVisible();
}

async function rulesPageJourney(base: string, page: Page, fake: TraceApiFake) {
  await page.goto(`${base}/next/rules?project=web-app&set=rs-core&rule=buttons%2Fverb-labels`);
  const recent = page.getByRole("list", { name: "Recent traces" });
  await expect(recent.getByRole("listitem")).toHaveCount(2);
  assert.deepEqual(lastQuery(fake), { rule: "buttons/verb-labels", ruleSet: "rs-core", limit: "5" });
  const kb = recent.getByRole("listitem").filter({ hasText: "Knowledge base list" });
  await expect(kb).toContainText("Recommended");
  await expect(kb).toContainText("Fail");
  await expect(recent.getByRole("listitem").filter({ hasText: "Settings page" })).toContainText("Pass");
  assert.equal(await kb.getByRole("link").getAttribute("href"), `/next/rules/traces/trace-kb?why=${encodeURIComponent(verbLabels.key)}`);
  await capture(page, "rules-recent-traces", page.getByRole("heading", { name: "Recent traces" }));
  await kb.getByRole("link").click();
  await expect(page.getByRole("region", { name: "Explanation for buttons/verb-labels" })).toBeVisible();
  await page.goBack();
  await page.getByRole("link", { name: "All traces for this rule" }).click();
  await expect(page).toHaveURL(/\/next\/rules\/traces\?rule=buttons%2Fverb-labels&ruleSet=rs-core$/);
  await expect(traceRows(page)).toHaveCount(2);
}

async function narrowJourney(base: string, page: Page) {
  await page.setViewportSize({ width: 390, height: 844 });
  // The new view's shell (fixed sidebar and header actions) is wider than 390px on every page, so compare each
  // trace page against a page without trace content and require it to add no sideways scroll of its own.
  await page.goto(`${base}/next/test-suites`);
  await expect(page.getByRole("navigation", { name: "Bugspray" })).toBeVisible();
  const shell = Math.max(0, await sidewaysScroll(page));
  const pages: Array<[string, string, Locator]> = [
    ["traces-list-narrow", "/next/rules/traces", page.getByRole("table", { name: /Rule traces/ })],
    ["trace-detail-narrow", `/next/rules/traces/trace-kb?why=${encodeURIComponent(primaryApp.key)}`, page.getByRole("region", { name: "Explanation for dialogs/primary-action" })],
    ["rules-recent-traces-narrow", "/next/rules?project=web-app&set=rs-core&rule=buttons%2Fverb-labels", page.getByRole("list", { name: "Recent traces" })]
  ];
  for (const [name, route, ready] of pages) {
    await page.goto(`${base}${route}`);
    await expect(ready).toBeVisible();
    const extra = await sidewaysScroll(page);
    assert.ok(extra <= shell, `${route} scrolls sideways by ${extra}px at 390px; the shell alone scrolls ${shell}px`);
    const pane = await paneOverflow(page);
    assert.ok(pane <= 1, `${route} is ${pane}px wider than the content pane at 390px`);
    await capture(page, name);
  }
  console.log(`390px: the shell scrolls sideways by ${shell}px on its own; the trace pages add none, and none overflows the content pane`);
}

/* ----------------------------------------------------------------------------------------------
 * Runner
 * -------------------------------------------------------------------------------------------- */

await withCatalogServer(async (base) => {
  const browser = await chromium.launch();
  const watchdog = setTimeout(() => { console.error("rule traces browser self-check timed out"); process.exit(1); }, 240_000);
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
    page.setDefaultTimeout(15_000);
    page.on("pageerror", (error) => console.error("page error:", error.message));
    const fake = new TraceApiFake();
    await page.route(/\/api\/(ui-review|design-rule-sets)(\/|\?|$)/, (route) => fake.handle(route));
    await listJourney(base, page, fake);
    await detailJourney(base, page);
    await rulesPageJourney(base, page, fake);
    await narrowJourney(base, page);
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
    throw error;
  } finally {
    clearTimeout(watchdog);
    await browser.close();
  }
}, false, true);
console.log(`rule traces browser self-check passed; screenshots in ${output}`);
