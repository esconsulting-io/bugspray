// Manual eval: does rule selection pick the rules that real review findings needed?
//
//   ACORN_CHECKOUT=../agentflow-ui-neutral APP_CHECKOUT=../agentflow-standalone-app pnpm eval:design-rule-coverage
//
// Labelled set: the Codex "Acorn product-design" grade of the standalone app's Knowledge Bases screens
// plus Andy's Agents-catalog finding. Each finding lists the manifest rules that should catch it; the eval
// describes each change the way the plugin script does (components from the files, surfaces from the
// components) and reports which tier, if any, each expected rule lands in. Not part of `pnpm test`: it
// needs both consumer checkouts.
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { designRuleManifestSchema, ruleSelectionChangeSchema } from "../apps/shared/design-rules.js";
import { selectDesignRules, type LoadedManifest } from "../apps/server/src/design-rule-selection.js";
// @ts-expect-error The plugin script is dependency-free JavaScript without declarations.
import { componentsIn, SURFACES } from "../plugins/bugspray/scripts/describe-ui-change.mjs";

const acorn = path.resolve(process.env.ACORN_CHECKOUT ?? "../agentflow-ui-neutral");
const app = path.resolve(process.env.APP_CHECKOUT ?? "../agentflow-standalone-app");
const load = (repository: string, checkout: string, file: string): LoadedManifest => ({ repository, path: file, provenance: "submitted",
  manifest: designRuleManifestSchema.parse(JSON.parse(readFileSync(path.join(checkout, file), "utf8"))) });
const manifests = [
  load("esconsulting-io/agentflow-ui-neutral", acorn, "context/product-design/rules.json"),
  load("esconsulting-io/agentflow-standalone-app", app, ".agents/skills/acorn-ui-product-design-extension/rules.json")
];

const describe = (files: string[]) => {
  const components = new Set<string>(files.flatMap(file => [...componentsIn(readFileSync(path.join(app, file), "utf8")) as Set<string>]));
  const surfaces = Object.entries(SURFACES as Record<string, string[]>).filter(([, names]) => names.some(name => components.has(name))).map(([surface]) => surface);
  return ruleSelectionChangeSchema.parse({ changedFiles: files, components: [...components].sort(), surfaces });
};
const kbDirectory = "src/components/knowledge-bases";
const changes = {
  kb: describe(readdirSync(path.join(app, kbDirectory)).map(file => `${kbDirectory}/${file}`)),
  agents: describe(["src/components/agents/AgentsTable.vue"])
};

const findings = [
  { p: "P1", f: "Partial failures disable every detail tab", change: "kb", expect: ["workflows/secondary-failure-keeps-authoritative-success", "workflows/failed-load-is-not-shown-as-empty"] },
  { p: "P1", f: "Delete commits immediately without explaining consequences", change: "kb", expect: ["workflows/irreversible-action-requires-confirmation", "information-clarity/destructive-action-names-target-and-consequence"] },
  { p: "P2", f: "File Delete stays enabled when it cannot work", change: "kb", expect: ["visual-design/unavailable-action-cannot-activate"] },
  { p: "P2", f: "Visibility / field-weighting controls offer choices with no effect", change: "kb", expect: [] },
  { p: "P2", f: "Search settings reset when switching tabs", change: "kb", expect: ["workflows/preserve-context-on-return"] },
  { p: "P2", f: "Mobile details receive only half the screen", change: "kb", expect: [] },
  { p: "P2", f: "Creation exposes too many optional technical settings", change: "kb", expect: ["information-clarity/default-exposure-is-earned"] },
  { p: "P3", f: "Preview errors use implementation jargon", change: "kb", expect: ["information-clarity/error-names-failure-and-recovery"] },
  { p: "P3", f: "Cancel duplicates Close", change: "kb", expect: ["information-clarity/no-repeated-meaning"] },
  { p: "P3", f: "Some table values wrap awkwardly", change: "kb", expect: ["layout/collapse-or-reflow-columns-at-narrow-widths"] },
  { p: "P2", f: "'On' text next to availability switch (Andy)", change: "agents", expect: ["standalone/no-switch-state-text", "composition/switch-label-names-the-setting"] }
] as const;

const selections = Object.fromEntries(Object.entries(changes).map(([key, change]) => [key, selectDesignRules(manifests, change)]));
const rows = findings.map(finding => {
  const selection = selections[finding.change];
  const all = (["lint", "probe", "judge", "agent"] as const).flatMap(tier => selection[tier].map(rule => ({ ...rule, tier })));
  const hits = finding.expect.map(id => {
    const rule = all.find(item => item.id === id);
    if (!rule) return `NOT SELECTED:${id}`;
    const helper = rule.tier === "probe" ? ((rule.instructions as { canonical?: boolean }).canonical ? "(helper)" : "(no helper)") : "";
    return `${rule.tier}${helper}:${id.split("/")[1]}`;
  });
  return { priority: finding.p, finding: finding.f, coveredBy: finding.expect.length ? hits.join(" | ") : "NO RULE IN MANIFEST" };
});
console.table(rows);
for (const [key, selection] of Object.entries(selections)) {
  const counts = { lint: selection.lint.length, probe: selection.probe.length, judge: selection.judge.length, agent: selection.agent.length };
  console.log(key, { components: changes[key as keyof typeof changes].components, surfaces: changes[key as keyof typeof changes].surfaces },
    "selected", Object.values(counts).reduce((sum, count) => sum + count, 0), "of", selection.considered, counts);
}

// A real change usually touches one screen file, not the whole directory: selection size per KB file.
const perFile = readdirSync(path.join(app, kbDirectory)).map(file => {
  const change = describe([`${kbDirectory}/${file}`]);
  const selection = selectDesignRules(manifests, change);
  return { file, surfaces: (change.surfaces ?? []).join(","), selected: selection.lint.length + selection.probe.length + selection.judge.length + selection.agent.length,
    lint: selection.lint.length, probe: selection.probe.length, judge: selection.judge.length, agent: selection.agent.length };
});
console.table(perFile);
