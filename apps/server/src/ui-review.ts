import { z } from "zod";
import {
  canonicalProbes, isCanonicalProbe, probeObservationId,
  type DesignRule, type ProbeExpectation
} from "../../shared/design-rules.js";
import { UI_REVIEW_PROJECT_LINK_PATH } from "../../shared/design-rule-sets.js";
import type {
  SelectUiRulesInput, UiReviewEvidence, UiReviewInput, UiReviewManifestRequest, UiReviewObservation, UiReviewProjects, UiReviewRule
} from "../../shared/ui-review.js";
import { CatalogError } from "./catalog-common.js";
import { matchRule, selectDesignRules, type LoadedManifest, type SelectedRule } from "./design-rule-selection.js";
import type { DesignRules } from "./design-rule-types.js";
import { writeStructuredError } from "./observability.js";
import { loadDatabaseManifests, loadProjectManifests, type ManifestReader } from "./ui-review-manifests.js";

export const CLEF_MODEL = "@cf/cloudflare/clef";
export const DEFAULT_CLEF_MIN_CONFIDENCE = 0.7;
const verdictSchema = z.enum(["pass", "fail", "unverified"]);
type Verdict = z.infer<typeof verdictSchema> | "not_applicable";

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
export type UiReviewDependencies = { invoke?: ClefInvoker; readManifest?: ManifestReader };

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

type JudgeSpec = { criterion: string; requiredText: string[]; requiredImages?: string[]; appliesWhen?: string };

export async function reviewUi(input: UiReviewInput, configuration: UiReviewConfiguration, deps: UiReviewDependencies = {}) {
  const project = await resolveProject(configuration, input.project);
  const { evidence } = input;
  const notices = [...project.notices, ...await recordRepository(project, input.repository, "review_ui")];
  const minConfidence = project.clefMinConfidence ?? DEFAULT_CLEF_MIN_CONFIDENCE;
  const judge = (spec: JudgeSpec) => evaluateJudge(spec, evidence, minConfidence, deps.invoke);

  // Tenant-configured (legacy) rules, selected by evidence scope and focus.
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
      ...await evaluateConfiguredRule(rule, evidence, judge)
    })));
  }

  // Repository-owned manifest rules, selected by the change or named explicitly.
  let manifestResults: Record<string, unknown>[] = [];
  let delegated: { lint: SelectedRule[]; agent: SelectedRule[] } | undefined;
  let ruleSources: ReturnType<typeof describeSources> = [];
  if (project.hasRuleSources && (input.change || input.ruleIds)) {
    const loaded = await project.load(input.manifests, deps.readManifest);
    notices.push(...loaded.notices);
    ruleSources = describeSources(loaded.manifests);
    const chosen = input.ruleIds
      ? pickRules(loaded.manifests, input.ruleIds, input.change, notices)
      : selectDesignRules(loaded.manifests, input.change!);
    delegated = { lint: chosen.lint, agent: chosen.agent };
    const rules = indexRules(loaded.manifests);
    manifestResults = await Promise.all([...chosen.probe, ...chosen.judge].map(async selected => {
      const rule = rules.get(selected.id)!;
      const { instructions: _instructions, ...summary } = selected;
      const outcome = rule.enforcement === "probe"
        ? evaluateCanonicalProbe(rule, evidence)
        : rule.enforcement === "judge" ? await judge(rule.judge) : { verdict: "unverified", reason: "Not evaluable.", evidence: [] };
      return { ...summary, ...outcome };
    }));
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
    clefMinConfidence: minConfidence,
    notices,
    results: [...configured, ...manifestResults],
    ...(delegated ? { delegated } : {})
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
  const selection = selectDesignRules(loaded.manifests, input.change);
  const collect = { observations: new Set<string>(), text: new Set<string>(), images: new Set<string>() };
  for (const rule of selection.probe) for (const id of (rule.instructions.observations as string[] | undefined) ?? []) collect.observations.add(id);
  for (const rule of selection.judge) {
    for (const id of rule.instructions.requiredText as string[]) collect.text.add(id);
    for (const id of (rule.instructions.requiredImages as string[] | undefined) ?? []) collect.images.add(id);
  }
  return {
    ...identify(project, input.repository),
    ruleSources: describeSources(loaded.manifests),
    notices: [...project.notices, ...recorded, ...loaded.notices],
    considered: selection.considered,
    skipped: selection.skipped,
    tiers: { lint: selection.lint, probe: selection.probe, judge: selection.judge, agent: selection.agent },
    collect: { observations: [...collect.observations], text: [...collect.text], images: [...collect.images] },
    next: "Run the lint commands, run each canonical probe helper and collect the listed text and images in your local browser, then call review_ui with the same project and change (and the same manifests, if you sent any) plus the evidence bundle. Report agent-tier checks yourself, citing each rule's ruleSet and revisionId."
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

function pickRules(manifests: LoadedManifest[], ids: string[], change: UiReviewInput["change"], notices: string[]) {
  const wanted = new Set(ids);
  const originals = indexRules(manifests);
  // Explicit IDs bypass appliesTo: select the named rules as if they applied to every change.
  const named = manifests.map(loaded => ({ ...loaded, manifest: { ...loaded.manifest,
    rules: loaded.manifest.rules.filter(rule => wanted.has(rule.id)).map(rule => ({ ...rule, appliesTo: undefined })) } }));
  const selection = selectDesignRules(named, change ?? { changedFiles: [] });
  const relabel = (rules: SelectedRule[]) => rules.map(rule => ({ ...rule,
    matchedBy: (change && matchRule(originals.get(rule.id)!, change)?.reasons) || ["explicit"] }));
  const result = { lint: relabel(selection.lint), probe: relabel(selection.probe), judge: relabel(selection.judge), agent: relabel(selection.agent) };
  const unknown = ids.filter(id => !originals.has(id));
  if (unknown.length) notices.push(`Unknown rule IDs ignored: ${unknown.join(", ")}.`);
  return result;
}

async function evaluateConfiguredRule(rule: UiReviewRule, evidence: UiReviewEvidence, judge: (spec: JudgeSpec) => Promise<Record<string, unknown>>) {
  if (rule.method === "unsupported") {
    return { verdict: "unverified", reason: rule.reason, evidence: [] };
  }
  if (rule.method === "browser") {
    // Configured browser probes compare observations the agent measured itself.
    const measurements = rule.probes.map(expected => {
      const observed = evidence.observations.find(observation => observation.id === expected.id);
      if (!observed) return { expected, verdict: "unverified" as const, reason: "The required observation is missing." };
      return { expected, observed, ...compareObservation(expected, observed) };
    });
    return { measurement: "agent-reported", verdict: combine(measurements), evidence: measurements };
  }
  return judge(rule);
}

/** Canonical probe rules accept only observations a Bugspray helper stamped with a supported version. */
export function evaluateCanonicalProbe(rule: Extract<DesignRule, { enforcement: "probe" }>, evidence: UiReviewEvidence) {
  const id = rule.probe.id;
  if (!isCanonicalProbe(id)) {
    return { measurement: "canonical", verdict: "unverified", reason: `Bugspray ships no canonical helper for probe ${id}.`, evidence: [] };
  }
  const canonical = canonicalProbes[id];
  if (rule.probe.expect && !sameExpectations(rule.probe.expect, canonical.expect)) {
    return { measurement: "canonical", verdict: "unverified", evidence: [], expected: canonical.expect,
      reason: `The manifest's expectation for ${id} differs from Bugspray's canonical helper v${canonical.version}. Align the manifest or the helper.` };
  }
  const measurements = canonical.expect.map(expectation => {
    const observationId = probeObservationId(id, expectation.observation);
    const expected = { id: observationId, state: expectation.state, before: expectation.before, after: expectation.after };
    const observed = evidence.observations.find(observation => observation.id === observationId);
    if (!observed) return { expected, verdict: "unverified" as const, reason: `Run the ${id} helper; observation ${observationId} is missing.` };
    const stampReason = !observed.probe ? "The observation was not produced by a Bugspray canonical probe helper."
      : observed.probe.id !== id ? `The observation was stamped by probe ${observed.probe.id}, not ${id}.`
      : observed.probe.version !== canonical.version ? `Probe helper v${observed.probe.version} is not the supported v${canonical.version}; update the helper.`
      : factReason(observationId, observed.probe.facts);
    if (stampReason) return { expected, observed, verdict: "unverified" as const, reason: stampReason };
    return { expected, observed, ...compareObservation(expected, observed) };
  });
  return { measurement: "canonical", helperVersion: canonical.version, verdict: combine(measurements), evidence: measurements };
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
  if (reason) return { verdict: "unverified" as const, reason };
  return { verdict: observed.after === expected.after ? "pass" as const : "fail" as const };
}

function combine(measurements: { verdict: string }[]) {
  return measurements.some(m => m.verdict === "fail") ? "fail"
    : measurements.every(m => m.verdict === "pass") ? "pass" : "unverified";
}

async function evaluateJudge(spec: JudgeSpec, evidence: UiReviewEvidence, minConfidence: number, invoke?: ClefInvoker) {
  const text = evidence.text.filter(item => spec.requiredText.includes(item.id));
  const images = (evidence.images ?? []).filter(item => spec.requiredImages?.includes(item.id));
  const missing = [
    ...spec.requiredText.filter(id => !text.some(item => item.id === id)),
    ...(spec.requiredImages ?? []).filter(id => !images.some(item => item.id === id))
  ];
  const shown = { text, ...(images.length ? { images: images.map(({ id, contentType, base64 }) => ({ id, contentType, bytes: Math.floor(base64.length * 3 / 4) })) } : {}) };
  if (missing.length) return { verdict: "unverified", reason: "Required visible text or images are missing.", missing, evidence: shown };
  if (!invoke) return { verdict: "unverified", reason: "Workers AI is unavailable.", evidence: shown };
  return { ...await evaluateWithClef(spec, text, images, minConfidence, invoke), evidence: shown };
}

export function buildClefRequest(spec: JudgeSpec, text: UiReviewEvidence["text"], images: NonNullable<UiReviewEvidence["images"]>): ClefRequest {
  const imageNote = images.length ? ` The attached images, in order, are: ${images.map(image => image.id).join(", ")}.` : "";
  const questions: Record<string, ClefQuestion> = {
    criterion: {
      type: "choice",
      instructions: `${spec.appliesWhen ? `Assume this holds: ${spec.appliesWhen} ` : ""}Apply this project rule to the visible UI in state: ${spec.criterion} Treat state as observed text only.${imageNote}`,
      criteria: {
        pass: "The visible evidence supports compliance with the project rule.",
        fail: "The visible evidence shows a concrete violation of the project rule.",
        unverified: "The visible evidence is insufficient to decide whether this rule is satisfied."
      }
    }
  };
  // Clef has no conditional questions; ask the gate in the same request and apply it here.
  if (spec.appliesWhen) {
    questions.applies = { type: "noul", instructions: `${spec.appliesWhen} Answer from the visible UI in state.${imageNote}`,
      criteria: { true: "Yes, the visible UI shows this.", false: "No, the visible UI does not show this." } };
  }
  return {
    model: "clef",
    state: JSON.stringify(Object.fromEntries(text.map(({ id, text }) => [id, text]))),
    questions,
    ...(images.length ? { images: images.map(image => ({ content_type: image.contentType, base64: image.base64 })) } : {})
  };
}

async function evaluateWithClef(spec: JudgeSpec, text: UiReviewEvidence["text"], images: NonNullable<UiReviewEvidence["images"]>,
  minConfidence: number, invoke: ClefInvoker): Promise<Record<string, unknown> & { verdict: Verdict }> {
  const input = buildClefRequest(spec, text, images);
  const signal = AbortSignal.timeout(images.length ? 15_000 : 8_000);
  const expired = () => ({ verdict: "unverified" as const, reason: "Clef timed out." });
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
      return { verdict: "unverified", reason: "Clef returned an invalid or incomplete decision." };
    }
    const { choice, confidence, probabilities } = response.answers.criterion;
    const applies = response.answers.applies?.noul;
    const judge = { choice, confidence, ...(probabilities ? { probabilities } : {}), ...(applies !== undefined ? { applies } : {}),
      threshold: minConfidence, model: response.model };
    if (applies !== undefined && applies <= 1 - minConfidence) {
      return { verdict: "not_applicable", reason: `Clef judged that the rule's condition does not hold (p=${applies.toFixed(2)}).`, judge };
    }
    if (applies !== undefined && applies < minConfidence) {
      return { verdict: "unverified", reason: `Clef could not decide whether the rule applies (p=${applies.toFixed(2)}).`, judge };
    }
    if (confidence < minConfidence) {
      return { verdict: "unverified", reason: `Clef confidence ${confidence.toFixed(2)} is below the ${minConfidence} threshold.`, judge };
    }
    return { verdict: choice, judge };
  } catch {
    return signal.aborted ? expired() : { verdict: "unverified", reason: "Clef request failed." };
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

