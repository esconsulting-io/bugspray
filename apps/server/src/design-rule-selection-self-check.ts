import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { designRuleManifestSchema, type DesignRule } from "../../shared/design-rules.js";
import { uiReviewEvidenceSchema, type UiReviewEvidence } from "../../shared/ui-review.js";
import { deferByPass, globToRegExp, selectDesignRules, type LoadedManifest } from "./design-rule-selection.js";
import { buildClefRequest, evaluateCanonicalProbe, reviewUi, selectUiRules } from "./ui-review.js";
import { loadProjectManifests, UiReviewManifestError } from "./ui-review-manifests.js";
import { fixtureManifestCommit, fixtureManifestSource, uiReviewFixtureManifest, uiReviewFixtureManifestProjects } from "./ui-review-fixture.js";

const loaded: LoadedManifest = { ...fixtureManifestSource, commit: fixtureManifestCommit, provenance: "github", manifest: uiReviewFixtureManifest };
const ids = (rules: { id: string }[]) => rules.map(rule => rule.id);

// Glob matching.
assert(globToRegExp("src/**/*.vue").test("src/a.vue"));
assert(globToRegExp("src/**/*.vue").test("src/views/catalog/Table.vue"));
assert(!globToRegExp("src/**/*.vue").test("lib/a.vue"));
assert(!globToRegExp("src/*.vue").test("src/views/a.vue"));
assert(globToRegExp("styles/*.{css,scss}").test("styles/app.scss"));
assert(!globToRegExp("styles/*.{css,scss}").test("styles/app.less"));
assert(globToRegExp("**/*.css").test("app.css"));

// A table change selects row and destructive probes, the path lint, the global agent check; not CSS rules.
const table = selectDesignRules([loaded], { changedFiles: ["src/views/Catalog.vue"], components: ["Table", "Button"], surfaces: ["table"] });
// Sorted by priority, then ID.
assert.deepEqual(ids(table.probe), ["layout/no-workspace-horizontal-overflow", "workflows/actionable-row-opens-record", "workflows/irreversible-action-requires-confirmation"]);
assert.deepEqual(ids(table.lint), ["composition/native-link-and-button-semantics"]);
assert.deepEqual(ids(table.agent), ["workflows/inventory-required-behaviors-first"]);
assert.deepEqual(table.agent[0].matchedBy, ["global"]);
assert.deepEqual(ids(table.judge), ["information-clarity/destructive-action-names-target-and-consequence"]);
assert.equal(table.considered, 9);
assert.equal(table.skipped, 9 - 6);
const row = table.probe[1];
assert.deepEqual(row.matchedBy, ["component:Table", "surface:table"]);
assert.equal(row.instructions.canonical, true);
assert.deepEqual(row.instructions.observations, ["row-opens-record.record-detail", "row-opens-record.record-detail-via-keyboard", "row-opens-record.record-detail-from-cell-control"]);
assert.match(String(row.instructions.call), /probes\.run\("row-opens-record"/);
assert.equal(row.source.url, `https://github.com/esconsulting-io/agentflow-ui-neutral/blob/${fixtureManifestCommit}/context/product-design/examples/workflows/collection-detail.md#keep-the-path-usable-with-keyboard-and-limited-space`);
assert.equal(table.probe[0].instructions.canonical, true, "no-horizontal-overflow has a Bugspray helper");
// Every selected rule carries its pass: probes by their probe (no-horizontal-overflow at the helper's default 360px is phone,
// row-opens-record micro), other tiers shape, and a declared pass wins. deferByPass keeps the requested passes in the tiers.
assert.deepEqual(table.probe.map(rule => rule.pass), ["phone", "micro", "shape"]);
assert.deepEqual([table.lint[0].pass, table.agent[0].pass, table.judge[0].pass], ["shape", "shape", "shape"]);
const declared = selectDesignRules([{ ...loaded, manifest: { ...loaded.manifest, rules: loaded.manifest.rules.map(rule =>
  rule.id === "workflows/inventory-required-behaviors-first" ? { ...rule, pass: "keyboard" as const } : rule) } }], { changedFiles: ["src/views/Catalog.vue"], components: ["Table", "Button"], surfaces: ["table"] });
assert.equal(declared.agent[0].pass, "keyboard");
const shapeOnly = deferByPass(declared, ["shape"]);
assert.deepEqual(shapeOnly.deferred.map(rule => [rule.id, rule.pass]).sort(),
  [["layout/no-workspace-horizontal-overflow", "phone"], ["workflows/actionable-row-opens-record", "micro"], ["workflows/inventory-required-behaviors-first", "keyboard"]]);
assert.deepEqual([ids(shapeOnly.selection.probe), ids(shapeOnly.selection.agent)], [["workflows/irreversible-action-requires-confirmation"], []]);
assert.deepEqual(shapeOnly.selection.considerations.filter(rule => rule.explanation.deferredPass).map(rule => [rule.ruleId, rule.explanation.deferredPass]).sort(),
  [["layout/no-workspace-horizontal-overflow", "phone"], ["workflows/actionable-row-opens-record", "micro"], ["workflows/inventory-required-behaviors-first", "keyboard"]]);
assert.equal(deferByPass(declared, ["shape", "phone", "keyboard", "micro"]).deferred.length, 0);
assert.deepEqual(deferByPass(declared, ["phone"], rule => rule.id === "workflows/actionable-row-opens-record").selection.probe.map(rule => rule.id),
  ["layout/no-workspace-horizontal-overflow", "workflows/actionable-row-opens-record"], "a kept rule (dismissed by the agent) stays whatever its pass");
// appliesTo conditions are OR-ed: any listed component, surface, path or style change selects the rule.
const buttonOnly = selectDesignRules([loaded], { changedFiles: ["src/views/Profile.vue"], components: ["Button"] });
assert.deepEqual(buttonOnly.probe.find(rule => rule.id === "workflows/irreversible-action-requires-confirmation")?.matchedBy, ["component:Button"]);
assert.deepEqual(table.lint[0].instructions.files, ["src/views/Catalog.vue"]);
assert.equal(table.lint[0].instructions.command, "pnpm exec eslint src/views/Catalog.vue");
const judge = table.judge[0].instructions;
assert.deepEqual([judge.requiredText, judge.requiredImages], [["action-label", "confirmation-body"], ["confirmation"]]);
assert(judge.appliesWhen);

// A stylesheet change selects CSS rules and lints only stylesheets; an SFC <style> edit counts via styleChanged.
const css = selectDesignRules([loaded], { changedFiles: ["src/styles/app.css", "README.md"] });
assert.deepEqual(ids(css.lint), ["visual-design/approved-palette-only"]);
assert.equal(css.lint[0].instructions.command, "pnpm exec stylelint src/styles/app.css");
assert.deepEqual(ids(css.probe), ["layout/no-workspace-horizontal-overflow"]);
const sfc = selectDesignRules([loaded], { changedFiles: ["src/My Panel.vue"], styleChanged: true });
assert.deepEqual(ids(sfc.lint), ["composition/native-link-and-button-semantics", "visual-design/approved-palette-only"]);
assert.equal(sfc.lint[1].instructions.command, "pnpm exec stylelint 'src/My Panel.vue'");
const docs = selectDesignRules([loaded], { changedFiles: ["docs/readme.md"] });
assert.deepEqual([docs.lint.length, docs.probe.length, docs.judge.length, docs.agent.length], [0, 0, 0, 1]);

// Lint version check: introducedIn against the installed versions describe-ui-change reported.
const tokensRule: DesignRule = { id: "css/tokens", summary: "Tokens only.", source: "css.md", priority: "P1", appliesTo: undefined, enforcement: "lint",
  lint: { tool: "eslint", rule: "acme/tokens", introducedIn: { package: "@acme/ui-lint", version: "1.4.0" } } };
const versioned: LoadedManifest = { ...loaded, manifest: { ...loaded.manifest, rules: [tokensRule] } };
const lintFor = (change: Partial<Parameters<typeof selectDesignRules>[1]>) => selectDesignRules([versioned], { changedFiles: ["src/App.vue"], ...change }).lint[0];
const installed = (version: string | null) => ({ lintPackages: [{ name: "@acme/ui-lint", version, source: version ? "lockfile" as const : "missing" as const }] });
const old = lintFor({ ...installed("1.3.9"), packageManager: "npm" });
assert.equal(old.status, "upgrade_required");
assert.deepEqual(old.instructions.upgrade, { package: "@acme/ui-lint", installed: "1.3.9", required: "1.4.0", command: "npm install --save-dev @acme/ui-lint@^1.4.0" });
assert.equal(old.instructions.command, "pnpm exec eslint src/App.vue", "the lint command stays");
assert.match(String(old.instructions.check), /1\.3\.9 is older than 1\.4\.0.*cannot report acme\/tokens.*unverified until then/);
assert.equal((lintFor({ ...installed("1.4.0-rc.1"), packageManager: "yarn" }).instructions.upgrade as { command: string }).command, "yarn add --dev @acme/ui-lint@^1.4.0");
assert.equal((lintFor(installed("0.9.0")).instructions.upgrade as { command: string }).command, "pnpm add --save-dev @acme/ui-lint@^1.4.0", "pnpm by default");
const missing = lintFor({ ...installed(null), packageManager: "bun" });
assert.deepEqual([missing.status, (missing.instructions.upgrade as { installed: null; command: string }).installed, (missing.instructions.upgrade as { command: string }).command],
  ["upgrade_required", null, "bun add --dev @acme/ui-lint@^1.4.0"]);
assert.match(String(missing.instructions.check), /is not installed/);
for (const version of ["1.4.0", "1.10.2", "v2.0.0"]) {
  const current = lintFor(installed(version));
  assert.deepEqual([current.status, current.instructions.upgrade, current.instructions.versionCheck], [undefined, undefined, undefined], version);
  assert.match(String(current.instructions.check), /^Run locally/);
}
for (const change of [{}, { lintPackages: [{ name: "@other/lint", version: "1.0.0", source: "lockfile" as const }] }, installed("workspace:*"), installed("github:acme/lint#main")]) {
  const unknown = lintFor(change);
  assert.deepEqual([unknown.status, unknown.instructions.upgrade, unknown.instructions.versionCheck], [undefined, undefined, "unknown"], JSON.stringify(change));
  assert.match(String(unknown.instructions.check), /confirm it is 1\.4\.0 or newer/);
}
assert.equal(selectDesignRules([versioned], { changedFiles: ["README.md"], ...installed("1.0.0") }).lint[0].status, undefined, "nothing to lint, nothing to upgrade");

// Duplicate IDs: the first manifest listed wins.
const shadow: LoadedManifest = { ...loaded, repository: "o/app", path: "rules.json", provenance: "submitted", commit: undefined };
const both = selectDesignRules([loaded, shadow], { changedFiles: ["x.ts"] });
assert.equal(both.considered, 18);
assert.equal(both.agent.length, 1);
assert.equal(both.agent[0].source.provenance, "github");

// Explanations: a match cites describe-ui-change detections by file and line, a miss says what was compared, a duplicate names the winner.
const kb = "src/kb/KnowledgeBaseList.vue";
const explained = selectDesignRules([loaded], { changedFiles: [kb, "src/app.css"], components: ["Button"], styleChanged: true, detections: [
  { kind: "component", name: "Button", file: kb, line: 42, match: "<AcornButton>" },
  { kind: "surface", name: "dialog", via: "ConfirmationDialog", file: "src/Webhooks.vue", line: 7, match: "<AcornConfirmationDialog>" },
  { kind: "style", name: "style", file: kb, line: 12, match: "<style scoped>" }] });
const consideration = (id: string) => explained.considerations.find(rule => rule.ruleId === id)!;
assert.deepEqual(explained.considerations.map(rule => rule.ruleId), uiReviewFixtureManifest.rules.map(rule => rule.id), "one consideration per rule, in manifest order");
const confirmation = consideration("workflows/irreversible-action-requires-confirmation");
assert.equal(confirmation.explanation.outcome, "recommended");
assert.deepEqual(confirmation.explanation.conditions.filter(condition => condition.matched).map(condition => condition.evidence),
  [[{ text: "component Button, KnowledgeBaseList.vue:42, <AcornButton>", file: kb, line: 42 }]]);
assert.equal(confirmation.explanation.summary, "Recommended: component Button matched (KnowledgeBaseList.vue:42).");
assert.deepEqual(confirmation.instructions, explained.probe.find(rule => rule.id === confirmation.ruleId)!.instructions);
assert.deepEqual(explained.probe.find(rule => rule.id === confirmation.ruleId)!.matchedBy, ["component:Button"], "detections are evidence, not matches");
assert.deepEqual([confirmation.source, confirmation.ruleSet, confirmation.revisionId], [`${fixtureManifestSource.repository}:${fixtureManifestSource.path}`, null, null]);
const focus = consideration("composition/dismissal-returns-focus-to-opener");
assert.equal(focus.explanation.outcome, "no_match");
assert.equal(focus.instructions, undefined);
assert.deepEqual(focus.explanation.conditions.map(condition => [condition.kind, condition.value, condition.matched, condition.evidence.length, condition.checked]), [
  ["component", "Dialog", false, 0, "The change renders Button; not Dialog."],
  ["surface", "dialog", false, 0, "The change's surfaces are none; not dialog."],
  ["surface", "settings", false, 0, "The change's surfaces are none; not settings."]]);
assert.equal(focus.explanation.summary, "Not recommended: no appliesTo condition matched (checked component Dialog, surface dialog, surface settings).");
assert.deepEqual(consideration("visual-design/approved-palette-only").explanation.conditions[0].evidence.map(item => item.text),
  ["css: src/app.css changed", "css: <style> block changed, KnowledgeBaseList.vue:12"]);
assert.deepEqual(consideration("composition/native-link-and-button-semantics").explanation.conditions.map(condition => condition.evidence),
  [[{ text: `path src/**/*.vue matched ${kb}`, file: kb }], []]);
assert.match(consideration("composition/native-link-and-button-semantics").explanation.conditions[1].checked, /^No changed file matches src\/\*\*\/\*\.ts: src\/kb/);
assert.deepEqual(consideration("workflows/inventory-required-behaviors-first").explanation.conditions.map(condition => [condition.kind, condition.matched]), [["global", true]]);
const surfaceMatch = selectDesignRules([loaded], { changedFiles: ["src/Webhooks.vue"], surfaces: ["dialog"], detections: [
  { kind: "surface", name: "dialog", via: "ConfirmationDialog", file: "src/Webhooks.vue", line: 7, match: "<AcornConfirmationDialog>" }] });
assert.equal(surfaceMatch.considerations.find(rule => rule.ruleId === focus.ruleId)!.explanation.conditions[1].evidence[0].text,
  "surface dialog via ConfirmationDialog, Webhooks.vue:7, <AcornConfirmationDialog>");
const coreSet = { id: "rs_core", name: "acorn-ui" }, appSet = { id: "rs_app", name: "app-ui" };
const inventory = "workflows/inventory-required-behaviors-first";
const layered = selectDesignRules([{ ...loaded, ruleSet: coreSet, revisionIds: { [inventory]: "rev_core_7" } }, { ...shadow, ruleSet: appSet }], { changedFiles: ["x.ts"] });
const hidden = layered.considerations.filter(rule => rule.ruleId === inventory);
assert.deepEqual(hidden.map(rule => [rule.ruleSet?.id, rule.explanation.outcome]), [["rs_core", "recommended"], ["rs_app", "duplicate"]]);
assert.deepEqual(hidden[1].explanation.hiddenBy, { ruleSet: coreSet, revisionId: "rev_core_7" });
assert.match(hidden[1].explanation.summary, /^Hidden: rule set acorn-ui defines/);
assert.equal(layered.considerations.length, layered.considered);

// Lenient parsing: unknown keys stripped, null appliesTo tolerated; structural errors still fail.
const lenient = designRuleManifestSchema.parse({ version: 1, owner: "acorn-ui", extra: true, rules: [
  { id: "layout/x", summary: "S.", source: "examples/layout/a.md#b", priority: "P2", enforcement: "agent", appliesTo: null, agent: { check: "C.", note: "n" }, tags: ["t"] }
] });
assert.equal(lenient.rules[0].appliesTo, undefined);
assert(!designRuleManifestSchema.safeParse({ version: 1, owner: "acorn-ui", rules: [
  { id: "layout/x", summary: "S.", source: "a.md", priority: "P2", enforcement: "probe", agent: { check: "C." } }] }).success);
assert(!designRuleManifestSchema.safeParse({ version: 1, owner: "acorn-ui", rules: [
  { id: "layout/x", summary: "S.", source: "../a.md", priority: "P2", enforcement: "agent", agent: { check: "C." } }] }).success);

// Canonical probe evaluation: only helper-stamped observations count.
const destructive = uiReviewFixtureManifest.rules.find(rule => rule.id === "workflows/irreversible-action-requires-confirmation") as Extract<DesignRule, { enforcement: "probe" }>;
const stamp = { id: "destructive-opens-confirmation", version: 1 };
const evidence = (observations: UiReviewEvidence["observations"]) => uiReviewEvidenceSchema.parse({
  screen: "Webhooks", scope: "records", viewport: { width: 1280, height: 720 }, observations, text: [] });
const confirm = { id: "destructive-opens-confirmation.confirm-dialog", action: "Click Delete", target: "dialog", state: "visible" as const, before: false, after: true };
const kept = { id: "destructive-opens-confirmation.target-record", action: "Click Delete", target: "row", state: "present" as const, before: true, after: true };
assert.equal(evaluateCanonicalProbe(destructive, evidence([{ ...confirm, probe: stamp }, { ...kept, probe: stamp }])).verdict, "pass");
assert.equal(evaluateCanonicalProbe(destructive, evidence([{ ...confirm, after: false, probe: stamp }, { ...kept, after: false, probe: stamp }])).verdict, "fail");
const handRolled = evaluateCanonicalProbe(destructive, evidence([confirm, kept]));
assert.equal(handRolled.verdict, "unverified");
assert.match(String((handRolled.evidence[0] as { reason?: string }).reason), /not produced by a Bugspray canonical probe helper/);
assert.equal(evaluateCanonicalProbe(destructive, evidence([{ ...confirm, probe: { ...stamp, version: 9 } }, { ...kept, probe: stamp }])).verdict, "unverified");
const drifted = evaluateCanonicalProbe({ ...destructive, probe: { ...destructive.probe, expect: [destructive.probe.expect![0]] } }, evidence([]));
assert.match(String(drifted.reason), /differs from Bugspray's canonical helper/);
const rowRule = uiReviewFixtureManifest.rules[0] as Extract<DesignRule, { enforcement: "probe" }>;
const rowStamp = (facts: Record<string, boolean>) => ({ id: "row-opens-record", version: 1, facts });
const rowObs = (observation: string, after: boolean, facts: Record<string, boolean> = {}) =>
  ({ id: `row-opens-record.${observation}`, action: "a", target: "t", state: "visible" as const, before: false, after, probe: rowStamp(facts) });
assert.equal(evaluateCanonicalProbe(rowRule, evidence([rowObs("record-detail", true, { clickedInteractive: false }),
  rowObs("record-detail-via-keyboard", true, { reachedByTab: true }), rowObs("record-detail-from-cell-control", false)])).verdict, "pass");
const clickedLink = evaluateCanonicalProbe(rowRule, evidence([rowObs("record-detail", true, { clickedInteractive: true }),
  rowObs("record-detail-via-keyboard", true, { reachedByTab: true }), rowObs("record-detail-from-cell-control", false)]));
assert.equal(clickedLink.verdict, "unverified");
const overflowRule = uiReviewFixtureManifest.rules[3] as Extract<DesignRule, { enforcement: "probe" }>;
const unknownProbe = evaluateCanonicalProbe({ ...overflowRule, probe: { ...overflowRule.probe, id: "unknown-probe", expect: undefined } }, evidence([]));
assert.match(String(unknownProbe.reason), /no canonical helper for probe unknown-probe/);

// Clef request: staged gate as a second question in the same call, images forwarded in order.
const request = buildClefRequest({ criterion: "C.", requiredText: ["a"], requiredImages: ["shot"], appliesWhen: "Is this destructive?" },
  [{ id: "a", text: "Delete" }], [{ id: "shot", contentType: "image/png", base64: "iVBORw0K" }]);
assert.deepEqual(Object.keys(request.questions), ["criterion", "applies"]);
assert.equal(request.questions.applies.type, "noul");
assert.deepEqual(request.images, [{ content_type: "image/png", base64: "iVBORw0K" }]);
assert.equal(buildClefRequest({ criterion: "C.", requiredText: ["a"] }, [{ id: "a", text: "x" }], []).images, undefined);

// Manifest loading: commit pinning, provenance, configured-repository allow-list, reader failures.
const [appProject, pinnedProject] = uiReviewFixtureManifestProjects;
const text = JSON.stringify(uiReviewFixtureManifest);
const reads: string[] = [];
const reader = async (repository: { id: number; fullName: string }, commit: string, path: string) => {
  reads.push(`${repository.id}@${commit}:${path}`);
  return commit.startsWith("0000") ? { status: "missing" as const, reason: "Configured manifest path is absent at this candidate." } : { status: "found" as const, text };
};
await assert.rejects(loadProjectManifests(appProject, [], reader), /Supply manifests\[\]\.commit/);
await assert.rejects(loadProjectManifests(appProject, [{ repository: "someone/else", commit: "a".repeat(40) }], reader), UiReviewManifestError);
await assert.rejects(loadProjectManifests(appProject, [{ repository: fixtureManifestSource.repository, commit: "0".repeat(40) }], reader), /is missing/);
await assert.rejects(loadProjectManifests(pinnedProject, [], undefined), /no GitHub App connection/);
const pinned = await loadProjectManifests(pinnedProject, [], reader);
assert.equal(pinned.manifests[0].commit, fixtureManifestCommit);
await loadProjectManifests(pinnedProject, [], reader);
assert.equal(reads.filter(read => read.includes(fixtureManifestCommit)).length, 1, "commit-pinned reads are cached");
const submitted = await loadProjectManifests(appProject, [{ repository: fixtureManifestSource.repository.toUpperCase(), content: text }]);
assert.equal(submitted.manifests[0].provenance, "submitted");
assert.equal(submitted.notices.length, 1);
await assert.rejects(loadProjectManifests(appProject, [{ repository: fixtureManifestSource.repository, content: "{\"version\":2}" }]), /does not match design rule manifest version 1/);

// Tool-level: select_ui_rules lists collectables; review_ui gates low Clef confidence and staged applicability.
const environment = { environment: () => uiReviewFixtureManifestProjects };
const selection = await selectUiRules({ project: "acorn-pinned", change: { changedFiles: ["src/Records.vue"], components: ["ConfirmationDialog", "Button"], surfaces: ["dialog"] } },
  environment, { readManifest: reader });
assert.equal(selection.configurationSource, "environment");
assert.deepEqual([selection.tiers.probe[0].ruleSet, selection.tiers.probe[0].revisionId], [null, null], "environment manifests have no rule set identity");
assert.deepEqual(selection.ruleSources.map(source => [source.ruleSet, source.headRevisionId, source.provenance]), [[null, null, "github"]]);
assert.deepEqual(selection.collect, {
  observations: ["dismiss-returns-focus.launcher", "destructive-opens-confirmation.confirm-dialog", "destructive-opens-confirmation.target-record"],
  text: ["action-label", "confirmation-body"], images: ["confirmation"], states: [] });
await assert.rejects(selectUiRules({ project: "unknown", change: { changedFiles: ["a"] } }, environment),
  /No UI review project "unknown" exists in this workspace\. Check "project" in \.bugspray\/ui-review\.json .*Available projects: acorn-app, acorn-pinned\./);
await assert.rejects(selectUiRules({ project: "acorn-app", change: { changedFiles: ["a"] }, manifests: [{ ruleSet: "acorn-ui", content: text }] }, environment),
  /name manifests\[\]\.repository instead of ruleSet/);
await assert.rejects(selectUiRules({ project: "acorn-app", change: { changedFiles: ["a"] } }, {}), /Create a UI review project and its rule sets in Bugspray Settings/);
let clef = { choice: "pass", confidence: 0.6, applies: 0.95 };
const invoke = async () => ({ model: "fake", answers: { criterion: { type: "choice", choice: clef.choice, confidence: clef.confidence }, applies: { type: "noul", noul: clef.applies } } });
const judgeEvidence = uiReviewEvidenceSchema.parse({ screen: "Webhooks", scope: "records", viewport: { width: 1, height: 1 }, observations: [],
  text: [{ id: "action-label", text: "Delete webhook" }, { id: "confirmation-body", text: "Gone forever." }],
  images: [{ id: "confirmation", contentType: "image/png", base64: "iVBORw0K" }] });
const judged = async () => (await reviewUi({ project: "acorn-app", evidence: judgeEvidence, ruleIds: ["information-clarity/destructive-action-names-target-and-consequence"],
  manifests: [{ repository: fixtureManifestSource.repository, commit: fixtureManifestCommit }] }, environment, { invoke, readManifest: reader })).results[0] as { verdict: string; reason?: string };
assert.match(String((await judged()).reason), /confidence 0\.60 is below the 0\.75 threshold/);
clef = { choice: "fail", confidence: 0.9, applies: 0.95 };
assert.equal((await judged()).verdict, "fail");
clef = { choice: "fail", confidence: 0.9, applies: 0.05 };
assert.equal((await judged()).verdict, "not_applicable");
clef = { choice: "fail", confidence: 0.9, applies: 0.5 };
assert.match(String((await judged()).reason), /could not decide whether the rule applies/);
const noChange = await reviewUi({ project: "acorn-app", evidence: judgeEvidence }, environment, { invoke });
assert.equal(noChange.results.length, 0);
assert.match(noChange.notices[0], /environment fallback until a UI review project is created in Bugspray Settings/);
assert.match(noChange.notices[1], /Pass change/);

// Optional: the real Acorn manifest, when a checkout is available locally.
const realPath = process.env.BUGSPRAY_DESIGN_RULES_FILE;
if (realPath) {
  const real = designRuleManifestSchema.parse(JSON.parse(await readFile(realPath, "utf8")));
  const realLoaded: LoadedManifest = { repository: "esconsulting-io/agentflow-ui-neutral", path: "context/product-design/rules.json",
    commit: process.env.BUGSPRAY_DESIGN_RULES_COMMIT, provenance: "github", manifest: real };
  // Bugspray's canonical helpers must agree with every canonical probe the real manifest uses.
  for (const rule of real.rules) {
    if (rule.enforcement !== "probe") continue;
    const outcome = evaluateCanonicalProbe(rule, evidence([]));
    assert.doesNotMatch(String(outcome.reason ?? ""), /differs from Bugspray's canonical helper/, rule.id);
  }
  const scenarios = {
    "table + Button (catalog row change)": { changedFiles: ["src/views/CatalogTable.vue"], components: ["Table", "Button"], surfaces: ["table" as const] },
    "stylesheet only": { changedFiles: ["src/styles/theme.css"] },
    "settings dialog with Switch": { changedFiles: ["src/components/SettingsDialog.vue"], components: ["Dialog", "Switch", "FormField"], surfaces: ["dialog" as const, "settings" as const] }
  };
  const summary = Object.fromEntries(Object.entries(scenarios).map(([name, change]) => {
    const picked = selectDesignRules([realLoaded], change);
    return [name, { considered: picked.considered, lint: ids(picked.lint), probe: picked.probe.map(rule => `${rule.id} [${rule.instructions.probeId}${rule.instructions.canonical ? " canonical" : " no-helper"}]`), judge: ids(picked.judge), agent: ids(picked.agent) }];
  }));
  console.log(JSON.stringify({ realManifest: { rules: real.rules.length, byTier: Object.fromEntries(["lint", "probe", "judge", "agent"].map(tier => [tier, real.rules.filter(rule => rule.enforcement === tier).length])) }, summary }, null, 2));
}

console.log("design rule selection self-check passed");

// match: "all" needs every kind of condition the rule lists: a Disclosure on a form, not any form.
{
  const strict: DesignRule = { id: "info/disclosure-on-forms", summary: "Disclosure on forms.", source: "info.md", priority: "P1", enforcement: "agent", agent: { check: "Inspect it." },
    appliesTo: { components: ["Disclosure"], surfaces: ["form", "settings"], match: "all" } };
  const manifest = { repository: null, path: null, provenance: "submitted" as const, manifest: { version: 1 as const, owner: "fixture", rules: [strict] } };
  const formOnly = selectDesignRules([manifest], { changedFiles: ["src/Form.vue"], components: ["FormField"], surfaces: ["form"] });
  assert.equal(formOnly.agent.length, 0);
  const skipped = formOnly.considerations[0].explanation;
  assert.equal(skipped.outcome, "no_match");
  assert.match(skipped.summary, /every kind of condition.*no components condition did/);
  const both = selectDesignRules([manifest], { changedFiles: ["src/Form.vue"], components: ["Disclosure"], surfaces: ["form"] });
  assert.deepEqual(both.agent.map(rule => rule.matchedBy), [["component:Disclosure", "surface:form"]]);
  assert.match(both.considerations[0].explanation.summary, /component Disclosure and surface form matched/);
  // The default stays OR: the surface alone is enough.
  const any = selectDesignRules([{ ...manifest, manifest: { ...manifest.manifest, rules: [{ ...strict, appliesTo: { ...strict.appliesTo, match: undefined } }] } }],
    { changedFiles: ["src/Form.vue"], surfaces: ["form"] });
  assert.equal(any.agent.length, 1);
  console.log("design rule selection match-all self-check passed");
}
