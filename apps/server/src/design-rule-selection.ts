import {
  canonicalProbes, isCanonicalProbe, probeObservationId,
  type DesignRule, type DesignRuleManifest, type RuleSelectionChange
} from "../../shared/design-rules.js";
import type { ReviewTarget } from "../../shared/app-map.js";
import { deferredReason, rulePassOf, type CheckPass } from "../../shared/check-passes.js";
import type { RuleSetRef } from "../../shared/design-rule-sets.js";
import { compareVersions, upgradeCommand } from "../../shared/ui-change-detection.js";
import type { ConditionCheck, RuleExplanation, TraceRuleRef } from "../../shared/ui-rule-traces.js";

/**
 * Rules plus where they came from. `database` is a workspace rule set (each rule carries the revision that last
 * changed it); `github` was read at `commit`; `submitted` is agent-supplied text. A github or submitted manifest
 * that replaces a database set for one request keeps that set's `ruleSet` identity but has no revisions.
 */
export type LoadedManifest = {
  // Null for a database rule set that is not bound to a repository.
  repository: string | null;
  path: string | null;
  commit?: string;
  // Database sets bound to a repository: relative prose links resolve against this branch (default branch when unset).
  branch?: string;
  provenance: "github" | "submitted" | "database";
  ruleSet?: RuleSetRef | null;
  headRevisionId?: string | null;
  // Rule ID to the revision that last changed it; database provenance only.
  revisionIds?: Readonly<Record<string, string>>;
  references?: Readonly<Record<string, string | undefined>>;
  manifest: DesignRuleManifest;
};

export type RuleSource = { url: string | null; revision: string; provenance: LoadedManifest["provenance"]; manifest: string };
export type SelectedRule = {
  reference?: string;
  id: string;
  summary: string;
  priority: DesignRule["priority"];
  enforcement: DesignRule["enforcement"];
  ruleSet: RuleSetRef | null;
  revisionId: string | null;
  source: RuleSource;
  matchedBy: string[];
  // The check pass the rule runs in (its declared pass, or derived from its probe; lint, judge and agent rules are shape).
  pass: CheckPass;
  // Only set when the installed lint package is older than the rule's introducedIn (or missing): it cannot report the rule.
  status?: "upgrade_required";
  instructions: Record<string, unknown>;
};
/**
 * Every rule selectDesignRules looked at, in manifest order, and why it was or was not recommended. `source` is the
 * manifest identity (RuleSource.manifest).
 */
export type RuleConsideration = TraceRuleRef & Pick<DesignRule, "enforcement" | "priority" | "summary"> & {
  // The rule's check pass, as selectDesignRules derived it.
  pass?: CheckPass;
  // The rule's own plain-English explanation (DesignRule.explanation). `explanation` is why it was or was not recommended.
  ruleExplanation?: string;
  explanation: RuleExplanation;
  instructions?: Record<string, unknown>;
};
export type RuleSelection = Record<DesignRule["enforcement"], SelectedRule[]> & { considered: number; skipped: number; considerations: RuleConsideration[] };
export type RuleMatch = RuleExplanation & { outcome: "recommended" | "no_match"; reasons: string[]; files: string[]; targets?: ReviewTarget[] };
export type LintUpgrade = { package: string; installed: string | null; required: string; command: string };

const STYLE_FILE = /\.(?:css|scss|sass|less|pcss|styl)$/i;
const SCRIPT_FILE = /\.(?:[cm]?[jt]sx?|vue|svelte)$/i;
const priorityOrder = { P0: 0, P1: 1, P2: 2, P3: 3 } as const;
const MAX_EVIDENCE = 5;

/**
 * Picks the rules a change can affect and says how to enforce each one. Pure: no I/O, no clock.
 * `appliesTo` conditions are OR-ed unless the rule sets match: "all"; a rule without any condition applies to every change.
 */
export function selectDesignRules(manifests: LoadedManifest[], change: RuleSelectionChange): RuleSelection {
  const selection: RuleSelection = { lint: [], probe: [], judge: [], agent: [], considered: 0, skipped: 0, considerations: [] };
  const seen = new Map<string, { ruleSet: RuleSetRef | null; revisionId: string | null }>();
  for (const loaded of manifests) {
    const manifest = manifestIdentity(loaded);
    for (const rule of loaded.manifest.rules) {
      selection.considered++;
      const reference = loaded.references?.[rule.id];
      const ref = { ruleSet: loaded.ruleSet ?? null, revisionId: loaded.revisionIds?.[rule.id] ?? null, ...(reference ? { reference } : {}) };
      const match = matchRule(rule, change);
      const consideration = { ruleId: rule.id, ...ref, source: manifest, enforcement: rule.enforcement, priority: rule.priority, summary: rule.summary, pass: rulePassOf(rule),
        ...(rule.explanation ? { ruleExplanation: rule.explanation } : {}) };
      // The first manifest listed wins a duplicated ID, so an app manifest cannot shadow a shared rule silently.
      const winner = seen.get(rule.id);
      if (winner) {
        selection.skipped++;
        selection.considerations.push({ ...consideration, explanation: { outcome: "duplicate", conditions: match.conditions, hiddenBy: winner,
          summary: `Hidden: ${winner.ruleSet ? `rule set ${winner.ruleSet.name}` : "an earlier manifest"} defines ${rule.id} earlier in precedence order.` } });
        continue;
      }
      seen.set(rule.id, { ruleSet: ref.ruleSet, revisionId: ref.revisionId });
      const { reasons, files, targets, ...explanation } = match;
      if (match.outcome !== "recommended") {
        selection.skipped++;
        selection.considerations.push({ ...consideration, explanation });
        continue;
      }
      const base: Record<string, unknown> & { command?: unknown } = { ...instructionsFor(rule, files), ...(targets?.length ? targetInstructions(targets) : {}) };
      // A lint rule with no changed file to lint has nothing to run, so its package version does not matter.
      const upgrade = base.command === null ? undefined : lintUpgrade(rule, change);
      const instructions = { ...base, ...upgrade?.instructions };
      selection.considerations.push({ ...consideration, explanation, instructions });
      selection[rule.enforcement].push({
        id: rule.id,
        summary: rule.summary,
        priority: rule.priority,
        enforcement: rule.enforcement,
        ...ref,
        source: ruleSource(loaded, rule.source, manifest),
        matchedBy: reasons,
        pass: consideration.pass,
        ...(upgrade?.status ? { status: upgrade.status } : {}),
        instructions
      });
    }
  }
  for (const tier of ["lint", "probe", "judge", "agent"] as const) {
    selection[tier].sort((a, b) => priorityOrder[a.priority] - priorityOrder[b.priority] || a.id.localeCompare(b.id));
  }
  return selection;
}

/** A rule select_ui_rules or review_ui leaves for a later pass, as both list it. */
export type DeferredRule = { ruleId: string; reference?: string; ruleSet: RuleSetRef | null; revisionId: string | null; pass: CheckPass };

/**
 * Splits a selection by check pass: the tiers keep only rules in `passes`, and every other selected rule is deferred.
 * Each deferred rule's consideration gains deferredPass and says so in its summary, so the trace explains the deferral.
 * `keep` holds rules graded regardless of their pass (rules the agent dismissed, which are not applicable).
 */
export function deferByPass<T extends Omit<RuleSelection, "considered" | "skipped">>(selection: T, passes: readonly CheckPass[],
  keep: (rule: SelectedRule) => boolean = () => false): { selection: T; deferred: SelectedRule[] } {
  const deferred: SelectedRule[] = [];
  const tiers = Object.fromEntries((["lint", "probe", "judge", "agent"] as const).map(tier => [tier, selection[tier].filter(rule => {
    if (passes.includes(rule.pass) || keep(rule)) return true;
    deferred.push(rule);
    return false;
  })]));
  const passOf = new Map(deferred.map(rule => [traceKey(rule), rule.pass]));
  const considerations = selection.considerations.map(rule => {
    const pass = rule.explanation.outcome === "duplicate" ? undefined : passOf.get(`${rule.ruleId}@${rule.ruleSet?.id ?? rule.source}`);
    return pass ? { ...rule, explanation: { ...rule.explanation, deferredPass: pass, summary: `${rule.explanation.summary} ${deferredReason(pass)}` } } : rule;
  });
  return { selection: { ...selection, ...tiers, considerations }, deferred };
}
const traceKey = (rule: SelectedRule) => `${rule.id}@${rule.ruleSet?.id ?? rule.source.manifest}`;

/** How select_ui_rules and review_ui list a deferred rule. */
export const deferredEntry = (rule: SelectedRule): DeferredRule =>
  ({ ruleId: rule.id, ...(rule.reference ? { reference: rule.reference } : {}), ruleSet: rule.ruleSet, revisionId: rule.revisionId, pass: rule.pass });

/**
 * Checks every appliesTo condition against the change. `reasons` and `files` drive selection; `conditions` say what
 * matched (citing describe-ui-change detections by file and line when present) and, on a miss, what was compared.
 */
export function matchRule(rule: DesignRule, change: RuleSelectionChange): RuleMatch {
  const applies = rule.appliesTo;
  // Region conditions need the app map's targets. Without a map they are set aside so the rule is selected exactly
  // as it would be without them: missing context never drops a rule.
  const hasMap = Boolean(change.appMap);
  const regionConditions = applies?.regions ?? [];
  const setAside: ConditionCheck[] = hasMap ? [] : regionConditions.map(condition => ({ kind: "region", value: regionLabel(condition), matched: false, evidence: [],
    checked: "The change has no app map (.bugspray/app-map.json), so this region condition was set aside." }));
  const legacy = Boolean(applies && ([applies.components, applies.surfaces, applies.paths].some(list => list?.length) || applies.css));
  if (!applies || (!legacy && !(hasMap && regionConditions.length))) {
    const global: ConditionCheck = { kind: "global", value: "global", matched: true, evidence: [{ text: "No appliesTo conditions: applies to every change." }], checked: "The rule has no appliesTo conditions." };
    return setAside.length
      ? { outcome: "recommended", reasons: ["global"], files: [...change.changedFiles], conditions: setAside,
        summary: "Recommended: the rule only attaches to app map regions and this change has no app map, so it is kept until the map says otherwise." }
      : { outcome: "recommended", reasons: ["global"], files: [...change.changedFiles], summary: "Recommended: the rule has no appliesTo conditions, so it applies to every change.", conditions: [global] };
  }
  const reasons: string[] = [];
  const files = new Set<string>();
  const conditions: ConditionCheck[] = [];
  const matchedTargets = new Map<string, ReviewTarget>();
  const detected = (kind: "component" | "surface" | "style", name?: string) =>
    (change.detections ?? []).filter(item => item.kind === kind && (name === undefined || item.name === name)).slice(0, MAX_EVIDENCE);
  const at = (item: { file: string; line: number }) => `${item.file.split("/").at(-1)}:${item.line}`;
  const named = (list: string[] | undefined, none: string) => list?.length ? list.join(", ") : none;
  for (const component of applies.components ?? []) {
    const matched = Boolean(change.components?.includes(component));
    if (matched) reasons.push(`component:${component}`);
    const hits = detected("component", component);
    conditions.push({ kind: "component", value: component, matched,
      evidence: !matched ? [] : hits.length ? hits.map(item => ({ text: `component ${component}, ${at(item)}, ${item.match}`, file: item.file, line: item.line })) : [{ text: `component ${component}` }],
      checked: `The change renders ${named(change.components, "no design-system components")}${matched ? "" : `; not ${component}`}.` });
  }
  for (const surface of applies.surfaces ?? []) {
    const matched = Boolean(change.surfaces?.includes(surface));
    if (matched) reasons.push(`surface:${surface}`);
    const hits = detected("surface", surface);
    conditions.push({ kind: "surface", value: surface, matched,
      evidence: !matched ? [] : hits.length ? hits.map(item => ({ text: `surface ${surface}${item.via ? ` via ${item.via}` : ""}, ${at(item)}, ${item.match}`, file: item.file, line: item.line })) : [{ text: `surface ${surface}` }],
      checked: `The change's surfaces are ${named(change.surfaces, "none")}${matched ? "" : `; not ${surface}`}.` });
  }
  for (const pattern of applies.paths ?? []) {
    const glob = globToRegExp(pattern);
    const hits = change.changedFiles.filter(file => glob.test(file));
    if (hits.length) {
      reasons.push(`path:${pattern}`);
      hits.forEach(file => files.add(file));
    }
    const shown = change.changedFiles.slice(0, MAX_EVIDENCE).join(", ") + (change.changedFiles.length > MAX_EVIDENCE ? ` and ${change.changedFiles.length - MAX_EVIDENCE} more` : "");
    conditions.push({ kind: "path", value: pattern, matched: hits.length > 0,
      evidence: hits.slice(0, MAX_EVIDENCE).map(file => ({ text: `path ${pattern} matched ${file}`, file })),
      checked: hits.length ? `${hits.length} of ${change.changedFiles.length} changed files match ${pattern}.` : `No changed file matches ${pattern}: ${shown || "no files changed"}.` });
  }
  if (applies.css) {
    const styles = change.changedFiles.filter(file => STYLE_FILE.test(file));
    const matched = styles.length > 0 || Boolean(change.styleChanged);
    if (matched) {
      reasons.push("css");
      styles.forEach(file => files.add(file));
    }
    const blocks = change.styleChanged ? detected("style") : [];
    const evidence = [
      ...styles.map(file => ({ text: `css: ${file} changed`, file })),
      ...blocks.map(item => ({ text: `css: <style> block changed, ${at(item)}`, file: item.file, line: item.line })),
      ...(change.styleChanged && !blocks.length ? [{ text: "css: <style> block changed" }] : [])
    ].slice(0, MAX_EVIDENCE);
    conditions.push({ kind: "css", value: "css", matched, evidence,
      checked: matched ? `${styles.length} stylesheet${styles.length === 1 ? "" : "s"} changed${change.styleChanged ? " and a <style> block changed" : ""}.` : "No stylesheet changed and no <style> block changed." });
  }
  if (hasMap) {
    const targets = change.targets ?? [];
    for (const condition of regionConditions) {
      const value = regionLabel(condition);
      const hits = targets.filter(target => targetMatches(target, condition));
      if (hits.length) {
        reasons.push(`region:${value}`);
        for (const target of hits) {
          files.add(target.file);
          matchedTargets.set(targetKey(target), target);
        }
      }
      conditions.push({ kind: "region", value, matched: hits.length > 0,
        evidence: hits.slice(0, MAX_EVIDENCE).map(target => ({ text: `region ${describeTarget(target)}`, file: target.file })),
        checked: hits.length
          ? `${hits.length} of ${targets.length} changed region${targets.length === 1 ? "" : "s"} match ${value}.`
          : targets.length
            ? `The change touches ${targets.slice(0, MAX_EVIDENCE).map(describeTarget).join("; ")}${targets.length > MAX_EVIDENCE ? ` and ${targets.length - MAX_EVIDENCE} more` : ""}; none is ${value}.`
            : "The app map covers none of the changed files." });
    }
  }
  conditions.push(...setAside);
  if (!reasons.length) {
    const checked = conditions.filter(condition => !setAside.includes(condition))
      .map(condition => condition.kind === "css" ? "css" : `${condition.kind} ${condition.value}`).join(", ");
    return { outcome: "no_match", reasons, files: [], conditions, summary: `Not recommended: no appliesTo condition matched (checked ${checked}).` };
  }
  if (applies.match === "all") {
    const kinds = [...new Set(conditions.filter(condition => !setAside.includes(condition)).map(condition => condition.kind))];
    const unmet = kinds.filter(kind => !conditions.some(condition => condition.kind === kind && condition.matched));
    if (unmet.length) {
      const plural = { component: "components", surface: "surfaces", path: "paths", css: "css", global: "global", region: "regions" } as const;
      return { outcome: "no_match", reasons: [], files: [], conditions,
        summary: `Not recommended: the rule needs every kind of condition to match, and no ${unmet.map(kind => plural[kind]).join(" or ")} condition did.` };
    }
  }
  const first = conditions.flatMap(condition => condition.matched ? condition.evidence : []).find(item => item.file);
  const label = conditions.filter(condition => condition.matched).map(condition => condition.kind === "css" ? "css" : `${condition.kind} ${condition.value}`).join(applies.match === "all" ? " and " : ", ");
  const location = first ? ` (${first.line ? at({ file: first.file!, line: first.line }) : first.file})` : "";
  const targetList = [...matchedTargets.values()];
  // Component and surface matches carry no file list; fall back to every changed file.
  return { outcome: "recommended", reasons, files: files.size ? [...files] : [...change.changedFiles], conditions,
    ...(targetList.length ? { targets: targetList } : {}),
    summary: `Recommended: ${label} matched${location}.${setAside.length ? " Region conditions were set aside: the change has no app map." : ""}` };
}

type RegionCondition = NonNullable<NonNullable<DesignRule["appliesTo"]>["regions"]>[number];

/** "drawer saves=itself", "saves=itself" or "drawer", the same form as a line in the rule editor. */
export function regionLabel(condition: RegionCondition): string {
  const facts = Object.entries(condition.facts ?? {}).sort(([a], [b]) => a.localeCompare(b)).map(([key, value]) => `${key}=${value}`);
  return [...(condition.kind ? [condition.kind] : []), ...facts].join(" ");
}

function targetMatches(target: ReviewTarget, condition: RegionCondition): boolean {
  if (condition.kind && condition.kind !== target.kind) return false;
  return Object.entries(condition.facts ?? {}).every(([key, value]) => target.facts[key] === value);
}

const targetKey = (target: ReviewTarget) => `${target.region}#${target.mode?.id ?? ""}`;

/** "Question editor (drawer), mode Existing question, via Question turns". */
export function describeTarget(target: ReviewTarget): string {
  return `${target.name} (${target.kind})${target.mode ? `, mode ${target.mode.name}` : ""}${target.via ? `, via ${target.via.name}` : ""}`;
}

/** Where the agent should look for this rule: each matched region, mode and view. */
function targetInstructions(targets: ReviewTarget[]) {
  return {
    targets: targets.map(target => ({ region: target.region, name: target.name, view: target.view, ...(target.mode ? { mode: target.mode } : {}), ...(target.via ? { via: target.via } : {}) })),
    where: `Check this rule on ${targets.map(target => `${describeTarget(target)} at ${target.view}`).join("; ")}.`
  };
}

const manifestIdentity = (loaded: LoadedManifest) =>
  loaded.repository && loaded.path ? `${loaded.repository}:${loaded.path}` : `rule-set:${loaded.ruleSet?.name ?? loaded.manifest.owner}`;

/**
 * Compares a lint rule's introducedIn with the installed version the agent reported. A missing or older install is
 * upgrade_required; no reported entry (an older describe-ui-change) or an unparseable version (workspace:*, a git URL)
 * is unknown, never upgrade_required.
 */
function lintUpgrade(rule: DesignRule, change: RuleSelectionChange) {
  if (rule.enforcement !== "lint" || !rule.lint.introducedIn) return undefined;
  const { package: name, version: required } = rule.lint.introducedIn;
  const installed = change.lintPackages?.find(entry => entry.name === name);
  const comparison = installed?.version ? compareVersions(installed.version, required) : null;
  if (installed && (installed.version === null || (comparison !== null && comparison < 0))) {
    const upgrade: LintUpgrade = { package: name, installed: installed.version, required, command: upgradeCommand(change.packageManager, name, required) };
    return { status: "upgrade_required" as const, instructions: { upgrade,
      check: `${installed.version === null ? `${name} is not installed` : `The installed ${name} ${installed.version} is older than ${required}`}, so it cannot report ${[rule.lint.rule].flat().join(", ")}. Run \`${upgrade.command}\` first; the lint result is unverified until then.` } };
  }
  if (installed && comparison !== null) return undefined;
  return { instructions: { versionCheck: "unknown",
    check: `${installed ? `Could not compare the installed ${name} ${installed.version}` : `No installed version of ${name} was reported`}; confirm it is ${required} or newer, which introduced ${[rule.lint.rule].flat().join(", ")}, then run the lint command and confirm it reports nothing. Bugspray does not run lint.` } };
}

function ruleSource(loaded: LoadedManifest, source: string, manifest: string): RuleSource {
  if (source.startsWith("https://")) return { url: source, revision: "external", provenance: loaded.provenance, manifest };
  const [file, anchor] = source.split("#");
  const directory = (loaded.path ?? "").split("/").slice(0, -1);
  const relative = [...directory, ...file.split("/")].filter(part => part && part !== ".").join("/");
  // Database sets follow their bound branch (HEAD is GitHub's default branch); other sources are pinned to a commit.
  const revision = loaded.commit ?? (loaded.provenance === "database" ? (loaded.repository ? loaded.branch ?? "HEAD" : "unbound") : "uncommitted");
  const linkable = loaded.repository && (loaded.commit || loaded.provenance === "database");
  return {
    url: linkable ? `https://github.com/${loaded.repository}/blob/${revision}/${relative}${anchor ? `#${anchor}` : ""}` : null,
    revision,
    provenance: loaded.provenance,
    manifest
  };
}

function instructionsFor(rule: DesignRule, files: string[]): Record<string, unknown> {
  switch (rule.enforcement) {
    case "lint": {
      const pattern = rule.lint.tool === "stylelint" ? /\.(?:css|scss|sass|less|pcss|vue|svelte)$/i : SCRIPT_FILE;
      const targets = files.filter(file => pattern.test(file));
      return {
        tool: rule.lint.tool,
        rule: rule.lint.rule,
        files: targets,
        command: targets.length ? `pnpm exec ${rule.lint.tool} ${targets.map(shellQuote).join(" ")}` : null,
        check: targets.length
          ? `Run locally and confirm ${[rule.lint.rule].flat().join(", ")} report nothing. Bugspray does not run lint.`
          : `No changed file is linted by ${rule.lint.tool}; nothing to run.`
      };
    }
    case "probe": {
      const canonical = isCanonicalProbe(rule.probe.id) ? canonicalProbes[rule.probe.id] : undefined;
      if (!canonical) {
        return {
          probeId: rule.probe.id, canonical: false, steps: rule.probe.steps,
          check: "Bugspray ships no helper for this probe id yet; review_ui reports the rule unverified. Exercise the steps and report the outcome yourself."
        };
      }
      return {
        probeId: rule.probe.id,
        canonical: true,
        helperVersion: canonical.version,
        steps: rule.probe.steps,
        supply: canonical.targets,
        observations: canonical.expect.map(item => probeObservationId(rule.probe.id, item.observation)),
        call: `await probes.run(${JSON.stringify(rule.probe.id)}, { ${Object.keys(canonical.targets).join(", ")} })`,
        check: "Run the Bugspray helper from a verified baseline and submit its stamped observations to review_ui. Hand-written observations are unverified."
      };
    }
    case "judge":
      return {
        criterion: rule.judge.criterion,
        requiredText: rule.judge.requiredText,
        ...(rule.judge.requiredImages ? { requiredImages: rule.judge.requiredImages } : {}),
        ...(rule.judge.requiredStates ? { requiredStates: rule.judge.requiredStates } : {}),
        ...(rule.judge.appliesWhen ? { appliesWhen: rule.judge.appliesWhen } : {}),
        check: `Collect each example on screen separately with capture.readCopy(instance, location, parts, actions): every listed text ID${rule.judge.requiredStates ? " and the listed control states" : ""} for that example, visible copy only. Use capture.readText for text that appears once${rule.judge.requiredImages ? ", and capture.readImage for images" : ""}. Then submit to review_ui for Clef, which grades each example on its own.`
      };
    case "agent":
      return { check: rule.agent.check, note: "Not machine-checked. Inspect the rendered flow and report your judgment with evidence." };
  }
}

/** The lint tier as one step: a command per linter over the union of its rules' files, run once. */
export type LintStep = {
  rules: number;
  commands: { tool: "eslint" | "stylelint"; command: string; files: string[]; rules: string[] }[];
  // Lint package upgrades to run before linting, from upgrade_required rules.
  upgrades: string[];
  check: string;
};

export function lintStep(lint: SelectedRule[]): LintStep | null {
  if (!lint.length) return null;
  const tools = new Map<"eslint" | "stylelint", { files: Set<string>; rules: Set<string> }>();
  const upgrades = new Set<string>();
  for (const rule of lint) {
    const instructions = rule.instructions as { tool: "eslint" | "stylelint"; rule: string | string[]; files: string[]; command: string | null; upgrade?: LintUpgrade };
    if (rule.status === "upgrade_required" && instructions.upgrade) upgrades.add(instructions.upgrade.command);
    if (!instructions.command) continue;
    const entry = tools.get(instructions.tool) ?? { files: new Set(), rules: new Set() };
    instructions.files.forEach(file => entry.files.add(file));
    [instructions.rule].flat().forEach(name => entry.rules.add(name));
    tools.set(instructions.tool, entry);
  }
  const commands = (["eslint", "stylelint"] as const).flatMap(tool => {
    const entry = tools.get(tool);
    if (!entry) return [];
    const files = [...entry.files].sort();
    return [{ tool, command: `pnpm exec ${tool} ${files.map(shellQuote).join(" ")}`, files, rules: [...entry.rules].sort() }];
  });
  const count = `${lint.length} lint rule${lint.length === 1 ? "" : "s"}`;
  return {
    rules: lint.length,
    commands,
    upgrades: [...upgrades].sort(),
    check: commands.length
      ? `${upgrades.size ? "Run the upgrades first, then run" : "Run"} ${commands.length === 1 ? "this command" : "these commands"} once; together they cover ${count}. Pass review_ui lint: [{ tool, failingRules }] with the linter rule names each run reported (an empty list when clean). Bugspray does not run lint.`
      : `No changed file is linted, so the ${count} have nothing to run.`
  };
}

const shellQuote = (value: string) => /^[A-Za-z0-9_./@+-]+$/.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`;

/** Minimal glob: `**` spans directories, `*` and `?` stay within one segment, `{a,b}` alternates. */
export function globToRegExp(glob: string): RegExp {
  let source = "";
  for (let index = 0; index < glob.length; index++) {
    const char = glob[index];
    if (char === "*" && glob[index + 1] === "*") {
      const slash = glob[index + 2] === "/";
      source += slash ? "(?:.*/)?" : ".*";
      index += slash ? 2 : 1;
    } else if (char === "*") source += "[^/]*";
    else if (char === "?") source += "[^/]";
    else if (char === "{") {
      const end = glob.indexOf("}", index);
      if (end < 0) { source += "\\{"; continue; }
      source += `(?:${glob.slice(index + 1, end).split(",").map(part => part.replace(/[.+^$()|[\]\\]/g, "\\$&").replaceAll("*", "[^/]*")).join("|")})`;
      index = end;
    } else source += char.replace(/[.+^$()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${source}$`);
}
