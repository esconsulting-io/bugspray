import type { ContextGap, ReviewTarget } from "./app-map.js";
import type { CheckPass } from "./check-passes.js";
import type { DesignRule } from "./design-rules.js";
import type { RuleSetRef } from "./design-rule-sets.js";

/**
 * Rule traces: a record of why select_ui_rules recommended or skipped each design rule for one screen, and what
 * review_ui did with it afterwards. Traces store IDs, verdicts, short reasons and file/line references only, never
 * localhost URLs, screenshots or the full text sent to Clef.
 */

/** One place a component, surface or style change was detected (from describe-ui-change). */
export type DetectionLocation = { file: string; line: number; match: string };

/** One appliesTo condition and whether the change satisfied it. */
export type ConditionCheck = {
  kind: "global" | "component" | "surface" | "path" | "css" | "region";
  /** The condition's value: component name, surface, glob, "css"/"global", or a region condition such as "drawer saves=itself". */
  value: string;
  matched: boolean;
  /** What satisfied it, e.g. "component Button, KnowledgeBaseList.vue:42, <AcornButton>" or "path src/**\/*.vue matched src/kb/List.vue". At most 5. */
  evidence: { text: string; file?: string; line?: number }[];
  /** What was compared on a miss, e.g. "The change renders Table, Button; not Dialog." */
  checked: string;
};

export type RuleOutcome =
  /** appliesTo matched (or the rule has none). */
  | "recommended"
  /** Named in review_ui ruleIds, bypassing appliesTo. */
  | "explicit"
  /** No appliesTo condition matched. */
  | "no_match"
  /** A rule with the same ID in an earlier set in precedence order won. */
  | "duplicate";

/** Why a rule was or was not recommended. matchRule and explain_rule_for_trace both return this shape. */
export type RuleExplanation = {
  outcome: RuleOutcome;
  /** One sentence a person can read, e.g. "Recommended: component Button matched (KnowledgeBaseList.vue:42)." */
  summary: string;
  conditions: ConditionCheck[];
  /** Set when outcome is duplicate: the earlier rule that won. */
  hiddenBy?: { ruleSet: RuleSetRef | null; revisionId: string | null };
  /**
   * Set when a recommended or explicit rule belongs to a check pass the request did not run: it was deferred to that
   * pass and not graded, and summary ends "Deferred to the <pass> pass."
   */
  deferredPass?: CheckPass;
};

/**
 * A rule's identity in a trace: rule ID plus the rule set revision it was read at. `source` is the manifest identity
 * (SelectedRule.source.manifest: `owner/repo:path` or `rule-set:name`), which tells apart rules from submitted or
 * GitHub manifests that carry no rule set.
 */
export type TraceRuleRef = { ruleId: string; reference?: string; ruleSet: RuleSetRef | null; revisionId: string | null; source: string };

export type UiRuleTraceEvent =
  | { kind: "recommended"; at: string; instructions: Record<string, unknown> }
  | {
    kind: "evidence"; at: string;
    /** The revision review_ui graded against; differs from the trace rule's revisionId if the rule was edited in between. */
    revisionId: string | null;
    observations: { id: string; stamped: boolean; probe?: { id: string; version: number } }[];
    text: string[];
    images: string[];
    missing?: string[];
  }
  | {
    kind: "verdict"; at: string;
    revisionId: string | null;
    verdict: "pass" | "fail" | "unverified" | "not_applicable";
    /** At most 240 characters. */
    reason?: string;
    /** Judge rules: Clef's decision. */
    judge?: { choice: string; confidence: number; threshold: number; applies?: number; model: string };
    /** Set when the coding agent reported the verdict itself: a lint result it ran, or a rule it dismissed as unaffected. */
    reportedBy?: "agent";
  }
  /** Lint and agent rules: review_ui hands them back for the agent to run itself. */
  | { kind: "delegated"; at: string; tier: "lint" | "agent" };

export type TraceRule = TraceRuleRef & {
  /** Stable within a trace: traceRuleKey(ruleId, setKey). Stored as rule_set_key. */
  key: string;
  enforcement: DesignRule["enforcement"];
  priority: DesignRule["priority"];
  summary: string;
  /** The rule's plain-English explanation as it was when traced; absent for rules without one. Show summary instead. */
  ruleExplanation?: string;
  /** Why the rule was or was not recommended (not the rule's own explanation, which is ruleExplanation). */
  explanation: RuleExplanation;
  /** Latest verdict, if review_ui graded it. */
  verdict: "pass" | "fail" | "unverified" | "not_applicable" | null;
  timeline: UiRuleTraceEvent[];
};

export type TraceScreen = { name: string; file?: string } | null;

export type UiRuleTraceSummary = {
  id: string;
  project: string;
  origin: "select" | "review";
  screen: TraceScreen;
  changedFiles: string[];
  counts: { considered: number; recommended: number; failed: number };
  /** The check passes the trace was selected for; review_ui grades the same passes. Older traces ran every pass. */
  passes: CheckPass[];
  createdAt: string;
  updatedAt: string;
};

export type UiRuleTrace = UiRuleTraceSummary & {
  change: {
    changedFiles: string[];
    components?: string[];
    surfaces?: string[];
    styleChanged?: boolean;
    detections?: ChangeDetection[];
    /** Present when describe-ui-change read the repository's app map. */
    appMap?: { path: string; regions: number };
    /** Regions (and modes) of the app map the change touched. */
    targets?: ReviewTarget[];
    /** Significant components on changed lines that no app map region accounts for. */
    contextGaps?: ContextGap[];
  };
  /** Every considered rule, recommended and explicit first in selection order, then skipped. */
  rules: TraceRule[];
};

/** A detection reported by describe-ui-change: where a component, surface or style change was found. */
export type ChangeDetection = {
  kind: "component" | "surface" | "style";
  /** Component name (without Acorn prefix), surface name, or "style". */
  name: string;
  /** For surfaces: the component that implied it. */
  via?: string;
} & DetectionLocation;

/** facets lists every screen and project with traces (newest first, at most 200 each) for the filter controls. */
export type UiRuleTraceList = { items: UiRuleTraceSummary[]; nextCursor: string | null; facets: { screens: string[]; projects: string[] } };

/** GET /api/ui-review/traces query: all optional. rule filters to traces that considered that rule ID. */
export type UiRuleTraceQuery = { screen?: string; project?: string; rule?: string; ruleSet?: string; outcome?: "recommended" | "skipped"; limit?: number; cursor?: string };

/** GET /api/ui-review/traces/:id/rules/:ruleId?ruleSet= response. */
export type RuleTraceExplanation = {
  traceId: string;
  screen: TraceScreen;
  rule: TraceRuleRef & { key: string; summary: string; ruleExplanation?: string; enforcement: DesignRule["enforcement"] };
  explanation: RuleExplanation;
  /** Other rows with the same rule ID in this trace (e.g. a duplicate hidden by an earlier set). */
  others: { key: string; ruleSet: RuleSetRef | null; outcome: RuleOutcome }[];
};

/** The rule_set_key column: the rule set ID, else the manifest identity, so duplicate IDs across manifests never collide. */
export const traceSetKey = (rule: Pick<TraceRuleRef, "ruleSet" | "source">) => rule.ruleSet?.id ?? rule.source;
/** A rule's key within a trace, used in URLs and API responses. */
export const traceRuleKey = (rule: Pick<TraceRuleRef, "ruleId" | "ruleSet" | "source">) => `${rule.ruleId}@${traceSetKey(rule)}`;

/** The Rules page deep link to the exact revision a trace used. */
export function ruleRevisionPath(project: string, rule: TraceRuleRef) {
  if (!rule.ruleSet) return null;
  const params = new URLSearchParams({ project, set: rule.ruleSet.id, rule: rule.ruleId });
  if (rule.revisionId) params.set("revision", rule.revisionId);
  return `/next/rules?${params}`;
}

/** Strips anything that looks like a URL or localhost address and caps the length. Used on every stored reason. */
export function redactTraceText(value: string, max = 240) {
  const cleaned = value
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>)]+/gi, "[url]")
    .replace(/\b(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::\d+)?(?:\/[^\s"'<>)]*)?/gi, "[url]");
  return cleaned.length > max ? `${cleaned.slice(0, max - 1)}…` : cleaned;
}
