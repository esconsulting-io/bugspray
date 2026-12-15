/**
 * End to end, the way a coding agent in a consuming repository runs the pre-PR UI review:
 *
 *   1. describe the change with the plugin script (git diff -> changedFiles, components, surfaces, styleChanged), given the
 *      project's get_ui_change_detection response with --detection
 *   2. select_ui_rules through the real MCP handler, with the manifest submitted as content
 *   3. run every selected canonical probe with the plugin's probe module against the served fixture app
 *   4. collect the visible text and images the selected judge rules ask for
 *   5. review_ui with the same change, manifest and traceId; Clef is stubbed
 *   6. read the rule trace back: screen, match evidence with file and line, a missed rule, the attached verdicts
 *
 * The fixture's `/records/broken` page deletes without confirmation (the seeded bug); `/records/working` asks
 * first. The plugin module is imported from plugins/bugspray/skills/review-ui-before-push/probes, exactly as a consumer would.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { chromium, type Page } from "@playwright/test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { UI_REVIEW_PROJECT_LINK_PATH, uiReviewProjectLinkSnippet } from "../../shared/design-rule-sets.js";
import { canonicalProbes, ruleSelectionChangeSchema } from "../../shared/design-rules.js";
import { ACORN_DETECTION, ACORN_LINT_PACKAGE, type UiChangeDetectionResponse } from "../../shared/ui-change-detection.js";
import type { UiRuleTrace } from "../../shared/ui-rule-traces.js";
import { createSqliteCatalogStore, initializeCatalog } from "./catalog-sqlite.js";
import { initializeDesignRules } from "./design-rules-sqlite.js";
import { listenSelfCheckApp } from "./mcp-gateway-self-check-helpers.js";
import { createHostedUiReview } from "./ui-review-hosted.js";
import { createUiRuleTraces } from "./ui-rule-traces.js";
import { serveUiReviewMcp } from "./ui-review-self-check-helpers.js";
import { fixtureManifestSource, uiReviewFixtureApp, uiReviewFixtureManifest, uiReviewFixtureManifestProjects } from "./ui-review-fixture.js";
// The consumer-facing module, not the server source it is generated from.
import { createUiReviewCapture, createUiReviewProbes } from "../../../plugins/bugspray/skills/review-ui-before-push/probes/bugspray-probes.mjs";

const repoRoot = path.resolve(import.meta.dirname, "../../..");
const describeScript = path.join(repoRoot, "plugins/bugspray/skills/review-ui-before-push/scripts/describe-ui-change.mjs");

const before = `<script setup lang="ts">
import { AcornButton } from '@esconsulting-io/acorn-ui-vue'
</script>
<template>
  <section class="records"><h1>Webhooks</h1></section>
</template>
<style scoped>
.records { display: grid; }
</style>
`;
// The change: a Delete action with a confirmation, plus a layout tweak in the <style> block.
const after = `<script setup lang="ts">
import { AcornButton, AcornConfirmationDialog } from '@esconsulting-io/acorn-ui-vue'
import type { AcornTableProps } from '@esconsulting-io/acorn-ui-vue'
</script>
<template>
  <section class="records"><h1>Webhooks</h1>
    <AcornButton variant="danger"><button type="button">Delete</button></AcornButton>
    <AcornConfirmationDialog title="Delete Inbound webhooks?" />
  </section>
</template>
<style scoped>
.records { display: grid; gap: var(--acorn-space-md); }
</style>
`;

const described = await describeInScratchRepository();
const { change } = described;
assert.deepEqual([described.project, described.repository], ["acorn-app", "acme/webhooks"], "project and repository come from the project link and origin");
const webhooksView = "src/views/Webhooks.vue";
assert.deepEqual(change, {
  changedFiles: [webhooksView, "src/views/webhooks.ts"],
  components: ["Button", "ConfirmationDialog"],
  surfaces: ["dialog"],
  styleChanged: true,
  screen: { name: "/webhooks", file: webhooksView },
  detections: [
    { kind: "component", name: "Button", file: webhooksView, line: 2, match: "import { AcornButton }" },
    { kind: "component", name: "Button", file: webhooksView, line: 7, match: "<AcornButton>" },
    { kind: "component", name: "ConfirmationDialog", file: webhooksView, line: 2, match: "import { AcornConfirmationDialog }" },
    { kind: "component", name: "ConfirmationDialog", file: webhooksView, line: 8, match: "<AcornConfirmationDialog>" },
    { kind: "surface", name: "dialog", via: "ConfirmationDialog", file: webhooksView, line: 2, match: "import { AcornConfirmationDialog }" },
    { kind: "style", name: "style", file: webhooksView, line: 12, match: ".records { display: grid; gap: var(--acorn-space-md); }" }
  ],
  lintPackages: [{ name: ACORN_LINT_PACKAGE, version: "0.80.0", source: "package.json" }],
  packageManager: "pnpm",
  detectionSource: { source: "project", preset: "acorn", scope: "changed_lines" }
}, "type-only imports (AcornTableProps) are not components; ConfirmationDialog implies the dialog surface; every detection cites file and line");

const app = await listenSelfCheckApp(uiReviewFixtureApp);
const browser = await chromium.launch();
let client: Client | undefined;
let closeMcp: (() => Promise<void>) | undefined;
try {
  // Clef stub: answers the staged destructive-copy rule from the text it is given.
  const ai = { async run(model: string, input: { state: string; questions: Record<string, unknown> }) {
    assert.equal(model, "@cf/cloudflare/clef");
    const state = JSON.parse(input.state) as Record<string, string>;
    const names = /permanently/.test(state["confirmation-body"] ?? "") && /webhook/i.test(state["action-label"] ?? "");
    return { model: "stub-clef", answers: {
      ...(input.questions.applies ? { applies: { type: "noul", noul: 0.96 } } : {}),
      criterion: { type: "choice", choice: names ? "pass" : "fail", confidence: 0.92 }
    } };
  } };
  const traceDb = new DatabaseSync(":memory:");
  initializeCatalog(traceDb);
  initializeDesignRules(traceDb);
  const traces = createUiRuleTraces(createSqliteCatalogStore(traceDb), { principal: "service:e2e" });
  const review = createHostedUiReview({ AI: ai, BUGSPRAY_UI_REVIEW_PROJECTS: JSON.stringify(uiReviewFixtureManifestProjects) }, { traces });
  assert.equal(createHostedUiReview({}), undefined, "no env var and no rule source: the tools stay unregistered");
  assert(review);
  const endpoint = await serveUiReviewMcp(review);
  closeMcp = endpoint.close;
  client = new Client({ name: "ui-review-e2e", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(endpoint.url));

  const manifests = [{ repository: fixtureManifestSource.repository, content: JSON.stringify(uiReviewFixtureManifest) }];
  const tool = async <T>(name: string, args: Record<string, unknown>) => {
    const result = await client!.callTool({ name, arguments: args });
    assert(!result.isError, JSON.stringify(result.content));
    return result.structuredContent as T;
  };

  // 2. Which rules apply: decided by the manifest's appliesTo, not by the agent.
  type Selected = { id: string; instructions: { probeId?: string; canonical?: boolean; command?: string | null } };
  // project, repository and change are passed exactly as the script printed them.
  const selection = await tool<{ project: string; repository: string; traceId: string; lint: { rules: number; commands: { command: string }[] } | null; tiers: Record<"lint" | "probe" | "judge" | "agent", Selected[]>; collect: { text: string[]; images: string[] } }>(
    "select_ui_rules", { ...described, manifests });
  assert.deepEqual([selection.project, selection.repository], [described.project, described.repository]);
  const tierIds = Object.fromEntries(Object.entries(selection.tiers).map(([tier, rules]) => [tier, rules.map(rule => rule.id)]));
  assert.deepEqual(tierIds, {
    lint: ["composition/native-link-and-button-semantics", "visual-design/approved-palette-only"],
    probe: ["composition/dismissal-returns-focus-to-opener", "layout/no-workspace-horizontal-overflow", "workflows/irreversible-action-requires-confirmation"],
    judge: ["information-clarity/destructive-action-names-target-and-consequence"],
    agent: ["workflows/inventory-required-behaviors-first"]
  }, "appliesTo is OR-ed: Button selects the destructive probe, the dialog surface the focus probe, the style change the overflow probe; no Table means no row probe");
  // The lint tier is one step: a command per linter, run once; the listed lint rules carry no command of their own.
  assert.deepEqual(selection.lint?.commands.map(item => item.command), ["pnpm exec eslint src/views/Webhooks.vue src/views/webhooks.ts", "pnpm exec stylelint src/views/Webhooks.vue"]);
  assert.equal(selection.lint?.rules, selection.tiers.lint.length);
  assert.equal(selection.tiers.lint[1].instructions.command, undefined);
  assert.deepEqual(selection.collect.text, ["action-label", "confirmation-body"]);
  assert.deepEqual(selection.collect.images, ["confirmation"]);

  // 3 + 4. Run what was selected on each variant of the screen.
  const page = await browser.newPage();
  const verdicts: Record<string, Record<string, string>> = {};
  for (const variant of ["working", "broken"] as const) {
    const evidence = await collectEvidence(page, `${app.baseUrl}/records/${variant}`, selection.tiers.probe, selection.collect);
    // 5. Grade.
    type Graded = { project: string; repository: string; traceId: string; results: { id: string; verdict: string; reason?: string }[]; delegated: { lint: { id: string }[]; agent: { id: string }[] };
      ruleSources: { provenance: string }[] };
    const graded: Graded = await tool<Graded>("review_ui", { ...described, evidence, manifests, traceId: selection.traceId });
    assert.deepEqual([graded.project, graded.repository], [described.project, described.repository]);
    assert.equal(graded.traceId, selection.traceId, "review_ui appends to the trace select_ui_rules created");
    assert.deepEqual(graded.delegated.lint.map(rule => rule.id), tierIds.lint, "lint and agent rules come back for the agent to run itself");
    assert.deepEqual(graded.delegated.agent.map(rule => rule.id), tierIds.agent);
    assert.equal(graded.ruleSources[0].provenance, "submitted");
    verdicts[variant] = Object.fromEntries(graded.results.map(result => [result.id, result.verdict]));
  }
  assert.deepEqual(verdicts.working, {
    "composition/dismissal-returns-focus-to-opener": "pass",
    "layout/no-workspace-horizontal-overflow": "pass",
    "workflows/irreversible-action-requires-confirmation": "pass",
    "information-clarity/destructive-action-names-target-and-consequence": "pass"
  });
  await assertTrace(await traces.get(selection.traceId), tierIds, app.baseUrl, traceDb);
  assert.deepEqual(verdicts.broken, {
    // Delete never opens a dialog and the button disappears with the row, so focus return cannot be measured.
    "composition/dismissal-returns-focus-to-opener": "unverified",
    "layout/no-workspace-horizontal-overflow": "pass",
    // The seeded bug: Delete removes the row immediately.
    "workflows/irreversible-action-requires-confirmation": "fail",
    // No confirmation appears, so there is no copy to judge; that is reported, not passed.
    "information-clarity/destructive-action-names-target-and-consequence": "unverified"
  });

  // 6. The agent reports its lint run and dismisses a rule its diff cannot affect: both become verdicts reported by
  // the agent, the dismissed probe is not evaluated, and a lint rule cannot be dismissed.
  {
    const evidence = await collectEvidence(page, `${app.baseUrl}/records/working`, selection.tiers.probe, selection.collect);
    type Reported = { results: { id: string; verdict: string; reason?: string; reportedBy?: string }[]; delegated: { lint: { id: string }[]; agent: { id: string }[] }; notices: string[] };
    const reported = await tool<Reported>("review_ui", { ...described, evidence, manifests, traceId: selection.traceId,
      lint: [{ tool: "stylelint", failingRules: ["acorn/no-raw-color"] }],
      dismissed: [
        { ruleId: "composition/dismissal-returns-focus-to-opener", reason: "The diff adds no dismissible surface with its own opener." },
        { ruleId: "composition/native-link-and-button-semantics", reason: "Lint rules are not the agent's to dismiss." }
      ] });
    const byResult = new Map(reported.results.map(result => [result.id, result]));
    assert.deepEqual(byResult.get("composition/dismissal-returns-focus-to-opener"),
      { ...byResult.get("composition/dismissal-returns-focus-to-opener"), verdict: "not_applicable", reportedBy: "agent", reason: "Dismissed by the agent: The diff adds no dismissible surface with its own opener." });
    assert.equal(byResult.get("visual-design/approved-palette-only")?.verdict, "fail");
    assert.equal(byResult.get("visual-design/approved-palette-only")?.reportedBy, "agent");
    assert.deepEqual(reported.delegated.lint.map(rule => rule.id), ["composition/native-link-and-button-semantics"], "eslint was not reported, so its rule stays delegated");
    assert(reported.notices.some(notice => notice.startsWith("composition/native-link-and-button-semantics is a lint rule and was not dismissed")), JSON.stringify(reported.notices));
    const after = await traces.get(selection.traceId);
    const focus = after.rules.find(rule => rule.ruleId === "composition/dismissal-returns-focus-to-opener")!;
    assert.equal(focus.verdict, "not_applicable");
    const last = focus.timeline.at(-1);
    assert(last?.kind === "verdict" && last.reportedBy === "agent" && focus.timeline.filter(event => event.kind === "evidence").length === 2, "a dismissed probe records no evidence");
  }

  // Exercise additional canonical helpers through review_ui with explicit rule IDs.
  const extra = { version: 1, owner: "acorn-ui", rules: [
    { id: "workflows/failed-load-is-not-shown-as-empty", summary: "A failed request is not shown as an empty result.", source: "workflows.md#design-reachable-states",
      priority: "P1", enforcement: "probe", appliesTo: { components: ["EmptyState", "DataTable", "Collection"], surfaces: ["table", "collection", "detail"] },
      probe: { id: "failed-load-shows-error", steps: "Load the region with its data request forced to fail.", expect: [
        { observation: "error-state-with-retry", state: "visible", before: false, after: true },
        { observation: "empty-state", state: "visible", before: false, after: false }] } },
    uiReviewFixtureManifest.rules.find(rule => rule.id === "layout/no-workspace-horizontal-overflow")
  ] };
  const extraManifests = [{ repository: fixtureManifestSource.repository, content: JSON.stringify(extra) }];
  for (const variant of ["working", "broken"] as const) {
    await page.goto(`${app.baseUrl}/workspace/${variant}`);
    const capture = createUiReviewCapture(page, "Sources", "sources");
    const probes = createUiReviewProbes(capture, 300);
    await probes.run("failed-load-shows-error", { failRequest: "**/api/sources", load: async () => { await page.goto(`${app.baseUrl}/sources/${variant}`); },
      errorState: page.getByRole("alert"), emptyState: page.getByText("No sources yet.") });
    await page.goto(`${app.baseUrl}/workspace/${variant}`);
    await probes.run("no-horizontal-overflow", { workspace: page.locator("#workspace") });
    type Graded = { results: { id: string; verdict: string }[] };
    const graded: Graded = await tool<Graded>("review_ui", { project: "acorn-app", evidence: await capture.evidence(),
      ruleIds: extra.rules.map(rule => rule!.id), manifests: extraManifests });
    verdicts[`${variant}-extra`] = Object.fromEntries(graded.results.map(result => [result.id, result.verdict]));
  }
  assert.deepEqual(verdicts["working-extra"], { "workflows/failed-load-is-not-shown-as-empty": "pass", "layout/no-workspace-horizontal-overflow": "pass" });
  assert.deepEqual(verdicts["broken-extra"], { "workflows/failed-load-is-not-shown-as-empty": "fail", "layout/no-workspace-horizontal-overflow": "fail" });

  const gapRule = {
    id: "standalone/separate-settings-actions-from-fields",
    summary: "Separate standalone settings actions from fields with at least the small spacing token.",
    source: "SKILL.md#settings-section-composition", priority: "P2", enforcement: "probe",
    appliesTo: { regions: [{ facts: { settingsActions: "standalone" } }] },
    probe: { id: "settings-action-gap", steps: "Measure the nearest field and standalone action at desktop and mobile widths." }
  };
  const gapManifests = [{ repository: fixtureManifestSource.repository,
    content: JSON.stringify({ version: 1, owner: "acorn-ui", rules: [gapRule] }) }];
  const gapTarget = { file: webhooksView, view: "/webhooks", region: "settings", name: "Edit settings", kind: "drawer",
    mode: { id: "edit", name: "Edit settings" } };
  for (const [facts, matches] of [[{ settingsActions: "standalone" }, true], [{ settingsActions: "integrated" }, false]] as const) {
    const result: { tiers: { probe: Selected[] } } = await tool("select_ui_rules", {
      project: "acorn-app",
      change: { ...change, appMap: { path: ".bugspray/app-map.json", regions: 1 }, targets: [{ ...gapTarget, facts }] },
      manifests: gapManifests
    });
    assert.deepEqual(result.tiers.probe.map(rule => [rule.id, rule.instructions.probeId, rule.instructions.canonical]),
      matches ? [[gapRule.id, "settings-action-gap", true]] : []);
  }

  const gapCases = [
    { css: "", expected: "pass", gaps: [8, 8] },
    { css: "@media (max-width: 500px) { section { gap: 0 } }", expected: "fail", gaps: [8, 0] },
    { css: "section { flex-direction: row; gap: 0 }", expected: "fail", gaps: [0, 0] },
    { css: "@media (max-width: 500px) { button { display: none } }", expected: "unverified", gaps: [8, undefined] },
    { css: ":root { --acorn-space-sm: initial }", expected: "unverified", gaps: [undefined, undefined] }
  ];
  for (const { css, expected, gaps } of gapCases) {
    await page.setContent(`<style>:root { --acorn-space-sm: 8px } section { display: flex; flex-direction: column;
      align-items: start; gap: 8px } ${css}</style><section><label for="settings-field">Failure message</label>
      <textarea id="settings-field"></textarea><button disabled>Reset to default</button></section>`);
    const original = page.viewportSize();
    const capture = createUiReviewCapture(page, "Edit settings", "settings-action-gap");
    await createUiReviewProbes(capture, 0).run("settings-action-gap", {
      field: page.getByRole("textbox", { name: "Failure message" }),
      action: page.getByRole("button", { name: "Reset to default" }).describe("Settings action label ".repeat(12))
    });
    assert.deepEqual(page.viewportSize(), original, "settings action probe restores the caller's viewport");
    const evidence = await capture.evidence();
    assert.deepEqual(evidence.observations.map(item => item.probe?.facts?.gapPx), gaps);
    const graded = await tool<{ results: { id: string; verdict: string }[]; feedback: { text: string } }>("review_ui", {
      project: "acorn-app", ruleIds: [gapRule.id], evidence, manifests: gapManifests
    });
    assert.equal(graded.results.find(item => item.id === gapRule.id)?.verdict, expected, css);
    if (css.includes("gap: 0") && css.startsWith("@media")) {
      assert.match(graded.feedback.text, /standalone settings action sits too close to a field on mobile/);
    }
  }

  const dismissalRule = {
    id: "workflows/one-dismissal-control", summary: "Each surface offers one control that only dismisses it.",
    source: "workflows.md#make-actions-and-outcomes-clear", priority: "P1", enforcement: "probe",
    appliesTo: { components: ["Dialog", "Drawer", "Panel", "ConfirmationDialog"], surfaces: ["dialog"] },
    probe: { id: "redundant-dismissal-controls", steps: "Compare Close and every peer action from the same draft or operation state.",
      expect: canonicalProbes["redundant-dismissal-controls"].expect }
  };
  const dismissalManifests = [{ repository: fixtureManifestSource.repository,
    content: JSON.stringify({ version: 1, owner: "acorn-ui", rules: [dismissalRule] }) }];
  const { tiers } = await tool<{ tiers: { probe: Selected[] } }>("select_ui_rules", { project: "acorn-app", change, manifests: dismissalManifests });
  assert.deepEqual(tiers.probe.map(rule => [rule.id, rule.instructions.probeId, rule.instructions.canonical]),
    [[dismissalRule.id, "redundant-dismissal-controls", true]]);

  const dismissalVerdicts = {
    working: "pass", broken: "fail", "only-close": "pass", "unmatched-baseline": "unverified", "missing-effects": "unverified"
  };
  type DismissalReview = { results: { id: string; verdict: string }[]; feedback: { text: string } };
  for (const [variant, expected] of Object.entries(dismissalVerdicts)) {
    const capture = createUiReviewCapture(page, "Review delivery changes", "delivery");
    let attempts = 0;
    await createUiReviewProbes(capture, 0).run("redundant-dismissal-controls", {
      surface: page.getByRole("dialog", { name: "Review delivery changes" }),
      close: page.locator("#close"),
      actions: variant === "only-close" ? [] : ["#discard", "#cancel", "#review", "#history", "#apply"].map(selector => page.locator(selector)),
      effects: (variant === "missing-effects" ? ["#missing"] : ["#draft", "#saved", "#status"]).map(selector => page.locator(selector)),
      reset: async () => {
        const fixture = variant === "working" || variant === "only-close" ? variant : "broken";
        await page.goto(`${app.baseUrl}/dismissal/${fixture}`);
        if (++attempts > 1 && variant === "unmatched-baseline") {
          await page.locator("#draft").evaluate(input => { (input as HTMLInputElement).value = "Daily"; });
        }
      }
    });
    const evidence = await capture.evidence();
    const graded: DismissalReview = await tool<DismissalReview>("review_ui", {
      project: "acorn-app", change, evidence, manifests: dismissalManifests
    });
    assert.equal(graded.results.find(rule => rule.id === dismissalRule.id)?.verdict, expected, variant);
    if (variant === "broken") {
      assert.match(evidence.observations[0].target, /#apply/, "the same label represents a save in working and a duplicate dismissal in broken");
      assert.match(graded.feedback.text, /Two controls close the same surface with the same outcome/);
    }
  }

  const fadeRule = {
    id: "standalone/drawer-headers-fade-on-scroll",
    summary: "Fade the bottom of the drawer header when the body is scrolled.",
    source: "layout.md#drawer-headers",
    priority: "P2",
    enforcement: "probe",
    probe: { id: "drawer-header-scroll-fade", steps: "Scroll the open drawer body and return to the top." }
  };
  const fadeManifests = [{ repository: fixtureManifestSource.repository,
    content: JSON.stringify({ version: 1, owner: "acorn-ui", rules: [fadeRule] }) }];
  const fadeSelection = await tool<{ tiers: { probe: Selected[] } }>("select_ui_rules", {
    project: "acorn-app", change, manifests: fadeManifests
  });
  assert.deepEqual(fadeSelection.tiers.probe.map(rule => [rule.id, rule.instructions.probeId, rule.instructions.canonical]),
    [[fadeRule.id, "drawer-header-scroll-fade", true]]);
  const capture = createUiReviewCapture(page, "Edit Priority", "drawer-fade");
  const fadeProbe = createUiReviewProbes(capture, 60);
  for (const [variant, expected] of [
    ["working", "pass"], ["fits", "unverified"], ["missing", "fail"], ["always-on", "fail"],
    ["unpainted", "fail"], ["transparent", "fail"], ["opaque", "fail"],
    ["outside-body", "fail"], ["clipped", "fail"], ["forced-colors", "unverified"]
  ]) {
    const backgrounds: Record<string, string> = {
      unpainted: "none",
      transparent: "linear-gradient(rgba(240, 240, 240, 0), transparent)",
      opaque: "linear-gradient(white, white)",
    };
    await page.emulateMedia({ forcedColors: variant === "forced-colors" ? "active" : "none" });
    await page.setContent(`<style>
      header { position: relative; height: 32px; z-index: 1; overflow: ${variant === "clipped" ? "hidden" : "visible"}; }
      [data-acorn-header-fade] { position: absolute; top: 100%; width: 100%; height: 16px;
        left: ${variant === "outside-body" ? "100%" : "0"}; background: ${backgrounds[variant] ?? "linear-gradient(white, transparent)"}; }
      #body { height: 100px; overflow: auto; }
    </style>
    <section role="dialog">
      <header>Edit Priority${variant === "missing" ? "" : `<span data-acorn-header-fade ${variant === "always-on" ? "" : "hidden"}></span>`}</header>
      <div id="body"><div style="height: ${variant === "fits" ? 50 : 360}px">Choices</div></div>
    </section>`);
    const scroller = page.locator("#body");
    if (variant !== "always-on" && variant !== "missing") {
      await page.evaluate(() => {
        const body = document.querySelector("#body")!;
        const fade = document.querySelector<HTMLElement>("[data-acorn-header-fade]")!;
        body.addEventListener("scroll", () => { fade.hidden = body.scrollTop === 0; });
      });
    }
    if (variant === "working") await scroller.evaluate(element => { element.scrollTop = 20; });

    await fadeProbe.run("drawer-header-scroll-fade", { header: page.locator("header"), scroller });
    const graded = await tool<{ results: { verdict: string }[] }>("review_ui", {
      project: "acorn-app", evidence: await capture.evidence(), ruleIds: [fadeRule.id], manifests: fadeManifests
    });
    assert.equal(graded.results[0]?.verdict, expected, variant);
    assert.equal(await scroller.evaluate(element => element.scrollTop), variant === "working" ? 20 : 0, variant);
  }

  console.log(JSON.stringify({ change, selected: tierIds, verdicts }, null, 2));
  console.log("ui review end-to-end self-check passed");
} finally {
  await client?.close();
  await closeMcp?.();
  await browser.close();
  app.server.close();
}

/** The trace one run leaves behind, read top-down the way the trace page shows it. */
async function assertTrace(trace: UiRuleTrace, tierIds: Record<string, string[]>, baseUrl: string, db: DatabaseSync) {
  assert.equal(trace.origin, "select");
  assert.deepEqual(trace.screen, { name: "/webhooks", file: "src/views/Webhooks.vue" }, "traces are grouped by the screen the agent passed");
  const byId = new Map(trace.rules.map(rule => [rule.ruleId, rule]));
  const recommended = trace.rules.filter(rule => rule.explanation.outcome === "recommended").map(rule => rule.ruleId).sort();
  assert.deepEqual(recommended, Object.values(tierIds).flat().sort(), "the trace recommends exactly what select_ui_rules returned");
  assert.equal(trace.counts.recommended, recommended.length);
  assert.equal(trace.counts.considered, trace.rules.length);

  // Match evidence cites the file and line describe-ui-change found.
  const destructive = byId.get("workflows/irreversible-action-requires-confirmation")!;
  const button = destructive.explanation.conditions.find(condition => condition.kind === "component" && condition.value === "Button")!;
  assert(button.matched);
  assert(button.evidence.some(item => item.file === "src/views/Webhooks.vue" && item.line === 7 && /<AcornButton>/.test(item.text)), JSON.stringify(button.evidence));
  const focus = byId.get("composition/dismissal-returns-focus-to-opener")!;
  assert(focus.explanation.conditions.some(condition => condition.kind === "surface" && condition.matched && condition.evidence.some(item => item.line === 2)), "the dialog surface cites the component that implied it");

  // The row probe needs a Table; none was rendered, so it was skipped with what was checked.
  const row = byId.get("workflows/actionable-row-opens-record")!;
  assert.equal(row.explanation.outcome, "no_match");
  assert(row.explanation.conditions.length && row.explanation.conditions.every(condition => !condition.matched && condition.checked), JSON.stringify(row.explanation));
  assert.equal(row.timeline.length, 0, "a skipped rule has no timeline");

  // Timeline: recommended, then evidence and verdict for each review_ui call (working, then broken).
  assert.deepEqual(destructive.timeline.map(event => event.kind), ["recommended", "evidence", "verdict", "evidence", "verdict"]);
  const destructiveEvidence = destructive.timeline.find(event => event.kind === "evidence");
  assert(destructiveEvidence?.kind === "evidence" && destructiveEvidence.observations.length && destructiveEvidence.observations.every(item => item.stamped && item.probe?.id === "destructive-opens-confirmation"));
  assert.equal(destructive.verdict, "fail", "the latest verdict is the broken variant's");
  const judge = byId.get("information-clarity/destructive-action-names-target-and-consequence")!;
  const judged = judge.timeline.find(event => event.kind === "verdict");
  assert(judged?.kind === "verdict" && judged.verdict === "pass" && judged.judge?.confidence === 0.92 && judged.judge.model === "stub-clef", JSON.stringify(judged));
  const judgeEvidence = judge.timeline.find(event => event.kind === "evidence");
  assert(judgeEvidence?.kind === "evidence" && judgeEvidence.text.includes("confirmation-body") && judgeEvidence.images.includes("confirmation"));
  assert.deepEqual(byId.get("workflows/inventory-required-behaviors-first")!.timeline.map(event => event.kind), ["recommended", "delegated", "delegated"]);
  assert.equal(trace.counts.failed, 1, "failed counts the latest verdicts, not every review_ui call");
  for (const event of trace.rules.flatMap(rule => rule.timeline)) assert(Date.parse(event.at), "every event is timestamped");

  // Privacy: no localhost URL, visible text sent to Clef, or screenshot is stored.
  const stored = JSON.stringify(["ui_rule_traces", "ui_rule_trace_rules", "ui_rule_trace_events"].map(table => db.prepare(`SELECT * FROM ${table}`).all()));
  for (const secret of [new URL(baseUrl).host, "127.0.0.1", "localhost", "permanently", "iVBOR"]) assert(!stored.includes(secret), `trace rows must not contain ${secret}`);
}

/** What the agent writes per screen: locators for each selected probe, then the requested text and images. */
async function collectEvidence(page: Page, url: string, probes: { instructions: { probeId?: string; canonical?: boolean } }[], collect: { text: string[]; images: string[] }) {
  await page.goto(url);
  const capture = createUiReviewCapture(page, "Webhooks", "records");
  const run = createUiReviewProbes(capture, 300);
  const trigger = page.getByRole("button", { name: "Delete", exact: true });
  const confirmation = page.getByRole("dialog", { name: "Delete Inbound webhooks?" });
  for (const { instructions } of probes) {
    assert(instructions.canonical, `${instructions.probeId} has a plugin helper`);
    // Each probe starts from the loaded screen.
    await page.goto(url);
    if (instructions.probeId === "destructive-opens-confirmation") {
      await run.run("destructive-opens-confirmation", { trigger, confirmation, targetRecord: page.getByRole("row", { name: /Inbound webhooks/ }) });
    } else if (instructions.probeId === "dismiss-returns-focus") {
      await run.run("dismiss-returns-focus", { launcher: trigger, dialog: confirmation, dismiss: confirmation.getByRole("button", { name: "Cancel" }) });
    } else if (instructions.probeId === "no-horizontal-overflow") {
      await run.run("no-horizontal-overflow", { workspace: page.locator("body") });
    } else {
      assert.fail(`No locators for probe ${instructions.probeId}`);
    }
  }
  await page.goto(url);
  await trigger.click();
  const text: Record<string, () => ReturnType<Page["locator"]>> = {
    "action-label": () => confirmation.getByRole("button", { name: "Delete webhook" }),
    "confirmation-body": () => confirmation.locator("#confirm-body")
  };
  for (const id of collect.text) await capture.readText(id, text[id]());
  for (const id of collect.images) await capture.readImage(id, confirmation);
  return capture.evidence();
}

async function describeInScratchRepository() {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bugspray-ui-change-"));
  try {
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Bugspray", "-c", "user.email=self-check@bugspray.invalid", ...args], { cwd: directory, encoding: "utf8" });
    git("init", "--quiet", "--initial-branch=main");
    await mkdir(path.join(directory, "src/views"), { recursive: true });
    await writeFile(path.join(directory, "src/views/Webhooks.vue"), before);
    await writeFile(path.join(directory, "README.md"), "fixture\n");
    await writeFile(path.join(directory, "package.json"), JSON.stringify({ packageManager: "pnpm@9.15.0", devDependencies: { [ACORN_LINT_PACKAGE]: "^0.80.0" } }));
    // The project link names the env-configured project this e2e reviews against.
    await mkdir(path.join(directory, ".bugspray"));
    await writeFile(path.join(directory, UI_REVIEW_PROJECT_LINK_PATH), uiReviewProjectLinkSnippet("acorn-app"));
    git("add", ".");
    git("commit", "--quiet", "-m", "base");
    git("remote", "add", "origin", "https://github.com/acme/webhooks.git");
    // What get_ui_change_detection returns for a project configured with the Acorn preset, piped in as the agent does.
    const response: UiChangeDetectionResponse = { project: "acorn-app", configured: true, detection: ACORN_DETECTION, lintPackages: [ACORN_LINT_PACKAGE], notices: [] };
    const describe = (extra: string[] = [], detection?: UiChangeDetectionResponse) => JSON.parse(execFileSync(process.execPath,
      [describeScript, "--base", "main", "--cwd", directory, ...extra, ...(detection ? ["--detection", "-"] : [])],
      { encoding: "utf8", input: detection ? JSON.stringify(detection) : "", stdio: ["pipe", "pipe", "pipe"] })) as
      { project: string; repository?: string; change: { detectionSource: { source: string; preset: string | null; warning?: string }; [key: string]: unknown } };

    // Template-only edit (uncommitted): components and surfaces, no styleChanged. Without --detection the Acorn preset applies, with a warning.
    await writeFile(path.join(directory, "src/views/Webhooks.vue"), before.replace("<h1>Webhooks</h1>", "<h1>Webhooks</h1><AcornTable />"));
    const { detectionSource: fallback, ...detected } = describe().change;
    // Only the edited line counts: the unchanged AcornButton import is not part of this change.
    assert.deepEqual(detected, { changedFiles: ["src/views/Webhooks.vue"], components: ["Table"], surfaces: ["table"], detections: [
      { kind: "component", name: "Table", file: "src/views/Webhooks.vue", line: 5, match: "<AcornTable>" },
      { kind: "surface", name: "table", via: "Table", file: "src/views/Webhooks.vue", line: 5, match: "<AcornTable>" }
    ], lintPackages: [{ name: ACORN_LINT_PACKAGE, version: "0.80.0", source: "package.json" }], packageManager: "pnpm" });
    assert.deepEqual([fallback.source, fallback.preset], ["default", "acorn"]);
    assert.match(fallback.warning ?? "", /No UI change detection settings.*--detection/);
    assert.equal(describe([], { ...response, configured: false, detection: null }).change.detectionSource.source, "default", "an unconfigured project's response falls back too");

    // The real change: committed on a branch, plus an untracked helper file.
    git("switch", "--quiet", "-c", "feature");
    await writeFile(path.join(directory, "src/views/Webhooks.vue"), after);
    git("commit", "--quiet", "-am", "Add delete");
    await writeFile(path.join(directory, "src/views/webhooks.ts"), "export const deleteLabel = 'Delete webhook';\n");
    const printed = describe(["--screen", "/webhooks", "--screen-file", "src/views/Webhooks.vue"], response);
    const described = { project: printed.project, repository: printed.repository, change: ruleSelectionChangeSchema.parse(printed.change) };
    assert.throws(() => describe(["--screen", "http://localhost:5173/webhooks"], response), /Pass --screen \/webhooks/, "a localhost URL is never a screen name");

    // No changes is an error, not an empty change.
    git("add", ".");
    git("commit", "--quiet", "-m", "helper");
    assert.throws(() => execFileSync(process.execPath, [describeScript, "--base", "HEAD", "--cwd", directory], { stdio: "pipe" }), /No changes relative to HEAD/);
    return described;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
