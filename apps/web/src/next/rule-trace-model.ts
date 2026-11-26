import type { ConditionCheck, TraceRule, UiRuleTrace, UiRuleTraceEvent } from "@shared/ui-rule-traces";
import type { DesignRule } from "@shared/design-rules";

/**
 * Pure derivations for the trace detail page: each rule's status, what blocks an unverified rule, why a rule applied,
 * lint batches, per-component outcomes and why a skipped rule did not apply. No React here so the shapes stay testable.
 */

export type RuleStatus = "fail" | "unverified" | "pending" | "pass" | "not_applicable" | "delegated";

/** Display order: what needs a person first, delegated work last. */
export const statusOrder: RuleStatus[] = ["fail", "unverified", "pending", "pass", "not_applicable", "delegated"];

export const statusLabels: Record<RuleStatus, string> = {
  fail: "Failed", unverified: "Unverified", pending: "Not reviewed", pass: "Passed", not_applicable: "Not applicable", delegated: "Delegated"
};
export const statusShortLabels: Record<RuleStatus, string> = {
  fail: "Fail", unverified: "Unverified", pending: "Not reviewed", pass: "Pass", not_applicable: "Not applicable", delegated: "Delegated"
};

const priorityRank: Record<DesignRule["priority"], number> = { P0: 0, P1: 1, P2: 2, P3: 3 };

export const isSkippedRule = (rule: TraceRule) => rule.explanation.outcome === "no_match" || rule.explanation.outcome === "duplicate";

/** The latest verdict wins; an ungraded rule is delegated once review_ui handed it back, else not reviewed yet. */
export function ruleStatus(rule: TraceRule): RuleStatus {
  if (rule.verdict) return rule.verdict;
  return rule.timeline.some((event) => event.kind === "delegated") ? "delegated" : "pending";
}

type EventOf<K extends UiRuleTraceEvent["kind"]> = Extract<UiRuleTraceEvent, { kind: K }>;

/** The most recent event of one kind, by timestamp. */
export function latestEvent<K extends UiRuleTraceEvent["kind"]>(rule: TraceRule, kind: K): EventOf<K> | undefined {
  return [...rule.timeline].filter((event): event is EventOf<K> => event.kind === kind).sort((a, b) => a.at.localeCompare(b.at)).at(-1);
}

export const sortedEvents = (rule: TraceRule) => [...rule.timeline].sort((a, b) => a.at.localeCompare(b.at));

/** The rule ID's last segment ("workflows/actionable-row-opens-record" → "actionable-row-opens-record") and its namespace. */
export function splitRuleId(ruleId: string) {
  const slash = ruleId.lastIndexOf("/");
  return slash < 0 ? { namespace: "", name: ruleId } : { namespace: ruleId.slice(0, slash), name: ruleId.slice(slash + 1) };
}

export const byPriority = (a: TraceRule, b: TraceRule) => priorityRank[a.priority] - priorityRank[b.priority];

/** Recommended and requested rules in display order: status first, then priority, then selection order. */
export function orderedRules(rules: TraceRule[]) {
  return rules
    .map((rule, index) => ({ rule, index }))
    .sort((a, b) => statusOrder.indexOf(ruleStatus(a.rule)) - statusOrder.indexOf(ruleStatus(b.rule)) || byPriority(a.rule, b.rule) || a.index - b.index)
    .map(({ rule }) => rule);
}

export const stringList = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : typeof value === "string" && value ? value.split(/,\s*/) : [];
export const stringValue = (value: unknown) => typeof value === "string" ? value : undefined;
export const instructionsOf = (rule: TraceRule) => latestEvent(rule, "recommended")?.instructions ?? {};

/** Required visible text and images a judge rule needs, and which were captured or reported missing. */
export function judgeTexts(rule: TraceRule) {
  const instructions = instructionsOf(rule);
  const evidence = latestEvent(rule, "evidence");
  const missing = new Set(evidence?.missing ?? []);
  const captured = new Set([...(evidence?.text ?? []), ...(evidence?.images ?? [])]);
  const required = [...stringList(instructions.requiredText), ...stringList(instructions.requiredImages)];
  const ids = [...new Set([...required, ...missing])];
  return ids.map((id) => ({ id, state: missing.has(id) ? "missing" as const : captured.has(id) ? "captured" as const : evidence ? "missing" as const : "pending" as const }));
}

/** What keeps an unverified rule from a verdict, in one short phrase for the list and a sentence for the detail. */
export function blocker(rule: TraceRule): { short: string; title: string; detail?: string } | null {
  if (ruleStatus(rule) !== "unverified") return null;
  const verdict = latestEvent(rule, "verdict");
  const evidence = latestEvent(rule, "evidence");
  if (rule.enforcement === "judge") {
    const texts = judgeTexts(rule);
    const missing = texts.filter((text) => text.state === "missing");
    if (missing.length) {
      return {
        short: "text missing",
        title: `Clef couldn’t grade this — ${missing.length} of ${texts.length} required ${texts.length === 1 ? "text is" : "texts are"} missing`,
        detail: `Capture ${missing.map((text) => text.id).join(", ")} with capture.readText, then resubmit to review_ui.`
      };
    }
    if (verdict?.judge && verdict.judge.confidence < verdict.judge.threshold) {
      const { confidence, threshold } = verdict.judge;
      return {
        short: `${confidence.toFixed(2)} / ${threshold.toFixed(2)}`,
        title: `Clef’s confidence ${confidence.toFixed(2)} is below the ${threshold.toFixed(2)} threshold`,
        detail: "Capture clearer text or screenshots of the affected controls and resubmit to review_ui."
      };
    }
  }
  if (rule.enforcement === "probe" && !evidence?.observations.length) {
    return { short: "no evidence", title: "No probe evidence was submitted", detail: verdict?.reason ?? stringValue(instructionsOf(rule).check) };
  }
  return { short: "unverified", title: "review_ui could not verify this rule", detail: verdict?.reason };
}

/* ----------------------------------------------------------------------------------------------
 * Why a rule applied
 * -------------------------------------------------------------------------------------------- */

const lineOf = (entry: ConditionCheck["evidence"][number]) => entry.line ?? Number(/:(\d+)\b/.exec(entry.text)?.[1] ?? NaN);

export type Trigger = { kind: ConditionCheck["kind"] | "explicit"; label: string; detail?: string; lines: number[] };

/** Matched conditions as compact chips: "Button :3 :120 :142", "dialog surface", "path src/**\/*.vue". */
export function triggers(rule: TraceRule): Trigger[] {
  if (rule.explanation.outcome === "explicit") return [{ kind: "explicit", label: "Requested by ID", detail: "in review_ui", lines: [] }];
  const matched = rule.explanation.conditions.filter((condition) => condition.matched);
  if (!matched.length) return [{ kind: "global", label: "Every change", detail: "no conditions", lines: [] }];
  return matched.map((condition) => {
    const lines = [...new Set(condition.evidence.map(lineOf).filter((line) => Number.isFinite(line)))].sort((a, b) => a - b);
    switch (condition.kind) {
      case "component": return { kind: condition.kind, label: condition.value, lines };
      case "surface": return { kind: condition.kind, label: condition.value, detail: "surface", lines: [] };
      case "path": return { kind: condition.kind, label: condition.value, detail: "path", lines: [] };
      case "css": return { kind: condition.kind, label: "Style change", lines };
      case "global": return { kind: condition.kind, label: "Every change", detail: "no conditions", lines: [] };
      case "region": return { kind: condition.kind, label: condition.value, detail: "region", lines: [] };
    }
  });
}

/** The single reason a recommended rule was chosen, for the Change tab's tally. */
export function selectionReason(rule: TraceRule) {
  if (rule.explanation.outcome === "explicit") return "Requested by ID";
  const kinds = new Set(rule.explanation.conditions.filter((condition) => condition.matched).map((condition) => condition.kind));
  if (kinds.has("region")) return "Matched an app map region";
  if (kinds.has("component")) return "Matched a component";
  if (kinds.has("surface")) return "Matched a surface only";
  if (kinds.has("path")) return "Matched the file path";
  if (kinds.has("css")) return "Matched a style change";
  return "Apply to every change";
}

/* ----------------------------------------------------------------------------------------------
 * Lint batches
 * -------------------------------------------------------------------------------------------- */

export type LintBatch = { tool: string; command: string; linterRules: string[]; rules: TraceRule[] };

const shellQuote = (value: string) => /^[A-Za-z0-9_./@+-]+$/.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`;

/**
 * Lint rules as the commands the agent runs: one per linter over every file its rules cover. Instructions without a
 * tool and files (older traces) keep their own command.
 */
export function lintBatches(rules: TraceRule[]): LintBatch[] {
  const batches = new Map<string, LintBatch & { files: Set<string> }>();
  for (const rule of [...rules].sort(byPriority)) {
    const instructions = instructionsOf(rule);
    const command = stringValue(instructions.command) ?? "";
    const tool = stringValue(instructions.tool);
    const files = stringList(instructions.files);
    const key = tool && files.length ? `tool:${tool}` : `command:${command}`;
    const batch = batches.get(key) ?? { tool: tool ?? (command.split(/\s+/).find((word) => /lint/.test(word)) || "lint"), command, linterRules: [], rules: [], files: new Set<string>() };
    batch.rules.push(rule);
    if (tool && files.length) files.forEach((file) => batch.files.add(file));
    for (const linterRule of stringList(instructions.rule)) if (!batch.linterRules.includes(linterRule)) batch.linterRules.push(linterRule);
    batches.set(key, batch);
  }
  return [...batches.entries()]
    .map(([key, { files, ...batch }]) => key.startsWith("tool:") ? { ...batch, command: `pnpm exec ${batch.tool} ${[...files].sort().map(shellQuote).join(" ")}` } : batch)
    .sort((a, b) => b.rules.length - a.rules.length || a.tool.localeCompare(b.tool));
}

/* ----------------------------------------------------------------------------------------------
 * Change tab
 * -------------------------------------------------------------------------------------------- */

export type ComponentStat = { name: string; importLines: number[]; usageLines: number[]; surfaces: string[]; rules: TraceRule[] };

/** Every detected component with where it is used, the surfaces it implies and the recommended rules it triggered. */
export function componentStats(trace: UiRuleTrace, recommended: TraceRule[]): ComponentStat[] {
  const names = new Set([...(trace.change.components ?? []), ...(trace.change.detections ?? []).filter((detection) => detection.kind === "component").map((detection) => detection.name)]);
  return [...names].map((name) => {
    const detections = (trace.change.detections ?? []).filter((detection) => detection.kind === "component" && detection.name === name);
    const lines = (imports: boolean) => [...new Set(detections.filter((detection) => detection.match.trim().startsWith("import") === imports).map((detection) => detection.line))].sort((a, b) => a - b);
    const surfaces = [...new Set((trace.change.detections ?? []).filter((detection) => detection.kind === "surface" && detection.via === name).map((detection) => detection.name))];
    const rules = recommended.filter((rule) => rule.explanation.conditions.some((condition) => condition.kind === "component" && condition.matched && condition.value === name));
    return { name, importLines: lines(true), usageLines: lines(false), surfaces, rules };
  }).sort((a, b) => b.rules.length - a.rules.length || a.name.localeCompare(b.name));
}

/** Changed files split into those with a UI detection and the rest. */
export function splitChangedFiles(trace: UiRuleTrace) {
  const detected = new Set((trace.change.detections ?? []).map((detection) => detection.file));
  if (trace.screen?.file) detected.add(trace.screen.file);
  const files = trace.change.changedFiles;
  const ui = files.filter((file) => detected.has(file));
  return { ui: ui.length ? ui : files, other: ui.length ? files.filter((file) => !detected.has(file)) : [] };
}

export function statusCounts(rules: TraceRule[]) {
  const counts = Object.fromEntries(statusOrder.map((status) => [status, 0])) as Record<RuleStatus, number>;
  for (const rule of rules) counts[ruleStatus(rule)]++;
  return counts;
}

/* ----------------------------------------------------------------------------------------------
 * Skipped rules
 * -------------------------------------------------------------------------------------------- */

const orList = (values: string[]) => values.length <= 1 ? values.join("") : `${values.slice(0, -1).join(", ")} or ${values.at(-1)}`;
const basename = (file?: string) => file?.split("/").at(-1);

/** The group a skipped rule falls in, e.g. "Component not rendered". */
export function skipReason(rule: TraceRule) {
  if (rule.explanation.outcome === "duplicate") return "Replaced by an earlier set";
  const kinds = new Set(rule.explanation.conditions.map((condition) => condition.kind));
  if (kinds.size !== 1) return "Conditions not met";
  const [kind] = kinds;
  return { css: "No style change", component: "Component not rendered", surface: "Surface not present", path: "File path didn’t match", global: "Conditions not met", region: "Region not touched" }[kind];
}

/** What the rule would need, for the list: "needs MainWorkArea or AppLayout". */
export function skipNeed(rule: TraceRule) {
  if (rule.explanation.outcome === "duplicate") return `replaced by ${rule.explanation.hiddenBy?.ruleSet?.name ?? "an earlier set"}`;
  const conditions = rule.explanation.conditions;
  if (!conditions.length) return "no conditions recorded";
  if (conditions.every((condition) => condition.kind === "css")) return "needs a style change";
  if (conditions.every((condition) => condition.kind === "path")) return "needs a matching file path";
  return `needs ${orList(conditions.map((condition) => condition.value))}`;
}

/** One plain sentence on why a skipped rule did not apply to this change. */
export function skipSentence(rule: TraceRule, trace: UiRuleTrace) {
  if (rule.explanation.outcome === "duplicate") return rule.explanation.summary;
  const conditions = rule.explanation.conditions;
  const kinds = new Set(conditions.map((condition) => condition.kind));
  const values = conditions.map((condition) => condition.value);
  const subject = basename(trace.screen?.file) ?? "This change";
  const none = values.length === 1 ? "doesn’t render it" : values.length === 2 ? "renders neither" : "renders none of them";
  if (kinds.size === 1 && kinds.has("component")) return `It only applies when the change renders ${orList(values)}. ${subject} ${none}.`;
  if (kinds.size === 1 && kinds.has("surface")) return `It only applies to ${orList(values)} surfaces. This change has ${trace.change.surfaces?.length ? orList(trace.change.surfaces).replace(" or ", " and ") : "no detected surface"}.`;
  if (kinds.size === 1 && kinds.has("css")) return "It only applies when a stylesheet changes. This change has no style change.";
  if (kinds.size === 1 && kinds.has("path")) return `It only applies to files matching ${orList(values)}. No changed file matched.`;
  if (kinds.size === 1 && kinds.has("region")) return `It only applies to ${orList(values)} in the app map. ${trace.change.targets?.length ? `This change touches ${orList([...new Set(trace.change.targets.map((target) => target.name))]).replace(" or ", " and ")}.` : "This change touches no mapped region."}`;
  return rule.explanation.summary;
}
