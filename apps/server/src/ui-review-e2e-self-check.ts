/**
 * End to end, the way a coding agent in a consuming repository runs the pre-PR UI review:
 *
 *   1. describe the change with the plugin script (git diff -> changedFiles, components, surfaces, styleChanged)
 *   2. select_ui_rules through the real MCP handler, with the manifest submitted as content
 *   3. run every selected canonical probe with the plugin's probe module against the served fixture app
 *   4. collect the visible text and images the selected judge rules ask for
 *   5. review_ui with the same change and manifest; Clef is stubbed
 *
 * The fixture's `/records/broken` page deletes without confirmation (the seeded bug); `/records/working` asks
 * first. The plugin module is imported from plugins/bugspray/probes, exactly as a consumer would.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { chromium, type Page } from "@playwright/test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { UI_REVIEW_PROJECT_LINK_PATH, uiReviewProjectLinkSnippet } from "../../shared/design-rule-sets.js";
import { ruleSelectionChangeSchema } from "../../shared/design-rules.js";
import { listenSelfCheckApp } from "./mcp-gateway-self-check-helpers.js";
import { createHostedUiReview } from "./ui-review-hosted.js";
import { serveUiReviewMcp } from "./ui-review-self-check-helpers.js";
import { fixtureManifestSource, uiReviewFixtureApp, uiReviewFixtureManifest, uiReviewFixtureManifestProjects } from "./ui-review-fixture.js";
// The consumer-facing module, not the server source it is generated from.
import { createUiReviewCapture, createUiReviewProbes } from "../../../plugins/bugspray/probes/bugspray-probes.mjs";

const repoRoot = path.resolve(import.meta.dirname, "../../..");
const describeScript = path.join(repoRoot, "plugins/bugspray/scripts/describe-ui-change.mjs");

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
assert.deepEqual(change, {
  changedFiles: ["src/views/Webhooks.vue", "src/views/webhooks.ts"],
  components: ["Button", "ConfirmationDialog"],
  surfaces: ["dialog"],
  styleChanged: true
}, "type-only imports (AcornTableProps) are not components; ConfirmationDialog implies the dialog surface");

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
  const review = createHostedUiReview({ AI: ai, BUGSPRAY_UI_REVIEW_PROJECTS: JSON.stringify(uiReviewFixtureManifestProjects) });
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
  const selection = await tool<{ project: string; repository: string; tiers: Record<"lint" | "probe" | "judge" | "agent", Selected[]>; collect: { text: string[]; images: string[] } }>(
    "select_ui_rules", { ...described, manifests });
  assert.deepEqual([selection.project, selection.repository], [described.project, described.repository]);
  const tierIds = Object.fromEntries(Object.entries(selection.tiers).map(([tier, rules]) => [tier, rules.map(rule => rule.id)]));
  assert.deepEqual(tierIds, {
    lint: ["composition/native-link-and-button-semantics", "visual-design/approved-palette-only"],
    probe: ["composition/dismissal-returns-focus-to-opener", "layout/no-workspace-horizontal-overflow", "workflows/irreversible-action-requires-confirmation"],
    judge: ["information-clarity/destructive-action-names-target-and-consequence"],
    agent: ["workflows/inventory-required-behaviors-first"]
  }, "appliesTo is OR-ed: Button selects the destructive probe, the dialog surface the focus probe, the style change the overflow probe; no Table means no row probe");
  assert.equal(selection.tiers.lint[1].instructions.command, "pnpm exec stylelint src/views/Webhooks.vue");
  assert.deepEqual(selection.collect.text, ["action-label", "confirmation-body"]);
  assert.deepEqual(selection.collect.images, ["confirmation"]);

  // 3 + 4. Run what was selected on each variant of the screen.
  const page = await browser.newPage();
  const verdicts: Record<string, Record<string, string>> = {};
  for (const variant of ["working", "broken"] as const) {
    const evidence = await collectEvidence(page, `${app.baseUrl}/records/${variant}`, selection.tiers.probe, selection.collect);
    // 5. Grade.
    type Graded = { project: string; repository: string; results: { id: string; verdict: string; reason?: string }[]; delegated: { lint: { id: string }[]; agent: { id: string }[] };
      ruleSources: { provenance: string }[] };
    const graded: Graded = await tool<Graded>("review_ui", { ...described, evidence, manifests });
    assert.deepEqual([graded.project, graded.repository], [described.project, described.repository]);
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
  assert.deepEqual(verdicts.broken, {
    // Delete never opens a dialog and the button disappears with the row, so focus return cannot be measured.
    "composition/dismissal-returns-focus-to-opener": "unverified",
    "layout/no-workspace-horizontal-overflow": "pass",
    // The seeded bug: Delete removes the row immediately.
    "workflows/irreversible-action-requires-confirmation": "fail",
    // No confirmation appears, so there is no copy to judge; that is reported, not passed.
    "information-clarity/destructive-action-names-target-and-consequence": "unverified"
  });

  // The two newest canonical helpers, through review_ui with explicit rule IDs.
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
  console.log(JSON.stringify({ change, selected: tierIds, verdicts }, null, 2));
  console.log("ui review end-to-end self-check passed");
} finally {
  await client?.close();
  await closeMcp?.();
  await browser.close();
  app.server.close();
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
    // The project link names the env-configured project this e2e reviews against.
    await mkdir(path.join(directory, ".bugspray"));
    await writeFile(path.join(directory, UI_REVIEW_PROJECT_LINK_PATH), uiReviewProjectLinkSnippet("acorn-app"));
    git("add", ".");
    git("commit", "--quiet", "-m", "base");
    git("remote", "add", "origin", "https://github.com/acme/webhooks.git");
    const describe = (base = "main") => JSON.parse(execFileSync(process.execPath, [describeScript, "--base", base, "--cwd", directory], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })) as
      { project: string; repository?: string; change: unknown };

    // Template-only edit (uncommitted): components and surfaces, no styleChanged.
    await writeFile(path.join(directory, "src/views/Webhooks.vue"), before.replace("<h1>Webhooks</h1>", "<h1>Webhooks</h1><AcornTable />"));
    assert.deepEqual(describe().change, { changedFiles: ["src/views/Webhooks.vue"], components: ["Button", "Table"], surfaces: ["table"] });

    // The real change: committed on a branch, plus an untracked helper file.
    git("switch", "--quiet", "-c", "feature");
    await writeFile(path.join(directory, "src/views/Webhooks.vue"), after);
    git("commit", "--quiet", "-am", "Add delete");
    await writeFile(path.join(directory, "src/views/webhooks.ts"), "export const deleteLabel = 'Delete webhook';\n");
    const printed = describe();
    const described = { project: printed.project, repository: printed.repository, change: ruleSelectionChangeSchema.parse(printed.change) };

    // No changes is an error, not an empty change.
    git("add", ".");
    git("commit", "--quiet", "-m", "helper");
    assert.throws(() => execFileSync(process.execPath, [describeScript, "--base", "HEAD", "--cwd", directory], { stdio: "pipe" }), /No changes relative to HEAD/);
    return described;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
