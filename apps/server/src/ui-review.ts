import { z } from "zod";
import {
  canonicalProbes, isCanonicalProbe, probeObservationId,
  type DesignRule, type ProbeExpectation
} from "../../shared/design-rules.js";
import { deferredReason, resolvePasses, samePasses, type CheckPass } from "../../shared/check-passes.js";
import { CLEF_APPLIES_THRESHOLD, DEFAULT_CLEF_MIN_CONFIDENCE, UI_REVIEW_PROJECT_LINK_PATH } from "../../shared/design-rule-sets.js";
import type {
  SelectUiRulesInput, UiReviewEvidence, UiReviewInput, UiReviewManifestRequest, UiReviewObservation, UiReviewProjects, UiReviewRule
} from "../../shared/ui-review.js";
import { traceRuleKey } from "../../shared/ui-rule-traces.js";
import { CatalogError } from "./catalog-common.js";
import {
  deferByPass, deferredEntry, lintStep, matchRule, selectDesignRules, type LintUpgrade, type LoadedManifest, type RuleConsideration, type RuleSelection, type SelectedRule
} from "./design-rule-selection.js";
import type { DesignRules } from "./design-rule-types.js";
import { writeStructuredError } from "./observability.js";
import type { TraceEventInput, TraceReviewInput, UiRuleTraces } from "./ui-rule-traces.js";
import { loadDatabaseManifests, loadProjectManifests, type ManifestReader } from "./ui-review-manifests.js";
import { buildUiReviewFeedback } from "./ui-review-feedback.js";

export const CLEF_MODEL = "@cf/cloudflare/clef";
export { DEFAULT_CLEF_MIN_CONFIDENCE };
const verdictSchema = z.enum(["pass", "fail", "unverified"]);
type Verdict = z.infer<typeof verdictSchema> | "not_applicable";
/**
 * Why a check is unfinished, as far as Bugspray knows it. `missing_evidence`: a required piece of text, state, image
 * or stamped observation was not submitted or could not be used. `low_confidence`: Clef answered, but its confidence
 * (or its answer to the rule's condition) was below the project's threshold. `model_undecided`: Clef chose its
 * "evidence is insufficient" option. `check_unavailable`: Bugspray could not run the check (no helper, Clef down,
 * timed out or malformed, a lint package to upgrade, too many examples). Reasons state the known cause only; Bugspray
 * never guesses why Clef was uncertain.
 */
export type UnverifiedBecause = "missing_evidence" | "low_confidence" | "model_undecided" | "check_unavailable";
// `explanation` is the same cause in plain words for the feedback; `reason` keeps the technical detail.
const unverified = (because: UnverifiedBecause, reason: string, extra: Record<string, unknown> & { explanation?: string } = {}) =>
  ({ verdict: "unverified" as const, unverifiedBecause: because, reason, ...extra });
const unavailable = {
  model: "The judging model is unavailable.", timeout: "The judging model timed out.", invalid: "The judging model returned an unusable answer.",
  failed: "The request to the judging model failed.", helper: "Bugspray has no automated helper for this check yet.",
  drift: "The rule's expected behavior does not match Bugspray's helper, so the measurement cannot be trusted.",
  lint: "The installed lint package is too old to report this rule.", evaluable: "Bugspray cannot evaluate this kind of rule.",
  limit: "There were more examples than one review judges; review the rest separately."
};
const probeEvidence = "The automated helper's measurement is missing or could not be used.";
/** Judge rules grade at most this many examples (label/helper pairs, repeated messages) per review. */
export const MAX_JUDGED_EXAMPLES = 8;

// https://developers.cloudflare.com/workers-ai/models/clef/ (schema-input.json / schema-output.json)
type ClefQuestion =
  | { type: "choice"; instructions: string; criteria: Record<string, string> }
  | { type: "noul"; instructions: string; criteria?: { true: string; false: string } };
type ClefRequest = {
  model: "clef";
  state: string;
  questions: Record<string, ClefQuestion>;
  images?: { content_type: string; base64: string }[];
};
export type ClefInvoker = (model: typeof CLEF_MODEL, input: ClefRequest, signal: AbortSignal) => Promise<unknown>;
/** `traces` records why each rule was selected and what review_ui did with it (select_ui_rules returns its traceId). */
export type UiReviewDependencies = { invoke?: ClefInvoker; readManifest?: ManifestReader; traces?: UiRuleTraces };

/** What UI review reads from the workspace's rule sets (DesignRules, or a fake in self-checks). */
export type UiRuleSource = Pick<DesignRules, "countProjects" | "listProjects" | "loadProjectRuleSets" | "recordProjectRepository">;
/**
 * Where projects come from. Once the database holds any UI review project it is the only source; until then the
 * BUGSPRAY_UI_REVIEW_PROJECTS fallback (`environment`, parsed lazily so a database workspace ignores it) applies.
 */
export type UiReviewConfiguration = { rules?: UiRuleSource; environment?: () => UiReviewProjects | undefined };

export const ENVIRONMENT_FALLBACK_NOTICE = "Using the BUGSPRAY_UI_REVIEW_PROJECTS environment fallback until a UI review project is created in Bugspray Settings.";
export const ENVIRONMENT_REPOSITORY_NOTICE = "repository was not recorded: environment fallback projects keep no repository history.";

type ResolvedProject = {
  id: string;
  configurationSource: "database" | "environment";
  clefMinConfidence: number | null | undefined;
  // Legacy hand-copied rules (environment only).
  rules?: UiReviewRule[];
  hasRuleSources: boolean;
  notices: string[];
  // Database projects only: marks the repository whose project link named this project as last seen.
  recordRepository?: (repository: string) => Promise<void>;
  load(requests: UiReviewManifestRequest[] | undefined, reader: ManifestReader | undefined): Promise<{ manifests: LoadedManifest[]; notices: string[] }>;
};

const clefResponse = z.object({
  model: z.string().min(1).max(120),
  answers: z.object({
    criterion: z.object({
      type: z.literal("choice"),
      choice: verdictSchema,
      confidence: z.number().min(0).max(1),
      probabilities: z.record(z.string(), z.number().min(0).max(1)).optional()
    }),
    applies: z.object({ type: z.literal("noul"), noul: z.number().min(0).max(1) }).optional()
  })
});

/** Probe facts the server requires, per canonical observation, before trusting a measurement. */
const requiredFacts: Partial<Record<string, Record<string, boolean | string>>> = {
  "row-opens-record.record-detail": { clickedInteractive: false },
  "row-opens-record.record-detail-via-keyboard": { reachedByTab: true },
  "keyboard-opens-record.record-detail-via-keyboard": { reachedByTab: true }
};
const factFailures: Record<string, string> = {
  clickedInteractive: "The helper could only click inside a link or control; supply a noninteractive cell so the row itself is tested.",
  reachedByTab: "The target was not reached with the Tab key, so keyboard activation was not exercised."
};

type JudgeSpec = {
  criterion: string; requiredText: string[]; requiredImages?: string[]; requiredStates?: { id: string; state: string }[]; appliesWhen?: string;
};

export async function reviewUi(input: UiReviewInput, configuration: UiReviewConfiguration, deps: UiReviewDependencies = {}) {
  const project = await resolveProject(configuration, input.project);
  const { evidence } = input;
  const trace = input.traceId ? await requireTrace(input.traceId, project.id, deps.traces) : undefined;
  const passes = reviewPasses(input, trace);
  const notices = [...project.notices, ...await recordRepository(project, input.repository, "review_ui")];
  const minConfidence = project.clefMinConfidence ?? DEFAULT_CLEF_MIN_CONFIDENCE;
  const judge = (spec: JudgeSpec) => evaluateJudge(spec, evidence, minConfidence, deps.invoke);

  // Tenant-configured (legacy) rules, selected by evidence scope and focus. They carry no pass, so they are shape.
  let configured: Record<string, unknown>[] = [];
  if (project.rules) {
    const inScope = project.rules.filter(rule => rule.scope === evidence.scope);
    const focus = input.focus?.toLowerCase();
    const focused = focus && focus !== evidence.scope && focus !== evidence.screen.toLowerCase()
      ? inScope.filter(rule => [rule.id, ...(rule.topics ?? [])].some(topic => topic.toLowerCase() === focus))
      : inScope;
    const selected = focused.length ? focused : inScope;
    if (!inScope.length && !project.hasRuleSources) notices.push("No configured rules apply to the submitted evidence scope.");
    else if (inScope.length && !focused.length) notices.push("Focus did not match a configured topic or rule. Reviewed the submitted scope.");
    configured = await Promise.all(selected.map(async rule => ({
      id: rule.id,
      ruleSet: null,
      revisionId: null,
      criterion: rule.criterion,
      source: rule.source,
      method: rule.method,
      pass: "shape",
      ...(rule.priority ? { priority: rule.priority } : {}),
      ...(rule.feedback ? { feedback: rule.feedback } : {}),
      ...passes.includes("shape") ? await evaluateConfiguredRule(rule, evidence, judge) : deferredOutcome("shape")
    })));
  }

  // Repository-owned manifest rules, selected by the change or named explicitly.
  let manifestResults: Record<string, unknown>[] = [];
  let delegated: { lint: SelectedRule[]; agent: SelectedRule[] } | undefined;
  let ruleSources: ReturnType<typeof describeSources> = [];
  let traceId = input.traceId;
  // How each manifest rule's failure reads in the feedback: its feedback extension and plain-English explanation.
  let ruleText = { feedback: new Map<string, DesignRule["feedback"]>(), explanations: new Map<string, string>() };
  if (project.hasRuleSources && (input.change || input.ruleIds)) {
    const loaded = await project.load(input.manifests, deps.readManifest);
    notices.push(...loaded.notices);
    ruleSources = describeSources(loaded.manifests);
    const picked = input.ruleIds
      ? pickRules(loaded.manifests, input.ruleIds, input.change, notices)
      : selectDesignRules(loaded.manifests, input.change!);
    // Dismissed rules are not applicable whatever their pass; every other rule outside the passes is deferred, not graded.
    const dismissals = matchDismissals(input.dismissed, picked, notices);
    const { selection: chosen, deferred } = deferByPass(picked, passes, rule => dismissals.has(rule));
    const lintReports = new Map((input.lint ?? []).map(report => [report.tool, report.failingRules]));
    const lintReport = (rule: SelectedRule) => {
      const instructions = rule.instructions as { tool: "eslint" | "stylelint"; command: string | null };
      return instructions.command ? lintReports.get(instructions.tool) : undefined;
    };
    // A lint package too old to report a rule is never delegated as if it could pass: the rule is unverified until upgraded.
    const lintable = chosen.lint.filter(rule => rule.status !== "upgrade_required");
    delegated = { lint: lintable.filter(rule => !lintReport(rule)), agent: chosen.agent.filter(rule => !dismissals.has(rule)) };
    const upgradeRequired = chosen.lint.filter(rule => rule.status === "upgrade_required");
    const graded: TraceReviewInput = [];
    const considered = new Map(chosen.considerations.filter(rule => rule.explanation.outcome !== "duplicate").map(rule => [traceRuleKey(rule), rule]));
    const consideration = (selected: SelectedRule) => considered.get(traceRuleKey({ ruleId: selected.id, ruleSet: selected.ruleSet, source: selected.source.manifest }))!;
    manifestResults = upgradeRequired.map(selected => {
      const { instructions, ...summary } = selected;
      const upgrade = instructions.upgrade as LintUpgrade;
      const outcome = { verdict: "unverified" as const, unverifiedBecause: "check_unavailable" as const, explanation: unavailable.lint, evidence: [], upgrade,
        reason: `${upgrade.package} ${upgrade.installed === null ? "is not installed" : `${upgrade.installed} is installed`} but ${upgrade.required} or newer is required to report this rule. Run \`${upgrade.command}\`, then lint again.` };
      // Recorded like any other unverified verdict, never as delegated: the installed lint package cannot report it.
      graded.push({ consideration: consideration(selected), verdict: outcome.verdict, events: [traceVerdict(outcome, selected.revisionId)] });
      return { ...summary, ...outcome };
    });
    const rules = indexRules(loaded.manifests);
    ruleText = { feedback: new Map([...rules].map(([id, rule]) => [id, rule.feedback])),
      explanations: new Map([...rules].flatMap(([id, rule]) => rule.explanation ? [[id, rule.explanation] as const] : [])) };
    // Reported by the agent: lint runs it made and rules it dismissed. Recorded as verdicts, marked reportedBy agent.
    const reported = (selected: SelectedRule, outcome: { verdict: Verdict; reason: string }) => {
      const { instructions: _instructions, ...summary } = selected;
      graded.push({ consideration: consideration(selected), verdict: outcome.verdict, events: [traceVerdict({ ...outcome, reportedBy: "agent" }, selected.revisionId)] });
      return { ...summary, ...outcome, evidence: [], reportedBy: "agent" };
    };
    for (const selected of lintable) {
      const failing = lintReport(selected);
      if (!failing) continue;
      const { tool, rule: names } = selected.instructions as { tool: string; rule: string | string[] };
      const hits = [names].flat().filter(name => failing.includes(name));
      manifestResults.push(reported(selected, hits.length
        ? { verdict: "fail", reason: `The agent's ${tool} run reported ${hits.join(", ")}.` }
        : { verdict: "pass", reason: `The agent's ${tool} run reported none of ${[names].flat().join(", ")}.` }));
    }
    for (const selected of [...chosen.probe, ...chosen.judge, ...chosen.agent]) {
      const reason = dismissals.get(selected);
      if (reason) manifestResults.push(reported(selected, { verdict: "not_applicable", reason: `Dismissed by the agent: ${reason}` }));
    }
    for (const selected of deferred) {
      const { instructions: _instructions, ...summary } = selected;
      // Recorded on the trace as deferred (explanation.deferredPass), with no evidence and no verdict.
      graded.push({ consideration: consideration(selected), events: [] });
      manifestResults.push({ ...summary, ...deferredOutcome(selected.pass) });
    }
    manifestResults.push(...await Promise.all([...chosen.probe, ...chosen.judge].filter(selected => !dismissals.has(selected)).map(async selected => {
      const rule = rules.get(selected.id)!;
      const { instructions: _instructions, ...summary } = selected;
      const outcome: Record<string, unknown> = rule.enforcement === "probe"
        ? evaluateCanonicalProbe(rule, evidence)
        : rule.enforcement === "judge" ? await judge(rule.judge) : unverified("check_unavailable", "Not evaluable.", { evidence: [], explanation: unavailable.evaluable });
      graded.push({ consideration: consideration(selected), verdict: outcome.verdict as Verdict,
        events: [...rule.enforcement === "probe" || rule.enforcement === "judge" ? [traceEvidence(rule, evidence, selected.revisionId)] : [], traceVerdict(outcome, selected.revisionId)] });
      return { ...summary, ...outcome };
    })));
    if (deps.traces) {
      for (const selected of [...delegated.lint, ...delegated.agent]) {
        graded.push({ consideration: consideration(selected), events: [{ kind: "delegated", tier: selected.enforcement as "lint" | "agent" }] });
      }
      traceId ??= await deps.traces.create({ project: project.id, origin: "review", screen: input.change?.screen ?? { name: evidence.screen },
        change: traceChange(input.change), considerations: traceOrder(chosen, deferred), passes });
      // Promise.all resolves in input order, but graded was filled as each evaluation finished.
      const order = new Map([...chosen.probe, ...chosen.judge, ...chosen.lint, ...chosen.agent, ...deferred].map((rule, index) => [consideration(rule), index]));
      await deps.traces.appendReview(traceId, graded.sort((a, b) => order.get(a.consideration)! - order.get(b.consideration)!));
    }
  } else if (project.hasRuleSources) {
    notices.push("Pass change (changed files, components, surfaces) or ruleIds to evaluate this project's design rules.");
  } else if (input.change || input.ruleIds || input.manifests) {
    notices.push("This project has no rule manifests configured; change, ruleIds and manifests were ignored.");
  }

  return {
    ...identify(project, input.repository),
    screen: evidence.screen,
    scope: evidence.scope,
    viewport: evidence.viewport,
    ...(input.focus ? { focus: input.focus } : {}),
    ...(project.rules ? { supportedScopes: [...new Set(project.rules.map(rule => rule.scope))] } : {}),
    ...(ruleSources.length ? { ruleSources } : {}),
    passesRun: passes,
    clefMinConfidence: minConfidence,
    notices,
    // Plain-language feedback first; results below keep the rule IDs, verdicts, scores and evidence.
    feedback: buildUiReviewFeedback({ results: [...configured, ...manifestResults], delegated, ruleText, reviewer: input.reviewerRecommendations, notices }),
    results: [...configured, ...manifestResults],
    ...(delegated ? { delegated } : {}),
    ...(traceId ? { traceId } : {})
  };
}

/** List the design rules a change touches, grouped by tier, with what to run or collect for each. */
export async function selectUiRules(input: SelectUiRulesInput, configuration: UiReviewConfiguration, deps: UiReviewDependencies = {}) {
  const project = await resolveProject(configuration, input.project);
  const recorded = await recordRepository(project, input.repository, "select_ui_rules");
  if (!project.hasRuleSources) {
    throw new Error(`Project ${project.id} has no rule manifests configured. Call review_ui with an empty evidence bundle to list its configured rules.`);
  }
  const loaded = await project.load(input.manifests, deps.readManifest);
  const passes = resolvePasses(input.passes);
  const { selection, deferred } = deferByPass(selectDesignRules(loaded.manifests, input.change), passes);
  const collect = { observations: new Set<string>(), text: new Set<string>(), images: new Set<string>(), states: new Map<string, { id: string; state: string }>() };
  for (const rule of selection.probe) for (const id of (rule.instructions.observations as string[] | undefined) ?? []) collect.observations.add(id);
  for (const rule of selection.judge) {
    for (const id of rule.instructions.requiredText as string[]) collect.text.add(id);
    for (const id of (rule.instructions.requiredImages as string[] | undefined) ?? []) collect.images.add(id);
    for (const item of (rule.instructions.requiredStates as { id: string; state: string }[] | undefined) ?? []) collect.states.set(`${item.id}:${item.state}`, item);
  }
  const traceId = deps.traces && await deps.traces.create({ project: project.id, origin: "select", screen: input.change.screen ?? null,
    change: traceChange(input.change), considerations: traceOrder(selection, deferred), passes });
  return {
    ...identify(project, input.repository),
    ...(traceId ? { traceId } : {}),
    ruleSources: describeSources(loaded.manifests),
    notices: [...project.notices, ...recorded, ...loaded.notices, ...selectionNotices(input.change, selection.lint)],
    considered: selection.considered,
    skipped: selection.skipped,
    // The lint tier as one step to run once; tiers.lint lists the rules it covers without per-rule commands.
    lint: lintStep(selection.lint),
    passesRun: passes,
    tiers: { lint: selection.lint.map(slimLint), probe: selection.probe, judge: selection.judge, agent: selection.agent },
    // Rules in passes this request did not run: not in the tiers, and nothing to collect for them yet.
    deferred: deferred.map(deferredEntry),
    collect: { observations: [...collect.observations], text: [...collect.text], images: [...collect.images], states: [...collect.states.values()] },
    context: designContext(input.change),
    next: `${input.change.contextGaps?.length ? `Before reviewing, tell the user about the ${input.change.contextGaps.length} context gap${input.change.contextGaps.length === 1 ? "" : "s"} in context.gaps: a significant component no app map region owns. Ask whether to add it to the app map or treat it as an open design question; do not guess an owner. ` : ""}${selection.lint.some(rule => rule.status === "upgrade_required") ? "Upgrade the lint packages named by upgrade_required rules first. " : ""}Run the lint step once. Then read each probe, judge and agent rule against your diff and dismiss the ones your change cannot affect, each with a one-sentence reason citing the diff; never dismiss a rule because it is hard to check. Run each remaining canonical probe helper and collect the listed text, control states and images in your local browser, one capture.readCopy call per example on screen (each label/helper pair or repeated message), then call review_ui with the same project and change (and the same manifests, if you sent any), the evidence bundle, lint (each tool's reported rule names) and dismissed${traceId ? `, and traceId ${traceId}, so its verdicts join this trace` : `${input.passes ? ", and the same passes" : ""}`}. Report agent-tier checks yourself, citing each rule's ruleSet and revisionId.${deferred.length ? ` ${deferred.length} rule${deferred.length === 1 ? " is" : "s are"} deferred to later passes (deferred): collect nothing for ${deferred.length === 1 ? "it" : "them"} now, and report ${deferred.length === 1 ? "it" : "them"} apart from failures and unfinished checks.` : ""}`
  };
}

/**
 * What the app map said about this change, for the agent to read before checking rules. `status` is missing when the
 * repository has no .bugspray/app-map.json (region conditions were set aside), unmapped when the map covers none of
 * the changed files.
 */
export function designContext(change: SelectUiRulesInput["change"]) {
  if (!change.appMap) {
    return { status: "missing" as const, note: "No app map was read, so rules that attach to regions were kept as if they had no region conditions. Add .bugspray/app-map.json to target them." };
  }
  const targets = change.targets ?? [];
  return {
    status: targets.length ? "mapped" as const : "unmapped" as const,
    appMap: change.appMap,
    targets,
    gaps: change.contextGaps ?? [],
    ...(targets.length ? {} : { note: "The app map covers none of the changed files; only component, surface, path and style conditions applied." })
  };
}

/**
 * Records the repository on a database project. A failure is logged and never fails the review; environment
 * projects record nothing and say so. Returns the notices to add.
 */
async function recordRepository(project: ResolvedProject, repository: string | undefined, tool: string): Promise<string[]> {
  if (!repository) return [];
  if (!project.recordRepository) return [ENVIRONMENT_REPOSITORY_NOTICE];
  try {
    await project.recordRepository(repository);
  } catch (error) {
    writeStructuredError("ui_review_repository_record_failed", error, { tool, project: project.id, repository });
  }
  return [];
}

/** The project, the repository as passed, and where the project came from, which both tools echo first. */
const identify = (project: ResolvedProject, repository: string | undefined) =>
  ({ project: project.id, ...(repository ? { repository } : {}), configurationSource: project.configurationSource });

/** The refusal for a key no project has, pointing at the project link that named it. */
const unknownProject = (key: string, keys: string[]) => new Error(`No UI review project ${JSON.stringify(key)} exists in this workspace. `
  + `Check "project" in ${UI_REVIEW_PROJECT_LINK_PATH} (the repository's project link). Available projects: ${keys.length ? keys.join(", ") : "none"}. `
  + "Call list_ui_review_projects to see them.");

/** A lint rule as select_ui_rules lists it: the lint step carries the command and files. */
function slimLint(rule: SelectedRule): SelectedRule {
  const { command: _command, files: _files, ...instructions } = rule.instructions;
  const own = rule.status === "upgrade_required" || instructions.versionCheck !== undefined;
  return { ...rule, instructions: { ...instructions, check: own ? instructions.check : "Covered by the lint step." } };
}

/**
 * The probe, judge and agent rules the agent dismissed, with its reasons. A dismissal names a rule ID and, when the
 * ID is in several sets, its ruleSet; one that names a lint rule or no selected rule is refused with a notice.
 */
function matchDismissals(dismissed: UiReviewInput["dismissed"], chosen: Omit<RuleSelection, "considered" | "skipped">, notices: string[]) {
  const matched = new Map<SelectedRule, string>();
  for (const entry of dismissed ?? []) {
    const named = (rule: SelectedRule) => rule.id === entry.ruleId && (!entry.ruleSet || rule.ruleSet?.name === entry.ruleSet);
    const hits = [...chosen.probe, ...chosen.judge, ...chosen.agent].filter(named);
    if (hits.length) hits.forEach(rule => matched.set(rule, entry.reason));
    else if (chosen.lint.some(named)) notices.push(`${entry.ruleId} is a lint rule and was not dismissed: the linter decides lint rules.`);
    else notices.push(`${entry.ruleId}${entry.ruleSet ? ` in ${entry.ruleSet}` : ""} was not dismissed: it is not a rule selected for this change.`);
  }
  return matched;
}

/** How the change was detected and which lint rules the installed packages cannot report. */
function selectionNotices(change: SelectUiRulesInput["change"], lint: SelectedRule[]) {
  const notices: string[] = [];
  if (change.detectionSource?.source !== "project") {
    notices.push(`Components and surfaces were detected with the built-in Acorn preset because no project change detection settings were passed. Call get_ui_change_detection and pass its result to describe-ui-change.mjs --detection so detection follows this project's design system.${change.detectionSource?.warning ? ` describe-ui-change warned: ${change.detectionSource.warning}` : ""}`);
  }
  const upgrades = lint.filter(rule => rule.status === "upgrade_required");
  if (upgrades.length) {
    notices.push(`Upgrade required before linting: ${upgrades.map(rule => {
      const upgrade = rule.instructions.upgrade as LintUpgrade;
      return `${rule.id} needs ${upgrade.package} ${upgrade.required} (installed: ${upgrade.installed ?? "none"})`;
    }).join("; ")}. review_ui reports these rules unverified until the package is upgraded.`);
  }
  return notices;
}

async function resolveProject(configuration: UiReviewConfiguration, key: string): Promise<ResolvedProject> {
  const { rules } = configuration;
  if (rules && await rules.countProjects() > 0) {
    let loaded: Awaited<ReturnType<UiRuleSource["loadProjectRuleSets"]>>;
    try {
      loaded = await rules.loadProjectRuleSets(key);
    } catch (error) {
      if (error instanceof CatalogError && error.status === 404) throw unknownProject(key, (await rules.listProjects()).map(project => project.key));
      throw error;
    }
    return {
      id: loaded.project.key,
      configurationSource: "database",
      clefMinConfidence: loaded.project.clefMinConfidence,
      hasRuleSources: true,
      notices: [],
      recordRepository: repository => rules.recordProjectRepository(loaded.project.key, repository),
      load: (requests, reader) => loadDatabaseManifests(loaded, requests, reader)
    };
  }
  const projects = configuration.environment?.();
  if (!projects) {
    throw new Error("No UI review projects are configured for this workspace. Create a UI review project and its rule sets in Bugspray Settings.");
  }
  const project = projects.find(project => project.id === key);
  if (!project) throw unknownProject(key, projects.map(project => project.id));
  return {
    id: project.id,
    configurationSource: "environment",
    clefMinConfidence: project.clefMinConfidence,
    rules: project.rules,
    hasRuleSources: Boolean(project.manifests),
    notices: [ENVIRONMENT_FALLBACK_NOTICE],
    load: (requests, reader) => loadProjectManifests(project, requests, reader)
  };
}

function describeSources(manifests: LoadedManifest[]) {
  return manifests.map(({ repository, path, commit, branch, provenance, ruleSet, headRevisionId, manifest }) => ({
    ruleSet: ruleSet ?? null, headRevisionId: headRevisionId ?? null,
    repository, path, ...(branch ? { branch } : {}), commit: commit ?? null, provenance, owner: manifest.owner, rules: manifest.rules.length
  }));
}

function indexRules(manifests: LoadedManifest[]) {
  const rules = new Map<string, DesignRule>();
  for (const { manifest } of manifests) for (const rule of manifest.rules) if (!rules.has(rule.id)) rules.set(rule.id, rule);
  return rules;
}

function pickRules(manifests: LoadedManifest[], ids: string[], change: UiReviewInput["change"], notices: string[]): Omit<RuleSelection, "considered" | "skipped"> {
  const originals = indexRules(manifests);
  // A hidden extension must never select a different rule that happens to use the same machine ID.
  const references = new Map<string, string>();
  for (const loaded of manifests) for (const rule of loaded.manifest.rules) {
    const reference = loaded.references?.[rule.id];
    if (reference && originals.get(rule.id) === rule) references.set(reference, rule.id);
  }
  const wanted = new Set(ids.map(id => references.get(id.toUpperCase()) ?? id));
  // Explicit IDs bypass appliesTo: select the named rules as if they applied to every change.
  const named = manifests.map(loaded => ({ ...loaded, manifest: { ...loaded.manifest,
    rules: loaded.manifest.rules.filter(rule => wanted.has(rule.id)).map(rule => ({ ...rule, appliesTo: undefined })) } }));
  const selection = selectDesignRules(named, change ?? { changedFiles: [] });
  const explain = (id: string) => change ? matchRule(originals.get(id)!, change) : undefined;
  const relabel = (rules: SelectedRule[]) => rules.map(rule => {
    const reasons = explain(rule.id)?.reasons ?? [];
    return { ...rule, matchedBy: reasons.length ? reasons : ["explicit"] };
  });
  // The trace explains the original rule (with its appliesTo) against the change, if one was given.
  const considerations = selection.considerations.map((rule): RuleConsideration => {
    if (rule.explanation.outcome === "duplicate") return rule;
    const match = explain(rule.ruleId);
    return { ...rule, explanation: { outcome: "explicit", conditions: match?.conditions ?? [],
      summary: `Named explicitly in review_ui ruleIds${match ? `; appliesTo ${match.outcome === "recommended" ? "also matched" : "did not match"}` : ""}.` } };
  });
  const result = { lint: relabel(selection.lint), probe: relabel(selection.probe), judge: relabel(selection.judge), agent: relabel(selection.agent), considerations };
  const unknown = ids.filter(id => !originals.has(id) && !references.has(id.toUpperCase()));
  if (unknown.length) notices.push(`Unknown rule IDs ignored: ${unknown.join(", ")}.`);
  return result;
}

async function requireTrace(traceId: string, project: string, traces: UiRuleTraces | undefined) {
  if (!traces) throw new Error("This workspace does not record rule traces. Call review_ui without traceId.");
  let trace: Awaited<ReturnType<UiRuleTraces["summary"]>>;
  try {
    trace = await traces.summary(traceId);
  } catch (error) {
    if (error instanceof CatalogError && error.status === 404) {
      throw new CatalogError(404, "not_found", `No rule trace ${traceId} exists. Pass the traceId select_ui_rules returned, or omit it.`);
    }
    throw error;
  }
  if (trace.project !== project) throw new CatalogError(400, "validation", `Rule trace ${traceId} belongs to project ${trace.project}, not ${project}.`);
  return trace;
}

/**
 * The passes review_ui grades: the trace's when it references one (a request naming other passes is refused, since
 * the trace recorded which rules were deferred), else the requested passes, else every pass.
 */
function reviewPasses(input: UiReviewInput, trace: { id: string; passes: CheckPass[] } | undefined): CheckPass[] {
  if (!trace) return resolvePasses(input.passes);
  if (input.passes && !samePasses(resolvePasses(input.passes), trace.passes)) {
    throw new CatalogError(400, "validation", `Rule trace ${trace.id} was selected for the ${trace.passes.join(", ")} pass${trace.passes.length === 1 ? "" : "es"}. `
      + "Call review_ui with the same passes (or omit passes to use the trace's), or call select_ui_rules again for the passes you want.");
  }
  return trace.passes;
}

/** A rule left for a later pass: never graded in this request, whatever evidence was sent. */
const deferredOutcome = (pass: CheckPass) => ({ verdict: "deferred" as const, deferredPass: pass, reason: deferredReason(pass), evidence: [] });

/** Recommended and explicit rules in the order the response lists them (deferred ones last), then skipped rules in manifest order. */
function traceOrder(selection: Omit<RuleSelection, "considered" | "skipped">, deferred: SelectedRule[]) {
  const order = new Map([...selection.lint, ...selection.probe, ...selection.judge, ...selection.agent, ...deferred]
    .map((rule, index) => [traceRuleKey({ ruleId: rule.id, ruleSet: rule.ruleSet, source: rule.source.manifest }), index]));
  const rank = (rule: RuleConsideration) => order.get(traceRuleKey(rule)) ?? order.size;
  return [...selection.considerations].sort((a, b) => rank(a) - rank(b));
}

const traceChange = ({ screen: _screen, ...change }: UiReviewInput["change"] = { changedFiles: [] }) => change;

/** Evidence IDs only: never the visible text, images or probe facts sent with them. */
function traceEvidence(rule: Extract<DesignRule, { enforcement: "probe" | "judge" }>, evidence: UiReviewEvidence, revisionId: string | null): TraceEventInput {
  if (rule.enforcement === "probe") {
    const id = rule.probe.id;
    const expected = isCanonicalProbe(id) ? canonicalProbes[id].expect.map(item => probeObservationId(id, item.observation)) : [];
    const observed = evidence.observations.filter(observation => expected.includes(observation.id));
    const missing = expected.filter(item => !observed.some(observation => observation.id === item));
    return { kind: "evidence", revisionId, text: [], images: [], ...(missing.length ? { missing } : {}),
      observations: observed.map(({ id, probe }) => ({ id, stamped: Boolean(probe), ...(probe ? { probe: { id: probe.id, version: probe.version } } : {}) })) };
  }
  const text = rule.judge.requiredText.filter(id => evidence.text.some(item => item.id === id));
  const images = (rule.judge.requiredImages ?? []).filter(id => evidence.images?.some(item => item.id === id));
  const states = (rule.judge.requiredStates ?? []).map(item => `${item.id}:${item.state}`);
  const measured = new Set((evidence.states ?? []).filter(item => item.value !== null).map(item => `${item.id}:${item.state}`));
  const missing = [...rule.judge.requiredText, ...rule.judge.requiredImages ?? []].filter(id => !text.includes(id) && !images.includes(id))
    .concat(states.filter(state => !measured.has(state)));
  return { kind: "evidence", revisionId, observations: [], text, images, ...(missing.length ? { missing } : {}) };
}

function traceVerdict(outcome: Record<string, unknown>, revisionId: string | null): TraceEventInput {
  const judge = outcome.judge as { choice: string; confidence: number; threshold: number; applies?: number; model: string } | undefined;
  return { kind: "verdict", revisionId, verdict: outcome.verdict as Verdict,
    ...(typeof outcome.reason === "string" ? { reason: outcome.reason } : {}),
    ...(judge ? { judge: { choice: judge.choice, confidence: judge.confidence, threshold: judge.threshold, ...(judge.applies !== undefined ? { applies: judge.applies } : {}), model: judge.model } } : {}),
    ...(outcome.reportedBy === "agent" ? { reportedBy: "agent" as const } : {}) };
}

async function evaluateConfiguredRule(rule: UiReviewRule, evidence: UiReviewEvidence, judge: (spec: JudgeSpec) => Promise<Record<string, unknown>>) {
  if (rule.method === "unsupported") {
    return unverified("check_unavailable", rule.reason, { evidence: [], explanation: rule.reason });
  }
  if (rule.method === "browser") {
    // Configured browser probes compare observations the agent measured itself.
    const measurements = rule.probes.map(expected => {
      const observed = evidence.observations.find(observation => observation.id === expected.id);
      if (!observed) return { expected, ...unverified("missing_evidence", "The required observation is missing.", { explanation: probeEvidence }) };
      return { expected, observed, ...compareObservation(expected, observed) };
    });
    return { measurement: "agent-reported", ...combined(measurements), evidence: measurements };
  }
  return judge(rule);
}

/** Canonical probe rules accept only observations a Bugspray helper stamped with a supported version. */
type ProbeOutcome = { measurement: "canonical"; verdict: Verdict; reason?: string; unverifiedBecause?: UnverifiedBecause; evidence: unknown[]; [key: string]: unknown };

export function evaluateCanonicalProbe(rule: Extract<DesignRule, { enforcement: "probe" }>, evidence: UiReviewEvidence): ProbeOutcome {
  const id = rule.probe.id;
  if (!isCanonicalProbe(id)) {
    return { measurement: "canonical", ...unverified("check_unavailable", `Bugspray ships no canonical helper for probe ${id}.`, { explanation: unavailable.helper }), evidence: [] };
  }
  const canonical = canonicalProbes[id];
  if (rule.probe.expect && !sameExpectations(rule.probe.expect, canonical.expect)) {
    return { measurement: "canonical", evidence: [], expected: canonical.expect,
      ...unverified("check_unavailable", `The manifest's expectation for ${id} differs from Bugspray's canonical helper v${canonical.version}. Align the manifest or the helper.`, { explanation: unavailable.drift }) };
  }
  const measurements = canonical.expect.map(expectation => {
    const observationId = probeObservationId(id, expectation.observation);
    const expected = { id: observationId, state: expectation.state, before: expectation.before, after: expectation.after };
    const observed = evidence.observations.find(observation => observation.id === observationId);
    if (!observed) return { expected, ...unverified("missing_evidence", `Run the ${id} helper; observation ${observationId} is missing.`, { explanation: probeEvidence }) };
    const stampReason = !observed.probe ? "The observation was not produced by a Bugspray canonical probe helper."
      : observed.probe.id !== id ? `The observation was stamped by probe ${observed.probe.id}, not ${id}.`
      : observed.probe.version !== canonical.version ? `Probe helper v${observed.probe.version} is not the supported v${canonical.version}; update the helper.`
      : factReason(observationId, observed.probe.facts);
    if (stampReason) return { expected, observed, ...unverified("missing_evidence", stampReason, { explanation: probeEvidence }) };
    return { expected, observed, ...compareObservation(expected, observed) };
  });
  return { measurement: "canonical", probeId: id, helperVersion: canonical.version, ...combined(measurements), evidence: measurements };
}

function factReason(observationId: string, facts: Record<string, unknown> | undefined) {
  for (const [fact, value] of Object.entries(requiredFacts[observationId] ?? {})) {
    if (facts?.[fact] !== value) return factFailures[fact] ?? `The helper did not report ${fact}.`;
  }
  return undefined;
}

function sameExpectations(manifest: readonly ProbeExpectation[], canonical: readonly ProbeExpectation[]) {
  return manifest.length === canonical.length && manifest.every(item => canonical.some(other =>
    other.observation === item.observation && other.state === item.state && other.before === item.before && other.after === item.after));
}

function compareObservation(expected: { state: string; before: boolean; after: boolean }, observed: UiReviewObservation) {
  const reason = observed.state !== expected.state ? "The observation measured a different browser state."
    : observed.before === null || observed.after === null ? "The action or measurement could not be completed."
    : observed.before !== expected.before ? "The required baseline was not observed."
    : undefined;
  if (reason) return unverified("missing_evidence", reason, { explanation: probeEvidence });
  return { verdict: observed.after === expected.after ? "pass" as const : "fail" as const };
}

function combine(measurements: { verdict: string }[]): "pass" | "fail" | "unverified" {
  return measurements.some(m => m.verdict === "fail") ? "fail"
    : measurements.every(m => m.verdict === "pass") ? "pass" : "unverified";
}

/** The combined verdict, with the unfinished reason when every unfinished part shares one. */
function combined(parts: { verdict: string; unverifiedBecause?: UnverifiedBecause }[]) {
  const verdict = combine(parts);
  const causes = new Set(parts.filter(part => part.verdict === "unverified").map(part => part.unverifiedBecause));
  return { verdict, ...(verdict === "unverified" && causes.size === 1 && [...causes][0] ? { unverifiedBecause: [...causes][0] } : {}) };
}


type JudgeText = UiReviewEvidence["text"];
type JudgeStates = NonNullable<UiReviewEvidence["states"]>;
type JudgeImages = NonNullable<UiReviewEvidence["images"]>;

/**
 * Judge rules grade each example on screen separately: every `instance` the evidence groups text or states under
 * (one field's label and helper, one repeated message) gets its own Clef decision, location and exact wording.
 * Text and states without an instance are shared context for every example, such as the dialog heading. Evidence
 * with no instances at all is one example.
 */
async function evaluateJudge(spec: JudgeSpec, evidence: UiReviewEvidence, minConfidence: number, invoke?: ClefInvoker) {
  const wantedText = new Set(spec.requiredText);
  const wantedStates = new Set((spec.requiredStates ?? []).map(item => item.id));
  const instances = [...new Set([
    ...evidence.text.filter(item => item.instance && wantedText.has(item.id)).map(item => item.instance!),
    ...(evidence.states ?? []).filter(item => item.instance && wantedStates.has(item.id)).map(item => item.instance!)
  ])];
  const images = (evidence.images ?? []).filter(item => spec.requiredImages?.includes(item.id));
  const shownImages = images.length ? { images: images.map(({ id, contentType, base64 }) => ({ id, contentType, bytes: Math.floor(base64.length * 3 / 4) })) } : {};
  const judged = instances.length ? instances.slice(0, MAX_JUDGED_EXAMPLES) : [undefined];
  const examples = await Promise.all(judged.map(instance => judgeExample(spec, evidence, instance, images, minConfidence, invoke)));
  for (const instance of instances.slice(MAX_JUDGED_EXAMPLES)) {
    const { text, location } = exampleText(spec, evidence, instance);
    examples.push({ instance, ...(location ? { location } : {}), wording: Object.fromEntries(text.map(item => [item.id, item.text])),
      text: text.map(({ id, text }) => ({ id, text })),
      ...unverified("check_unavailable", `Bugspray judges at most ${MAX_JUDGED_EXAMPLES} examples per rule in one review; review the rest separately.`, { explanation: unavailable.limit }) });
  }
  const shown = { text: examples.flatMap(example => example.text), ...shownImages };
  if (examples.length === 1) {
    // One example: its decision is the rule's, with the same fields a single judgment always returned.
    const [{ text: _text, ...only }] = examples;
    return { ...only, examples, evidence: shown };
  }
  const failed = examples.filter(example => example.verdict === "fail").length;
  const passed = examples.filter(example => example.verdict === "pass").length;
  const outcome = examples.every(example => example.verdict === "not_applicable") ? { verdict: "not_applicable" as const }
    : combined(examples.filter(example => example.verdict !== "not_applicable"));
  const open = examples.length - failed - passed - examples.filter(example => example.verdict === "not_applicable").length;
  return { ...outcome, reason: `Judged ${examples.length} examples: ${failed} failed, ${passed} passed, ${open} unfinished.`, examples, evidence: shown };
}

/** The required text and states one example has: its own, plus shared items without an instance. */
function exampleText(spec: JudgeSpec, evidence: UiReviewEvidence, instance: string | undefined) {
  const pick = <T extends { id: string; instance?: string }>(items: T[], ids: Set<string>) => [...ids].flatMap(id => {
    const own = items.find(item => item.id === id && instance !== undefined && item.instance === instance);
    const shared = items.find(item => item.id === id && item.instance === undefined);
    return own ?? shared ? [own ?? shared!] : [];
  });
  const text = pick(evidence.text, new Set(spec.requiredText));
  const states = (spec.requiredStates ?? []).flatMap(required => {
    const matches = (evidence.states ?? []).filter(item => item.id === required.id && item.state === required.state);
    const found = matches.find(item => instance !== undefined && item.instance === instance) ?? matches.find(item => item.instance === undefined);
    return found ? [found] : [];
  });
  const location = [...text, ...states].find(item => item.instance === instance && item.location)?.location;
  return { text, states, ...(location ? { location } : {}) };
}

async function judgeExample(spec: JudgeSpec, evidence: UiReviewEvidence, instance: string | undefined, images: JudgeImages,
  minConfidence: number, invoke?: ClefInvoker) {
  const { text, states, location } = exampleText(spec, evidence, instance);
  const wording = Object.fromEntries(text.map(item => [item.id, item.text]));
  const controlStates = Object.fromEntries(states.map(item => [`${item.id}.${item.state}`, item.value]));
  const base = { ...(instance ? { instance } : {}), ...(location ? { location } : {}), wording,
    ...(states.length ? { states: controlStates } : {}), text: text.map(({ id, text }) => ({ id, text })) };
  const missing = [
    ...spec.requiredText.filter(id => !text.some(item => item.id === id)).map(id => ({ id, kind: "text" as const })),
    ...(spec.requiredStates ?? []).filter(required => !states.some(item => item.id === required.id && item.state === required.state && item.value !== null))
      .map(required => ({ id: required.id, kind: "state" as const, state: required.state })),
    ...(spec.requiredImages ?? []).filter(id => !images.some(item => item.id === id)).map(id => ({ id, kind: "image" as const }))
  ];
  if (missing.length) {
    // Never grade an incomplete comparison: say exactly what to collect for this example instead.
    const needs = missing.map(item => item.kind === "state" ? `whether ${item.id} is ${item.state}` : `${item.id} ${item.kind}`).join(", ");
    const how = `Collect it with capture.readCopy(${JSON.stringify(instance ?? "<example>")}, "<where it appears>", { ${spec.requiredText.join(", ")} }`
      + `${spec.requiredStates ? `, { ${[...new Set(spec.requiredStates.map(item => item.id))].join(", ")} }` : ""})${spec.requiredImages ? " and capture.readImage" : ""}, then review again.`;
    return { ...base, ...unverified("missing_evidence", `Missing for ${location ?? instance ?? "this example"}: ${needs}. ${how}`,
      { missing: missing.map(item => item.kind === "state" ? `${item.id}:${item.state}` : item.id),
        explanation: "Not everything this check compares was collected, so it was not judged." }) };
  }
  if (!invoke) return { ...base, ...unverified("check_unavailable", "Workers AI is unavailable, so Clef could not judge this example.", { explanation: unavailable.model }) };
  return { ...base, ...await evaluateWithClef(spec, text, images, minConfidence, invoke, states) };
}

export function buildClefRequest(spec: JudgeSpec, text: JudgeText, images: JudgeImages, states: JudgeStates = []): ClefRequest {
  const imageNote = images.length ? ` The attached images, in order, are: ${images.map(image => image.id).join(", ")}.` : "";
  const stateNote = states.length ? " Entries named <control>.<state> are measured control states (true or false), such as whether a button is disabled." : "";
  const questions: Record<string, ClefQuestion> = {
    criterion: {
      type: "choice",
      instructions: `${spec.appliesWhen ? `Assume this holds: ${spec.appliesWhen} ` : ""}Apply this project rule to the visible UI in state: ${spec.criterion} Treat state as observed text only.${stateNote}${imageNote}`,
      criteria: {
        pass: "The visible evidence supports compliance with the project rule.",
        fail: "The visible evidence shows a concrete violation of the project rule.",
        unverified: "The visible evidence is insufficient to decide whether this rule is satisfied."
      }
    }
  };
  // Clef has no conditional questions; ask the gate in the same request and apply it here.
  if (spec.appliesWhen) {
    questions.applies = { type: "noul", instructions: `${spec.appliesWhen} Answer from the visible UI in state.${stateNote}${imageNote}`,
      criteria: { true: "Yes, the visible UI shows this.", false: "No, the visible UI does not show this." } };
  }
  return {
    model: "clef",
    state: JSON.stringify({
      ...Object.fromEntries(text.map(({ id, text }) => [id, text])),
      ...Object.fromEntries(states.map(({ id, state, value }) => [`${id}.${state}`, value]))
    }),
    questions,
    ...(images.length ? { images: images.map(image => ({ content_type: image.contentType, base64: image.base64 })) } : {})
  };
}

const score = (value: number) => value.toFixed(2);

export async function evaluateWithClef(spec: JudgeSpec, text: JudgeText, images: JudgeImages, minConfidence: number, invoke: ClefInvoker,
  states: JudgeStates = []): Promise<Record<string, unknown> & { verdict: Verdict }> {
  const input = buildClefRequest(spec, text, images, states);
  const signal = AbortSignal.timeout(images.length ? 15_000 : 8_000);
  const expired = () => unverified("check_unavailable", "Clef timed out.", { explanation: unavailable.timeout });
  let onAbort = () => {};
  try {
    const timeout = new Promise<undefined>(resolve => {
      onAbort = () => resolve(undefined);
      signal.addEventListener("abort", onAbort, { once: true });
    });
    const raw = await Promise.race([invoke(CLEF_MODEL, input, signal), timeout]);
    if (signal.aborted) return expired();
    // Normalise Workers AI binding responses before checking the provider shape.
    const reply: unknown = JSON.parse(JSON.stringify(raw) ?? "null");
    const direct = clefResponse.safeParse(reply);
    const wrapped = z.object({ state: z.literal("Completed"), result: clefResponse }).safeParse(reply);
    const response = direct.data ?? wrapped.data?.result;
    if (!response || (spec.appliesWhen && !response.answers.applies)) {
      return unverified("check_unavailable", "Clef returned an invalid or incomplete decision.", { explanation: unavailable.invalid });
    }
    const { choice, confidence, probabilities } = response.answers.criterion;
    const applies = response.answers.applies?.noul;
    const judge = { choice, confidence, ...(probabilities ? { probabilities } : {}), ...(applies !== undefined ? { applies } : {}),
      threshold: minConfidence, model: response.model };
    if (applies !== undefined && applies <= 1 - CLEF_APPLIES_THRESHOLD) {
      return { verdict: "not_applicable", reason: `Clef judged that the rule's condition does not hold (p=${score(applies)}).`, judge };
    }
    if (applies !== undefined && applies < CLEF_APPLIES_THRESHOLD) {
      return unverified("low_confidence", `Clef could not decide whether the rule applies (p=${score(applies)}, threshold ${score(CLEF_APPLIES_THRESHOLD)}).`, { judge });
    }
    // Gate on Clef's overall confidence, not on one option's probability: "pass 0.87" with confidence 0.66 stays unfinished.
    if (confidence < minConfidence) {
      const leaning = probabilities?.[choice] !== undefined ? ` Its ${choice} probability was ${score(probabilities[choice])}.` : "";
      return unverified("low_confidence", `Clef confidence ${score(confidence)} is below the ${score(minConfidence)} threshold, so this is not a pass or a change request.${leaning}`, { judge });
    }
    if (choice === "unverified") {
      return unverified("model_undecided", `Clef chose "the visible evidence is insufficient to decide" (confidence ${score(confidence)}).`, { judge });
    }
    return { verdict: choice, judge };
  } catch {
    return signal.aborted ? expired() : unverified("check_unavailable", "Clef request failed.", { explanation: unavailable.failed });
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}
