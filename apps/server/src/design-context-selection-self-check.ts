import assert from "node:assert/strict";
import { appMapSchema, parseRegionLine, regionLine, type ReviewTarget } from "../../shared/app-map.js";
import { designRuleManifestSchema, ruleSelectionChangeSchema, type DesignRule, type RuleSelectionChange } from "../../shared/design-rules.js";
import { regionLabel, selectDesignRules, type LoadedManifest } from "./design-rule-selection.js";
import { designContext } from "./ui-review.js";

/*
 * Region-aware rule selection, on the case the design context proposal starts from: the Question editor drawer saves
 * a question on its own when the set supports it, and otherwise hands edits to the question-set draft. Both modes
 * render the same Drawer, so component matching alone cannot pick the right save rule.
 */

const rule = (id: string, appliesTo: DesignRule["appliesTo"]): DesignRule =>
  ({ id, summary: `${id}.`, source: "rules.md", priority: "P1", enforcement: "agent", agent: { check: "Check it." }, appliesTo });

const manifest = designRuleManifestSchema.parse({
  version: 1,
  owner: "acorn",
  rules: [
    rule("drawers/floating-save-bar", { regions: [{ kind: "drawer", facts: { saves: "itself" } }] }),
    rule("drawers/hand-off-to-parent-draft", { regions: [{ kind: "drawer", facts: { saves: "parent-draft" } }] }),
    rule("drawers/footer-reachable", { components: ["Drawer"] }),
    rule("collections/toolbar-filters", { components: ["Toolbar"], regions: [{ kind: "collection" }], match: "all" }),
    rule("columns/same-defaults-for-same-rows", { regions: [{ facts: { columns: "question-turns" } }] })
  ]
});
const loaded: LoadedManifest = { repository: null, path: null, provenance: "submitted", manifest };
const ids = (selection: ReturnType<typeof selectDesignRules>) => selection.agent.map(item => item.id).sort();

// The map the plugin reads; parsing enforces unique IDs and known parents and consumers.
const map = appMapSchema.parse({
  version: 1,
  regions: [
    { id: "questions-collection", name: "Questions collection", kind: "collection", view: "/lab/evals?tab=sets", files: ["src/lab/QuestionSetDetail.vue"], facts: { columns: "question-turns" } },
    { id: "question-editor", name: "Question editor", kind: "drawer", view: "/lab/evals?tab=sets", parent: "questions-collection", files: ["src/lab/EvaluationSetEditor.vue"],
      modes: [{ id: "existing-question", name: "Existing question", facts: { saves: "itself" } }, { id: "set-draft", name: "Question-set draft", facts: { saves: "parent-draft" } }] },
    { id: "attempt-results", name: "Attempt results", kind: "report", view: "/lab/evals?tab=results", files: ["src/lab/Results.vue"], facts: { columns: "question-turns" } }
  ],
  shared: [{ id: "question-turns", name: "Question turns", kind: "column-set", files: ["src/lib/question-columns.ts"], consumers: ["questions-collection", "attempt-results"] }]
});
assert.throws(() => appMapSchema.parse({ version: 1, regions: [{ ...map.regions[1], parent: "nowhere" }] }), /Unknown parent region nowhere/);

const editorFile = "src/lab/EvaluationSetEditor.vue";
const target = (mode: "existing-question" | "set-draft"): ReviewTarget => ({
  region: "question-editor", name: "Question editor", kind: "drawer", view: "/lab/evals?tab=sets", file: editorFile,
  mode: mode === "existing-question" ? { id: mode, name: "Existing question" } : { id: mode, name: "Question-set draft" },
  facts: { saves: mode === "existing-question" ? "itself" : "parent-draft" }
});
const appMap = { path: ".bugspray/app-map.json", regions: map.regions.length };

// 1. No app map: region conditions are set aside, so nothing is lost. Region-only rules are kept, like global rules.
const legacy = selectDesignRules([loaded], { changedFiles: [editorFile], components: ["Drawer", "Toolbar"] });
assert.deepEqual(ids(legacy), ["collections/toolbar-filters", "columns/same-defaults-for-same-rows", "drawers/floating-save-bar", "drawers/footer-reachable", "drawers/hand-off-to-parent-draft"]);
const keptSave = legacy.considerations.find(item => item.ruleId === "drawers/floating-save-bar")!;
assert.match(keptSave.explanation.summary, /no app map, so it is kept/);
assert.equal(keptSave.explanation.conditions[0].kind, "region");
assert.equal(keptSave.explanation.conditions[0].value, "drawer saves=itself");
assert.match(keptSave.explanation.conditions[0].checked, /set aside/);
// match: "all" ignores the set-aside region kind: the Toolbar alone selects it, as before regions existed.
assert.match(legacy.considerations.find(item => item.ruleId === "collections/toolbar-filters")!.explanation.summary, /Region conditions were set aside/);

// 2. With the map, an edit to the editor touches both modes. Each save rule lands on its own mode, and the targets
// tell the agent where to look; the collection-only rules drop.
const both = selectDesignRules([loaded], { changedFiles: [editorFile], components: ["Drawer"], appMap, targets: [target("existing-question"), target("set-draft")] });
assert.deepEqual(ids(both), ["drawers/floating-save-bar", "drawers/footer-reachable", "drawers/hand-off-to-parent-draft"]);
const floating = both.agent.find(item => item.id === "drawers/floating-save-bar")!;
assert.deepEqual(floating.matchedBy, ["region:drawer saves=itself"]);
assert.equal(regionLabel({ facts: { saves: "itself" } }), "saves=itself");
assert.deepEqual((floating.instructions.targets as { mode: { id: string } }[]).map(item => item.mode.id), ["existing-question"]);
assert.equal(floating.instructions.where, "Check this rule on Question editor (drawer), mode Existing question at /lab/evals?tab=sets.");
assert.deepEqual((both.agent.find(item => item.id === "drawers/hand-off-to-parent-draft")!.instructions.targets as { mode: { id: string } }[]).map(item => item.mode.id), ["set-draft"]);
// Component rules are unchanged by the map and carry no targets.
assert.equal(both.agent.find(item => item.id === "drawers/footer-reachable")!.instructions.targets, undefined);

// 3. If the registry says this set only ever saves on its own, only that mode is a target and the hand-off rule
// is skipped with a reason naming what the change touched.
const existingOnly = selectDesignRules([loaded], { changedFiles: [editorFile], components: ["Drawer"], appMap, targets: [target("existing-question")] });
assert.deepEqual(ids(existingOnly), ["drawers/floating-save-bar", "drawers/footer-reachable"]);
const handOff = existingOnly.considerations.find(item => item.ruleId === "drawers/hand-off-to-parent-draft")!;
assert.equal(handOff.explanation.outcome, "no_match");
assert.match(handOff.explanation.conditions[0].checked, /touches Question editor \(drawer\), mode Existing question; none is drawer saves=parent-draft/);

// 4. match: "all" with a map needs the region too: a Toolbar outside any collection region is not enough.
const toolbarElsewhere = selectDesignRules([loaded], { changedFiles: [editorFile], components: ["Toolbar"], appMap, targets: [target("existing-question")] });
assert.match(toolbarElsewhere.considerations.find(item => item.ruleId === "collections/toolbar-filters")!.explanation.summary, /no regions condition did/);

// 5. A shared column set change reaches every consumer through `via`, including the one on another view.
const columns = selectDesignRules([loaded], {
  changedFiles: ["src/lib/question-columns.ts"], appMap,
  targets: [
    { region: "questions-collection", name: "Questions collection", kind: "collection", view: "/lab/evals?tab=sets", facts: { columns: "question-turns" }, file: "src/lib/question-columns.ts", via: { shared: "question-turns", name: "Question turns" } },
    { region: "attempt-results", name: "Attempt results", kind: "report", view: "/lab/evals?tab=results", facts: { columns: "question-turns" }, file: "src/lib/question-columns.ts", via: { shared: "question-turns", name: "Question turns" } }
  ]
});
assert.deepEqual(ids(columns), ["columns/same-defaults-for-same-rows"]);
assert.match(String(columns.agent[0].instructions.where), /Attempt results \(report\), via Question turns at \/lab\/evals\?tab=results/);

// 6. A map that covers none of the changed files drops region-only rules and says why.
const unmapped = selectDesignRules([loaded], { changedFiles: ["src/cost/CostOverview.vue"], components: ["Drawer"], appMap, targets: [] });
assert.deepEqual(ids(unmapped), ["drawers/footer-reachable"]);
assert.match(unmapped.considerations.find(item => item.ruleId === "drawers/floating-save-bar")!.explanation.conditions[0].checked, /covers none of the changed files/);

// 7. The change contract accepts targets and gaps, and select_ui_rules' context block reports them.
const change: RuleSelectionChange = ruleSelectionChangeSchema.parse({
  changedFiles: [editorFile], appMap, targets: [target("existing-question")],
  contextGaps: [{ component: "Button", file: editorFile, line: 248, missing: "No save scope owns this control.", likelyOwner: "question-editor" }]
});
assert.equal(designContext(change).status, "mapped");
assert.equal(designContext({ changedFiles: [editorFile] }).status, "missing");
assert.equal(designContext({ changedFiles: ["a.vue"], appMap, targets: [] }).status, "unmapped");
assert.throws(() => ruleSelectionChangeSchema.parse({ changedFiles: [editorFile], targets: [{ ...target("set-draft"), file: "/abs.vue" }] }));

// 8. The Rules page edits region conditions as lines; the round trip keeps them exactly.
assert.equal(regionLine({ kind: "drawer", facts: { saves: "itself" } }), "drawer saves=itself");
assert.deepEqual(parseRegionLine("  drawer   saves=itself "), { kind: "drawer", facts: { saves: "itself" } });
assert.deepEqual(parseRegionLine("columns=question-turns"), { facts: { columns: "question-turns" } });
for (const condition of manifest.rules.flatMap(item => item.appliesTo?.regions ?? [])) assert.deepEqual(parseRegionLine(regionLine(condition)), condition);

console.log("design context selection self-check passed");
