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

const verbExplanation = "A button says what it will do. People should not have to guess what happens when they click. For example, “Create article” instead of “Article list”.";
const verbLabels = traceRule({
  ruleId: "buttons/verb-labels", ruleSet: core, revisionId: "rev-12", enforcement: "judge", priority: "P1", summary: "Buttons start with a verb.", ruleExplanation: verbExplanation, verdict: "fail",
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
  explanation: { outcome: "recommended", summary: "Recommended: a stylesheet changed.", conditions: [{ ...condition("css", "css", true, []), evidence: [{ text: "style change, src/kb/list.css:7", file: "src/kb/list.css", line: 7 }] }] },
  timeline: [{ kind: "recommended", at: at(1), instructions: { tool: "stylelint", files: ["src/kb/list.css"], command: "pnpm exec stylelint src/kb/list.css", rule: "acorn/no-raw-hex" } }, { kind: "delegated", at: at(5), tier: "lint" }]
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

// A failing probe rule whose evidence mixes a stamped run, a hand-written observation and one that never arrived.
const focusRing = traceRule({
  ruleId: "focus/visible-ring", ruleSet: core, revisionId: "rev-9", enforcement: "probe", priority: "P0", summary: "Focused controls show a visible ring.", verdict: "fail",
  explanation: { outcome: "recommended", summary: "Recommended: component Button matched.", conditions: [{ ...condition("component", "Button", true, []), evidence: [42, 57].map((line) => ({ text: `component Button, KnowledgeBaseList.vue:${line}`, file: "src/kb/KnowledgeBaseList.vue", line })) }] },
  timeline: [
    { kind: "recommended", at: at(1), instructions: { probeId: "focus-ring", observations: ["focus-ring.toolbar-button", "focus-ring.row-action", "focus-ring.dialog-close"], call: "probe.run('focus-ring', { target: 'toolbar' })", steps: "Tab through the toolbar, then submit the observations." } },
    { kind: "evidence", at: at(5), revisionId: "rev-9", observations: [{ id: "focus-ring.toolbar-button", stamped: true, probe: { id: "focus-ring", version: 3 } }, { id: "focus-ring.row-action", stamped: false }], text: [], images: [] },
    { kind: "verdict", at: at(6), revisionId: "rev-9", verdict: "fail", reason: "Row actions lose their focus ring." }
  ]
});
// An unverified judge rule: one of its two required texts was reported missing, so Clef could not grade it.
const toolbarNames = traceRule({
  ruleId: "toolbar/action-names", ruleSet: core, revisionId: "rev-4", enforcement: "judge", priority: "P1", summary: "Toolbar actions have clear names.", verdict: "unverified",
  explanation: { outcome: "recommended", summary: "Recommended: component Table matched.", conditions: [condition("component", "Table", true, ["component Table, KnowledgeBaseList.vue:18"])] },
  timeline: [
    { kind: "recommended", at: at(1), instructions: { criterion: "Each toolbar action names what it does.", requiredText: ["toolbar-primary", "toolbar-overflow"] } },
    { kind: "evidence", at: at(5), revisionId: "rev-4", observations: [], text: ["toolbar-primary"], images: [], missing: ["toolbar-overflow"] },
    { kind: "verdict", at: at(6), revisionId: "rev-4", verdict: "unverified" }
  ]
});
// Two more delegated lint rules, one sharing raw-hex's stylelint command, so the list collapses them into one batch row.
const cssCondition = rawHex.explanation.conditions[0];
const rawPx = traceRule({
  ruleId: "spacing/no-raw-px", ruleSet: core, revisionId: "rev-6", enforcement: "lint", priority: "P2", summary: "Use spacing tokens instead of raw pixel values.",
  explanation: { outcome: "recommended", summary: "Recommended: a stylesheet changed.", conditions: [cssCondition] },
  timeline: [{ kind: "recommended", at: at(1), instructions: { tool: "stylelint", files: ["src/kb/list.css", "src/kb/Other File.css"], command: "pnpm exec stylelint src/kb/list.css 'src/kb/Other File.css'", rule: "acorn/no-raw-px" } }, { kind: "delegated", at: at(5), tier: "lint" }]
});
const iconNames = traceRule({
  ruleId: "icons/known-names", ruleSet: app, revisionId: "rev-23", enforcement: "lint", priority: "P3", summary: "Icons use names from the icon set.",
  explanation: { outcome: "recommended", summary: "Recommended: a stylesheet changed.", conditions: [cssCondition] },
  timeline: [{ kind: "recommended", at: at(1), instructions: { command: "pnpm exec eslint src/kb/KnowledgeBaseList.vue", rule: "acorn/icon-names" } }, { kind: "delegated", at: at(5), tier: "lint" }]
});

function trace(id: string, minute: number, project: string, screen: UiRuleTrace["screen"], changedFiles: string[], rules: TraceRule[], change: Omit<UiRuleTrace["change"], "changedFiles"> = {}): UiRuleTrace {
  const recommended = rules.filter((rule) => rule.explanation.outcome === "recommended" || rule.explanation.outcome === "explicit");
  return {
    id, project, origin: "review", screen, changedFiles, createdAt: at(minute), updatedAt: at(minute + 5),
    counts: { considered: rules.length, recommended: recommended.length, failed: rules.filter((rule) => rule.verdict === "fail").length },
    passes: ["shape", "phone", "keyboard", "micro"], change: { changedFiles, ...change }, rules
  };
}

const knowledgeBase = trace("trace-kb", 0, "web-app", { name: "Knowledge base list", file: "src/kb/KnowledgeBaseList.vue" },
  ["src/kb/KnowledgeBaseList.vue", "src/kb/list.css", "src/kb/api.ts", "src/kb/types.ts"],
  [verbLabels, numericAlignment, rawHex, legacyLabels, escapeCloses, primaryCore, primaryApp, focusRing, toolbarNames, rawPx, iconNames],
  {
    components: ["Button", "Table", "Icon"], surfaces: ["table"], styleChanged: true,
    detections: [
      { kind: "component", name: "Button", file: "src/kb/KnowledgeBaseList.vue", line: 42, match: "<AcornButton>" },
      { kind: "component", name: "Table", file: "src/kb/KnowledgeBaseList.vue", line: 3, match: "import { AcornTable } from \"@acorn/table\"" },
      { kind: "component", name: "Table", file: "src/kb/KnowledgeBaseList.vue", line: 18, match: "<AcornTable>" },
      { kind: "surface", name: "table", via: "Table", file: "src/kb/KnowledgeBaseList.vue", line: 18, match: "<AcornTable>" },
      { kind: "style", name: "style", file: "src/kb/list.css", line: 7, match: "color: #333" }
    ]
  });
const settingsScreen = trace("trace-settings", -30, "web-app", { name: "Settings page", file: "src/settings/Settings.vue" }, ["src/settings/Settings.vue"], [{ ...verbLabels, verdict: "pass", timeline: [] }, escapeCloses], {
  appMap: { path: ".bugspray/app-map.json", regions: 3 },
  targets: [{ region: "question-editor", name: "Question editor", kind: "drawer", view: "/settings", mode: { id: "existing-question", name: "Existing question" }, facts: { saves: "itself" }, file: "src/settings/Settings.vue" }],
  contextGaps: [{ component: "Table", file: "src/settings/Audit.vue", line: 12, missing: "No region in the app map lists this file.", likelyOwner: "question-editor" }]
});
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
    const { key, ruleSet, revisionId, source, summary, ruleExplanation, enforcement, explanation } = rule;
    const others = found.rules.filter((candidate) => candidate.ruleId === ruleId && candidate.key !== key).map((other) => ({ key: other.key, ruleSet: other.ruleSet, outcome: other.explanation.outcome }));
    return { traceId: found.id, screen: found.screen, rule: { ruleId, ruleSet, revisionId, source, key, summary, ...(ruleExplanation ? { ruleExplanation } : {}), enforcement }, explanation, others };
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
/** Names the innermost elements that stick out past the content pane's right edge, for an overflow failure message. */
// A string so tsx's helper injection (__name) never reaches the browser.
const paneOverflowers = (page: Page): Promise<string[]> => page.evaluate(`(() => {
  const pane = document.querySelector("main.bugspray-next-content");
  const edge = pane.getBoundingClientRect().right + 1;
  const clipped = (element) => { for (let parent = element.parentElement; parent && parent !== pane; parent = parent.parentElement) if (getComputedStyle(parent).overflowX !== "visible" && parent.getBoundingClientRect().right <= edge) return true; return false; };
  const over = [...pane.querySelectorAll("*")].filter((element) => element.getBoundingClientRect().right > edge && element.getBoundingClientRect().width > 0 && !clipped(element));
  return over.filter((element) => !over.some((other) => other !== element && element.contains(other))).slice(0, 5).map((element) =>
    element.tagName.toLowerCase() + "." + [...element.classList].slice(0, 4).join(".") + " (+" + Math.round(element.getBoundingClientRect().right - edge) + "px) " + JSON.stringify((element.textContent || "").trim().slice(0, 40)));
})()`);
const lastQuery = (fake: TraceApiFake) => Object.fromEntries(fake.listQueries.at(-1) ?? []);
const traceRows = (page: Page) => page.getByRole("table", { name: /Rule traces/ }).locator("tbody tr");
const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const sectionTab = (page: Page, name: string) => page.getByRole("tablist", { name: "Trace sections" }).getByRole("tab", { name: new RegExp(`^${name}`) });
const tile = (page: Page, label: string) => page.getByRole("group", { name: "Filter rules by outcome" }).getByRole("button", { name: new RegExp(`^\\d+\\s*${label}`) });
const ruleRow = (page: Page, key: string) => page.locator(`[data-rule-key="${key}"]`);
const rowKeys = (page: Page) => page.locator("[data-rule-key]").evaluateAll((rows) => rows.map((row) => row.getAttribute("data-rule-key")));
const listGroups = (page: Page) => page.locator("section[aria-label$=' rules']").evaluateAll((sections) => sections.map((section) => section.getAttribute("aria-label")));
/** Skipped tab groups: the sections in the left column of the tab panel. */
const skippedGroups = (page: Page) => page.getByRole("tabpanel").locator("section[aria-label]")
  .evaluateAll((sections) => sections.filter((section) => !section.closest("[aria-label='Why not?']")).map((section) => section.getAttribute("aria-label")));
const historyEvents = (scope: Locator, ruleId: string) => scope.getByRole("list", { name: `History for ${ruleId}` }).locator(":scope > li[data-event]").evaluateAll((items) => items.map((item) => item.getAttribute("data-event")));
/** Presses an arrow key in the rule list and waits for the selection and focus to land on the expected row. */
async function arrow(page: Page, key: "ArrowUp" | "ArrowDown", expected: string) {
  await page.keyboard.press(key);
  await expect(ruleRow(page, expected)).toHaveAttribute("aria-current", "true");
  await expect(ruleRow(page, expected)).toBeFocused();
}
/** Only the shell's content pane scrolls; nothing on a trace page may make the document itself scroll. */
async function expectNoDocumentScroll(page: Page, where: string) {
  const overflow = await page.evaluate(() => document.documentElement.scrollHeight - document.documentElement.clientHeight);
  assert.ok(overflow <= 0, `${where} makes the document itself scroll by ${overflow}px`);
}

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
  await expect(first).toContainText("8 recommended of 11");
  await expect(first).toContainText("2 failed");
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
  const detailUrl = (query = "") => `${base}/next/rules/traces/trace-kb${query}`;
  await page.goto(`${base}/next/rules/traces`);
  await traceRows(page).first().getByRole("link").click();
  await expect(page).toHaveURL(/\/next\/rules\/traces\/trace-kb$/);
  const title = page.getByRole("heading", { name: "Knowledge base list", level: 1 });
  await expect(title).toBeVisible();
  await expect(page.getByRole("navigation", { name: "Breadcrumb" })).toContainText("Rule traces");

  // Header: the screen file, project and origin, plus a copyable checklist ordered by what needs doing first.
  const header = page.locator("header").filter({ has: title });
  await expect(header).toContainText("KnowledgeBaseList.vue");
  await expect(header).toContainText("web-app");
  await expect(header).toContainText("via review_ui");
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: base });
  await header.getByRole("button", { name: "Copy agent checklist" }).click();
  await expect(header.getByRole("button", { name: "Checklist copied" })).toBeVisible();
  const checklist = await page.evaluate(() => navigator.clipboard.readText());
  assert.match(checklist, /^# Rule trace: Knowledge base list \(src\/kb\/KnowledgeBaseList\.vue\)/);
  const sections = [...checklist.matchAll(/^## (.+)$/gm)].map((match) => match[1]);
  assert.deepEqual(sections, ["Fix what failed", "Finish the evidence", "Run locally"]);
  assert.match(checklist, /- \[ \] P0 focus\/visible-ring: Focused controls show a visible ring\. \(Row actions lose their focus ring\.\)/);
  assert.match(checklist, /- \[ \] P1 toolbar\/action-names: Capture toolbar-overflow with capture\.readText/);
  assert.match(checklist, /- \[ \] `pnpm exec stylelint 'src\/kb\/Other File\.css' src\/kb\/list\.css` \(2 lint rules\)/);
  assert.match(checklist, /- \[ \] `pnpm exec eslint src\/kb\/KnowledgeBaseList\.vue` \(1 lint rule\)/);

  // Tabs: Rules is the default; each tab carries its count and controls the one panel.
  const tablist = page.getByRole("tablist", { name: "Trace sections" });
  assert.deepEqual(await tablist.getByRole("tab").allTextContents(), ["Rules5 + 3 lint", "Change3 components", "Skipped3"]);
  await expect(sectionTab(page, "Rules")).toHaveAttribute("aria-selected", "true");
  await expect(sectionTab(page, "Skipped")).toHaveAttribute("aria-selected", "false");
  await expect(page.getByRole("tabpanel")).toHaveAttribute("id", "trace-panel-rules");

  // Outcome strip: one tile per status in display order, with a note on what is in it.
  const strip = page.getByRole("group", { name: "Filter rules by outcome" });
  const tiles = strip.getByRole("button");
  assert.deepEqual((await tiles.allTextContents()).map((text) => /^\d+(Failed|Unverified|Passed|Delegated|Not reviewed|Not applicable)/.exec(text)?.[0]),
    ["2Failed", "1Unverified", "1Not reviewed", "1Passed", "3Delegated"]);
  await expect(tile(page, "Failed")).toContainText("P0, P1 · probe, judge verdicts");
  await expect(tile(page, "Delegated")).toContainText("3 lint, not graded");
  for (const each of await tiles.all()) await expect(each).toHaveAttribute("aria-pressed", "false");

  // List: grouped by status with failures first and priority inside a group; delegated lint rules share one row.
  await expect.poll(() => listGroups(page)).toEqual(["Failed rules", "Unverified rules", "Not reviewed rules", "Passed rules", "Delegated rules"]);
  await expect.poll(() => rowKeys(page)).toEqual([focusRing.key, verbLabels.key, toolbarNames.key, legacyLabels.key, numericAlignment.key, "lint"]);
  await expect(ruleRow(page, "lint")).toContainText("All lint rules for this change");
  await expect(ruleRow(page, "lint")).toContainText("stylelint 2 · eslint 1 · 2 commands");
  await expect(ruleRow(page, toolbarNames.key)).toContainText("toolbar · Judge · text missing");
  await expect(page.locator("[data-rule-key][aria-current='true']")).toHaveAttribute("data-rule-key", focusRing.key);

  // Probe detail (the first rule): evidence per observation, the failure reason, a re-run call and the why.
  const detail = page.getByRole("region", { name: "Rule detail" });
  const article = detail.getByRole("article", { name: focusRing.summary });
  await expect(article.getByRole("heading", { level: 2 })).toHaveText(focusRing.summary);
  // A rule without a plain-English explanation shows only its summary heading.
  assert.equal(await article.getByRole("heading", { level: 2 }).evaluate((heading) => heading.nextElementSibling), null);
  await expect(article).toContainText("1 of 6");
  await expect(article.getByRole("button", { name: "Previous rule" })).toBeDisabled();
  const observations = article.getByRole("region", { name: "Evidence" }).getByRole("list", { name: "Observations" });
  assert.deepEqual(await observations.locator(":scope > li").allTextContents(), ["toolbar-buttonfocus-ring@3Stamped", "row-action—Hand-written", "dialog-close—Missing"]);
  await expect(article.getByRole("region", { name: "Evidence" })).toContainText("probe focus-ring@3");
  await expect(article).toContainText("Why it failed");
  await expect(article).toContainText("Row actions lose their focus ring.");
  await expect(article.getByRole("region", { name: "Re-run locally" })).toContainText("probe.run('focus-ring', {\n  target: 'toolbar'\n})");
  await expect(article.getByRole("list", { name: "Why focus/visible-ring was recommended" })).toHaveText("Button:42 :57");
  await capture(page, "trace-rules");

  // Next rule: the judge failure, with its exact revision link, Clef's numbers and required text.
  await article.getByRole("button", { name: "Next rule" }).click();
  await expect(page).toHaveURL(new RegExp(`[?&]rule=${escapeRegExp(encodeURIComponent(verbLabels.key))}`));
  const verb = detail.getByRole("article", { name: verbLabels.summary });
  await expect(verb).toContainText("2 of 6");
  await expect(verb).toContainText("Judge · Clef");
  assert.equal(await verb.getByRole("link", { name: "buttons/verb-labels" }).getAttribute("href"), "/next/rules?project=web-app&set=rs-core&rule=buttons%2Fverb-labels&revision=rev-12");
  const clef = verb.getByRole("region", { name: "What Clef checks" });
  await expect(clef).toContainText("Clef chose no at 0.82 (threshold 0.70) · clef-synthetic");
  await expect(clef).toContainText("Buttons start with a verb.");
  assert.deepEqual(await verb.getByRole("region", { name: "Required text" }).getByRole("listitem").allTextContents(), ["primary-actionCaptured", "toolbarCaptured", "secondary-actionMissing"]);
  await expect(verb.getByRole("list", { name: "Why buttons/verb-labels was recommended" })).toHaveText("Button:42");
  await expect(verb.getByRole("region", { name: "Why it applied" })).toContainText("in KnowledgeBaseList.vue · core · rev rev-12");
  assert.deepEqual(await historyEvents(verb, "buttons/verb-labels"), ["recommended", "evidence", "verdict"]);
  await expect(verb.getByRole("list", { name: "History for buttons/verb-labels" })).toContainText("Evidence submitted (partial)");
  await expect(verb.getByRole("list", { name: "History for buttons/verb-labels" })).toContainText("Verdict: Fail");
  await expect(verb).not.toContainText("Graded against revision");

  // Keyboard: Tab reaches the selected row; arrows move the selection, the URL and focus, clamped at both ends.
  await title.click();
  await tabTo(page, ruleRow(page, verbLabels.key), "the selected rule row");
  await arrow(page, "ArrowDown", toolbarNames.key);
  await expect(page).toHaveURL(new RegExp(`[?&]rule=${escapeRegExp(encodeURIComponent(toolbarNames.key))}`));
  // Unverified judge: what blocks a verdict, and which required text is missing.
  const toolbar = detail.getByRole("article", { name: toolbarNames.summary });
  await expect(toolbar.getByRole("status")).toContainText("Clef couldn’t grade this — 1 of 2 required texts are missing");
  await expect(toolbar.getByRole("status")).toContainText("Capture toolbar-overflow with capture.readText, then resubmit to review_ui.");
  assert.deepEqual(await toolbar.getByRole("region", { name: "Required text" }).getByRole("listitem").allTextContents(), ["toolbar-primaryCaptured", "toolbar-overflowMissing"]);
  await expect(toolbar).not.toContainText("Why it failed");
  await capture(page, "trace-rules-unverified-judge");
  await arrow(page, "ArrowUp", verbLabels.key);
  await arrow(page, "ArrowUp", focusRing.key);
  await arrow(page, "ArrowUp", focusRing.key);
  await arrow(page, "ArrowDown", verbLabels.key);
  await arrow(page, "ArrowDown", toolbarNames.key);
  await arrow(page, "ArrowDown", legacyLabels.key);
  // A requested rule from a manifest: no rule set to link, no conditions, nothing recorded yet.
  const legacy = detail.getByRole("article", { name: legacyLabels.summary });
  await expect(legacy).toContainText("Not reviewed");
  await expect(legacy).toContainText("Requested");
  await expect(legacy.getByRole("link")).toHaveCount(0);
  await expect(legacy).toContainText("forms/visible-labels");
  await expect(legacy.getByRole("list", { name: "Why forms/visible-labels was recommended" })).toHaveText("Requested by IDin review_ui");
  await expect(legacy.getByRole("region", { name: "How it's checked" })).toContainText("What the agent checks");
  await expect(legacy).toContainText("No events recorded yet.");
  await arrow(page, "ArrowDown", numericAlignment.key);
  // Agent check graded against a newer revision than the trace recorded.
  const numeric = detail.getByRole("article", { name: numericAlignment.summary });
  await expect(numeric.getByRole("region", { name: "How it's checked" })).toContainText("Inspect numeric columns.");
  assert.match(await numeric.getByRole("link", { name: "tables/numeric-alignment" }).getAttribute("href") ?? "", /set=rs-app&rule=tables%2Fnumeric-alignment&revision=rev-20$/);
  assert.deepEqual(await historyEvents(numeric, "tables/numeric-alignment"), ["recommended", "delegated", "verdict"]);
  await expect(numeric.getByRole("list", { name: "History for tables/numeric-alignment" })).toContainText("Delegated (agent)");
  await expect(numeric).toContainText("Graded against revision rev-21, not rev-20; the rule was edited in between.");
  await capture(page, "trace-rules-revision-mismatch");
  await arrow(page, "ArrowDown", "lint");
  await arrow(page, "ArrowDown", "lint");
  await expect(page).toHaveURL(/[?&]rule=lint(&|$)/);

  // The lint batch: one command per tool, and the rules each covers.
  const batch = detail.getByRole("article", { name: "Run 2 commands to cover 3 lint rules" });
  await expect(batch).toBeVisible();
  // Rules with a tool and files merge into one command per linter over every file, as the agent runs them.
  await expect(batch.getByRole("region", { name: "stylelint" })).toContainText("pnpm exec stylelint 'src/kb/Other File.css' src/kb/list.css");
  await expect(batch.getByRole("region", { name: "stylelint" })).toContainText("· 2 rules");
  await expect(batch.getByRole("region", { name: "stylelint" })).toContainText("Passes when these report nothing: acorn/no-raw-hex, acorn/no-raw-px");
  await expect(batch.getByRole("region", { name: "eslint" })).toContainText("pnpm exec eslint src/kb/KnowledgeBaseList.vue");
  const covered = batch.getByRole("region", { name: "Rules covered" });
  await expect(covered).toContainText("Sorted by priority · 2 P2 · 1 P3");
  assert.deepEqual((await covered.getByRole("button").allTextContents()).map((text) => text.slice(0, 2)), ["P2", "P2", "P3"]);
  await capture(page, "trace-rules-lint-batch");
  // One rule from the batch opens its own lint detail.
  await covered.getByRole("button", { name: /Use color tokens instead of raw hex values/ }).click();
  await expect(page).toHaveURL(new RegExp(`[?&]rule=${escapeRegExp(encodeURIComponent(rawHex.key))}`));
  const hex = detail.getByRole("article", { name: rawHex.summary });
  await expect(hex.getByRole("region", { name: "How it's checked" })).toContainText("Run locally");
  await expect(hex.getByRole("region", { name: "How it's checked" })).toContainText("pnpm exec stylelint src/kb/list.css");
  await expect(hex.getByRole("list", { name: "Why color/no-raw-hex was recommended" })).toHaveText("Style change:7");
  assert.deepEqual(await historyEvents(hex, "color/no-raw-hex"), ["recommended", "delegated"]);
  await capture(page, "trace-rules-lint-rule");
  // A batched rule stands at the batch row's place in the list.
  await expect(hex).toContainText("6 of 6");

  // Outcome tiles filter the list through ?status=, clear the selection, and toggle off again.
  await tile(page, "Failed").click();
  await expect(tile(page, "Failed")).toHaveAttribute("aria-pressed", "true");
  await expect(page).toHaveURL(/[?&]status=fail(&|$)/);
  expect(new URL(page.url()).searchParams.get("rule")).toBeNull();
  await expect.poll(() => listGroups(page)).toEqual(["Failed rules"]);
  await expect.poll(() => rowKeys(page)).toEqual([focusRing.key, verbLabels.key]);
  await expect(detail.getByRole("heading", { level: 2 })).toHaveText(focusRing.summary);
  await expect(detail).toContainText("1 of 2");
  await capture(page, "trace-rules-failed");
  await tile(page, "Delegated").click();
  await expect(tile(page, "Failed")).toHaveAttribute("aria-pressed", "false");
  await expect.poll(() => rowKeys(page)).toEqual(["lint"]);
  await expect(detail.getByRole("heading", { level: 2 })).toHaveText("Run 2 commands to cover 3 lint rules");
  await tile(page, "Delegated").click();
  await expect(page).not.toHaveURL(/status=/);
  await expect(page.locator("[data-rule-key]")).toHaveCount(6);
  await page.goto(detailUrl("?status=unverified"));
  await expect(tile(page, "Unverified")).toHaveAttribute("aria-pressed", "true");
  await expect.poll(() => rowKeys(page)).toEqual([toolbarNames.key]);
  await tile(page, "Unverified").click();

  // Method, priority and text filters narrow the list; a lone lint rule is not batched.
  const method = page.getByRole("combobox", { name: "Method", exact: true });
  assert.deepEqual(await method.locator("option").allTextContents(), ["All", "Lint", "Probe", "Judge", "Agent check"]);
  await method.selectOption("judge");
  await expect.poll(() => rowKeys(page)).toEqual([verbLabels.key, toolbarNames.key]);
  await method.selectOption("");
  const pri = page.getByRole("combobox", { name: "Pri", exact: true });
  await pri.selectOption("P3");
  await expect.poll(() => rowKeys(page)).toEqual([numericAlignment.key, iconNames.key]);
  await pri.selectOption("");
  const filterRules = page.getByRole("searchbox", { name: "Filter rules" });
  await filterRules.fill("numbers");
  await expect.poll(() => rowKeys(page)).toEqual([numericAlignment.key]);
  await filterRules.fill("zzz");
  await expect(page.getByText("No rules match these filters.").first()).toBeVisible();
  await filterRules.fill("");
  await expect(page.locator("[data-rule-key]")).toHaveCount(6);
  await expectNoDocumentScroll(page, "the Rules tab");

  // Legacy ?why= for a recommended rule opens it in the Rules tab; Explain switches to the Skipped tab.
  await page.goto(detailUrl(`?why=${encodeURIComponent(verbLabels.key)}`));
  await expect(sectionTab(page, "Rules")).toHaveAttribute("aria-selected", "true");
  await expect(ruleRow(page, verbLabels.key)).toHaveAttribute("aria-current", "true");
  await expect(detail.getByRole("heading", { level: 2 })).toHaveText(verbLabels.summary);
  // The rule's explanation reads under its summary, beside the verdict.
  await expect(detail.getByRole("heading", { level: 2 }).locator("xpath=following-sibling::p[1]")).toHaveText(verbExplanation);
  await expect(detail).toContainText("Why it failed");
  await detail.getByRole("button", { name: "Explain buttons/verb-labels" }).click();
  await expect(page).toHaveURL(/[?&]tab=skipped(&|$)/);
  await expect(page).toHaveURL(new RegExp(`[?&]why=${escapeRegExp(encodeURIComponent(verbLabels.key))}`));
  await expect(sectionTab(page, "Skipped")).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("tabpanel")).toHaveAttribute("id", "trace-panel-skipped");
  const matched = page.getByRole("region", { name: "Explanation for buttons/verb-labels" });
  await expect(matched).toContainText("Why it applied");
  await expect(matched.getByRole("heading", { level: 2 }).locator("xpath=following-sibling::p[1]")).toHaveText(verbExplanation);
  await expect(matched).toContainText("Recommended: component Button matched (KnowledgeBaseList.vue:42).");
  await expect(matched.getByRole("list", { name: "Conditions checked" })).toContainText("Matched");
  await expect(matched.getByRole("list", { name: "Evidence for Button" })).toContainText("component Button, KnowledgeBaseList.vue:42, <AcornButton>");
  assert.equal(await matched.getByRole("link", { name: "Open rule conditions in Design rules" }).getAttribute("href"), "/next/rules?project=web-app&set=rs-core&rule=buttons%2Fverb-labels&revision=rev-12");
  await expectNoDocumentScroll(page, "the Skipped tab");

  // Skipped tab: grouped by reason, the first skipped rule explained by default.
  await page.goto(detailUrl("?tab=skipped"));
  const whyNot = page.getByRole("region", { name: "Why not?" });
  const skippedList = page.getByRole("tabpanel");
  await expect(skippedList).toContainText("3 rules were considered and skipped because their conditions didn’t match this change.");
  await expect.poll(() => skippedGroups(page)).toEqual(["Conditions not met", "Component not rendered", "Replaced by an earlier set"]);
  await expect(page.getByRole("region", { name: "Conditions not met" }).getByRole("button")).toHaveAccessibleName("Why not dialogs/escape-closes from core?");
  await expect(page.getByRole("region", { name: "Conditions not met" }).getByRole("button")).toContainText("needs Dialog or dialog");
  await expect(page.getByRole("region", { name: "Replaced by an earlier set" }).getByRole("button")).toContainText("replaced by core");
  await expect(page.getByRole("button", { name: "Why not dialogs/escape-closes from core?" })).toHaveAttribute("aria-current", "true");
  const escape = whyNot.getByRole("region", { name: "Explanation for dialogs/escape-closes" });
  await expect(escape).toContainText("Skipped · no match");
  assert.equal(await escape.getByRole("heading", { level: 2 }).evaluate((heading) => heading.nextElementSibling), null, "no explanation: the summary heading stands alone");
  await expect(escape).toContainText("Why it didn’t apply");
  await expect(escape).toContainText("0 of 2 matched");
  const escapeConditions = escape.getByRole("list", { name: "Conditions checked" });
  assert.deepEqual(await escapeConditions.locator(":scope > li").allTextContents(), [
    // The component miss is told by "What the change renders" below rather than repeated per condition.
    "ComponentDialogNot rendered",
    "SurfacedialogNot presentThe change affects table; not dialog."
  ]);
  await expect(escape).toContainText("What the change renders · 3 components");
  await capture(page, "trace-skipped");

  // Keyboard: reach a "Why not?" row and open it for the single-condition no_match rule.
  await title.click();
  const whyPrimaryCore = page.getByRole("button", { name: "Why not dialogs/primary-action from core?" });
  await tabTo(page, whyPrimaryCore, "Why not? on a skipped rule");
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(new RegExp(`[?&]why=${escapeRegExp(encodeURIComponent(primaryCore.key))}`));
  const noMatch = whyNot.getByRole("region", { name: "Explanation for dialogs/primary-action" });
  await expect(noMatch).toContainText("It only applies when the change renders Dialog. KnowledgeBaseList.vue doesn’t render it.");
  assert.deepEqual(await noMatch.getByRole("list", { name: "Conditions checked" }).locator(":scope > li").allTextContents(), ["ComponentDialogNot rendered"]);
  await expect(noMatch).toContainText("What the change renders · 3 components");
  await expect(noMatch).toContainText("Same rule ID elsewhere in this trace");
  await expect(noMatch).not.toContainText("Hidden by");
  await capture(page, "why-not-no-match");

  // Duplicate: hidden by the core revision, with a link to the winner and a way to explain the other set.
  await noMatch.getByRole("button", { name: "Explain dialogs/primary-action from app" }).click();
  await expect(page).toHaveURL(new RegExp(`[?&]why=${escapeRegExp(encodeURIComponent(primaryApp.key))}`));
  const duplicate = whyNot.getByRole("region", { name: "Explanation for dialogs/primary-action" });
  await expect(duplicate).toContainText("Skipped · duplicate");
  await expect(duplicate).toContainText("Skipped: core defines the same rule ID earlier in precedence order.");
  await expect(duplicate).toContainText("Hidden by core revision rev-3.");
  assert.equal(await duplicate.getByRole("link", { name: "Open the winning rule" }).getAttribute("href"), "/next/rules?project=web-app&set=rs-core&rule=dialogs%2Fprimary-action&revision=rev-3");
  await expect(duplicate).toContainText("Its conditions were not checked because the earlier rule took its place.");
  assert.equal(await duplicate.getByRole("link", { name: "Open rule conditions in Design rules" }).getAttribute("href"), "/next/rules?project=web-app&set=rs-app&rule=dialogs%2Fprimary-action&revision=rev-22");
  await expect(page.getByRole("button", { name: "Why not dialogs/primary-action from app?" })).toHaveAttribute("aria-current", "true");
  await capture(page, "why-not-duplicate");
  await duplicate.getByRole("button", { name: "Explain dialogs/primary-action from core" }).click();
  await expect(page).toHaveURL(new RegExp(`[?&]why=${escapeRegExp(encodeURIComponent(primaryCore.key))}`));
  await expect(whyNot.getByRole("region", { name: "Explanation for dialogs/primary-action" })).toContainText("Not rendered");

  // Search covers every considered rule, recommended ones included.
  const search = page.getByRole("searchbox", { name: "Search considered rules" });
  await search.fill("visible");
  await expect.poll(() => skippedGroups(page)).toEqual(["Recommended"]);
  assert.deepEqual(await page.getByRole("region", { name: "Recommended" }).getByRole("button").evaluateAll((buttons) => buttons.map((button) => button.getAttribute("aria-label"))),
    ["Why forms/visible-labels from example/web:design/rules.json applied", "Why focus/visible-ring from core applied"]);
  await search.fill("primary");
  await expect.poll(() => skippedGroups(page)).toEqual(["Component not rendered", "Replaced by an earlier set"]);
  await search.fill("zzz");
  await expect(skippedList).toContainText("No considered rule matches “zzz”.");
  await search.fill("");
  await expect.poll(() => skippedGroups(page)).toEqual(["Conditions not met", "Component not rendered", "Replaced by an earlier set"]);
  // A legacy ?why= for a skipped rule opens the Skipped tab; an unknown key says the trace did not consider it.
  await page.goto(detailUrl(`?why=${encodeURIComponent(escapeCloses.key)}`));
  await expect(sectionTab(page, "Skipped")).toHaveAttribute("aria-selected", "true");
  await expect(whyNot.getByRole("region", { name: "Explanation for dialogs/escape-closes" })).toBeVisible();
  await page.goto(detailUrl("?why=nothing%2Fhere%40rs-core"));
  await expect(whyNot).toContainText("This trace did not consider that rule.");

  // Tabs are reachable with the keyboard; the Change tab shows the change's facts and the components table.
  await page.goto(detailUrl());
  await title.click();
  await tabTo(page, sectionTab(page, "Change"), "the Change tab");
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/[?&]tab=change(&|$)/);
  await expect(sectionTab(page, "Change")).toHaveAttribute("aria-selected", "true");
  const facts = page.getByRole("complementary", { name: "Change facts" });
  await expect(facts).toContainText("KnowledgeBaseList.vue");
  await expect(facts).toContainText("src/kb/");
  await expect(facts).toContainText("list.css");
  await expect(facts).toContainText("2 more with no UI detected: src/kb/api.ts, src/kb/types.ts");
  await expect(facts).toContainText("Surfacestable");
  await expect(facts).toContainText("How the 8 rules were chosen");
  assert.deepEqual(await facts.locator("dl > div").allTextContents(), ["Matched a component3", "Matched a surface only1", "Matched a style change3", "Requested by ID1"]);
  await expect(facts).toContainText("Yes, a stylesheet changed");
  const components = page.getByRole("region", { name: "Components detected" });
  await expect(components).toContainText("3 components, 5 detections");
  const table = components.getByRole("table", { name: "Components detected" });
  const componentRows = table.locator("tbody tr");
  await expect(componentRows).toHaveCount(2);
  assert.deepEqual(await componentRows.evaluateAll((rows) => rows.map((row) => Array.from(row.children).map((cell) => (cell.textContent ?? "").trim()))), [
    ["Button", ":42", "2", "2 failed"],
    ["Table", "import :3:18+ table surface", "1", "1 unverified"]
  ]);
  await expect(components).toContainText("1 component triggered no rules: Icon");
  await expect(facts.getByRole("region", { name: "App map regions" })).toContainText("No app map was read");
  await capture(page, "trace-change");
  await expectNoDocumentScroll(page, "the Change tab");
  // A trace with an app map lists the regions it touched and the components no region owns.
  await page.goto(`${base}/next/rules/traces/trace-settings?tab=change`);
  const regions = page.getByRole("complementary", { name: "Change facts" }).getByRole("region", { name: "App map regions" });
  await expect(regions).toContainText("Question editor · drawer");
  await expect(regions).toContainText("Mode: Existing question");
  await expect(regions).toContainText("saves itself");
  await expect(page.getByRole("region", { name: "Components detected" })).toContainText("1 component has no owner in the app map");
  await expect(page.getByRole("region", { name: "Components detected" })).toContainText("Table at Audit.vue:12. No region in the app map lists this file. Likely owner: question-editor.");
  await capture(page, "trace-change-app-map");
  // Leaving the Skipped tab drops ?why=; the Rules tab comes back with its default selection.
  await page.goto(detailUrl(`?tab=skipped&why=${encodeURIComponent(primaryApp.key)}`));
  await sectionTab(page, "Rules").click();
  await expect(page).toHaveURL(/[?&]tab=rules(&|$)/);
  expect(new URL(page.url()).searchParams.get("why")).toBeNull();
  await expect(page.getByRole("region", { name: "Rule detail" })).toBeVisible();

  // The revision link opens that exact revision on the Rules page.
  await page.goto(detailUrl(`?rule=${encodeURIComponent(verbLabels.key)}`));
  await detail.getByRole("link", { name: "buttons/verb-labels" }).click();
  await expect(page).toHaveURL(/\/next\/rules\?project=web-app&set=rs-core&rule=buttons%2Fverb-labels&revision=rev-12$/);
  await expect(page.getByRole("button", { name: "Back to current" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Rule content" })).toContainText("Buttons start with a verb.");

  // A missing trace.
  await page.goto(`${base}/next/rules/traces/trace-gone`);
  await expect(page.getByText("This trace was not found.")).toBeVisible();
  await expect(page.getByRole("link", { name: "All rule traces" })).toHaveAttribute("href", "/next/rules/traces");
  await capture(page, "trace-missing");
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
  // The rule was recommended there, so ?why= opens it selected in the Rules tab.
  await expect(sectionTab(page, "Rules")).toHaveAttribute("aria-selected", "true");
  await expect(ruleRow(page, verbLabels.key)).toHaveAttribute("aria-current", "true");
  await expect(page.getByRole("region", { name: "Rule detail" }).getByRole("heading", { level: 2 })).toHaveText(verbLabels.summary);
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
    ["trace-rules-narrow", "/next/rules/traces/trace-kb", page.getByRole("region", { name: "Rule detail" }).getByRole("heading", { level: 2 })],
    ["trace-lint-batch-narrow", "/next/rules/traces/trace-kb?rule=lint", page.getByRole("region", { name: "Rules covered" })],
    ["trace-change-narrow", "/next/rules/traces/trace-kb?tab=change", page.getByRole("table", { name: "Components detected" })],
    ["rules-recent-traces-narrow", "/next/rules?project=web-app&set=rs-core&rule=buttons%2Fverb-labels", page.getByRole("list", { name: "Recent traces" })]
  ];
  // Every page is measured before failing, so one run names all of them.
  const failures: string[] = [];
  for (const [name, route, ready] of pages) {
    await page.goto(`${base}${route}`);
    await expect(ready).toBeVisible();
    await capture(page, name);
    const extra = await sidewaysScroll(page);
    if (extra > shell) failures.push(`${route} scrolls sideways by ${extra}px at 390px; the shell alone scrolls ${shell}px`);
    const pane = await paneOverflow(page);
    if (pane > 1) failures.push(`${route} is ${pane}px wider than the content pane at 390px: ${(await paneOverflowers(page)).join("; ")}`);
  }
  assert.deepEqual(failures, [], `sideways overflow at 390px:\n${failures.join("\n")}`);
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
