import type { DesignRule } from "../../shared/design-rules.js";
import type { ReviewerRecommendation } from "../../shared/ui-review.js";
import type { SelectedRule } from "./design-rule-selection.js";
import type { UnverifiedBecause } from "./ui-review.js";

/**
 * review_ui's plain-language feedback: every recommended change from completed checks, grouped by impact (big
 * things to fix, small things to improve) and then fix type, as current → recommended. Rule IDs, verdicts, Clef
 * scores and evidence stay in `results`; an item points at its rules only under `details`. Unfinished checks are
 * listed apart with their known reason, and never become change requests.
 */
type Statement = { kind: "copy" | "behavior" | "guidance"; text: string };
type RuleRef = { reference?: string; ruleId: string; ruleSet: string | null; revisionId: string | null };
export type FeedbackItem = {
  title: string;
  source: "automated" | "reviewer";
  locations: string[];
  current: Statement;
  recommended: Statement;
  // A reviewer's specific fix for this same automated finding, kept apart from Bugspray's recommendation.
  reviewer?: Statement;
  details: { rules: RuleRef[] };
};
type FeedbackGroup = { fixType: string; items: FeedbackItem[] };
type UnfinishedCheck = {
  fixType: string; title: string; location?: string;
  because: UnverifiedBecause | "waiting_for_lint" | "waiting_for_reviewer" | "unknown";
  explanation: string; needs?: string[]; details: { rules: RuleRef[]; reason?: string };
};
export type UiReviewFeedback = {
  bigThingsToFix: FeedbackGroup[];
  smallThingsToImprove: FeedbackGroup[];
  unfinishedChecks: UnfinishedCheck[];
  // The same feedback as ready-to-paste text in the agreed format.
  text: string;
};

type Result = Record<string, unknown> & { id: string; verdict: string };
type Example = { instance?: string; location?: string; wording: Record<string, string>; states?: Record<string, boolean | null>;
  verdict: string; unverifiedBecause?: UnverifiedBecause; missing?: string[]; reason?: string; explanation?: string };
type Delegated = { lint: SelectedRule[]; agent: SelectedRule[] } | undefined;
/** Per manifest rule: its feedback extension and its plain-English explanation. */
type RuleText = { feedback: Map<string, DesignRule["feedback"]>; explanations: Map<string, string> };

// Rule ID areas (<area>/<slug>) to the fix types designers use. Unknown areas are shown under their own name.
const fixTypes: Record<string, string> = {
  "information-clarity": "Copy", copy: "Copy", content: "Copy", writing: "Copy",
  layout: "Layout", workflows: "Actions", actions: "Actions", composition: "Interaction", interaction: "Interaction",
  accessibility: "Accessibility", a11y: "Accessibility", "visual-design": "Visual design", navigation: "Navigation", forms: "Forms"
};

// How each canonical probe observation reads when it fails, and what to do instead. Bugspray owns the helpers,
// so it can say in plain words what the measurement saw.
const probeFailures: Record<string, string> = {
  "row-opens-record.record-detail": "Clicking the row outside its links and controls does not open the record.",
  "row-opens-record.record-detail-via-keyboard": "Tabbing to the record and pressing Enter does not open it.",
  "row-opens-record.record-detail-from-cell-control": "Using a control inside the row also opens the record.",
  "keyboard-opens-record.record-detail-via-keyboard": "Tabbing to the record and pressing Enter does not open it.",
  "destructive-opens-confirmation.confirm-dialog": "Activating the destructive action does not ask for confirmation.",
  "destructive-opens-confirmation.target-record": "The record is removed before anyone confirms.",
  "dialog-restores-focus.dialog": "The dialog stays open after it is dismissed.",
  "dialog-restores-focus.launcher": "When the dialog closes, focus does not return to the control that opened it.",
  "dismiss-returns-focus.launcher": "When the surface closes, focus does not return to the control that opened it.",
  "redundant-dismissal-controls.duplicate-dismissal": "Two controls close the same surface with the same outcome.",
  "failed-load-shows-error.error-state-with-retry": "When loading fails, no error with a retry action appears.",
  "failed-load-shows-error.empty-state": "When loading fails, the empty state appears as if there were no data.",
  "tab-content-gap.crowded": "The active panel starts too close to the tab divider.",
  "card-title-layout.extra-inset": "The card title and body start at different horizontal positions.",
  "card-title-layout.clipped-title": "The primary card title is cut off.",
  "structured-loading.incorrect-skeleton": "Use the expected Acorn skeleton layout without competing loaders, empty states or clipping.",
  "visualization-loading.incorrect-skeleton": "Use the expected Acorn skeleton layout without competing loaders, empty states or clipping.",
  "tabular-loading.incorrect-skeleton": "Use a single accessible Acorn grid with readable columns and multiple rows, without competing placeholders.",
  "audio-loading.incorrect-skeleton": "Reserve the audio player space with one accessible Acorn skeleton. Hide unusable playback controls and duplicate indicators.",
  "artifact-refresh.lost-content": "Retain the visible result while the update is pending. Remove initial placeholders.",
  "artifact-action.local-progress": "Expose one busy control and block duplicate submissions.",
  "balanced-block-spacing.uneven-gaps": "Use the same inset above and below the first block. Check for stacked padding.",
  "query-table.broken-layout": "Keep one title and the SQL action in the panel header, preserve all fields and align sort labels with cells.",
  "report-navigation.broken-report": "Check the keyboard contents menu, visible citation labels and unique sources.",
  "artifact-recovery.bad-recovery": "Clear loaders and empty states. Keep one short alert and only a safe retry. Use a small secondary button with an opaque white fill in light mode and the field color in dark mode.",
  "visual-generation.conflicting-loader": "Use one Acorn visual generation cover with one short status and no competing placeholder.",
  "visual-generation.unsafe-presentation": "Keep the status centered within the visible preview and disable animation for reduced motion.",
  "artifact-divider.extra-frame": "The conversation is inset or separated from the artifact by more than a single divider.",
  "artifact-transcript.unclear-message": "Keep the external link icon on the final headline line. Check message order, sender, timestamp, body, compact files up to 17rem wide, automatic photo previews, compact documents, consistent row backgrounds, space below open photos, independent scrolling for long side-by-side threads, rounded emoji pills with visible counts and participant avatars, reply counts and a closable thread with its original message against the supplied transcript.",
  "email-thread.unclear-email": "Check for bulk expand controls, sender contrast, compressed recipient chevrons and repeated preview filenames.",
  "saved-file.inconsistent-reader": "Check top-right file actions, inline PDF navigation, scrollable tables, single-line loading and shared recovery or empty states.",
  "artifact-controls.incorrect-controls": "Keep Download and Expand borderless even when disabled. Check visibility, click targets, stacked runtime details, title and metadata overlap, alignment and sidebar icons. Keep voice previews beside readable selectors.",
  "artifact-expansion.duplicate-title": "The expanded artifact repeats its title inside the reader.",
  "artifact-expansion.wrong-size": "The expand control is missing or the expanded artifact has the wrong dimensions. Leave space between the title and its icon. Keep motion playback controls directly below the stage.",
  "timeline-events.incorrect-event": "The timeline changes an event, hides or overemphasizes its status, or shows the wrong marker.",
  "artifact-empty-state.nonstandard-empty-state": "The result lacks one standard empty state, a visible heading distinct from the section label, the right frame or a fitting graphic.",
  "no-sparkles.sparkle-icon": "The surface includes a sparkle icon.",
  "uniform-card-edges.accent-edge": "A component has a side stripe or an artifact has a blue selection or pane outline.",
  "no-horizontal-overflow.workspace-horizontal-scroll": "On a narrow screen the workspace scrolls sideways.",
  "disabled-when-unavailable.control-disabled": "The control stays enabled when it cannot be used."
};
const probeFixes: Record<string, string> = {
  "row-opens-record": "Open the record from a click anywhere on the row and from Enter on its focused opening control, while controls inside the row keep their own action.",
  "keyboard-opens-record": "Let keyboard users Tab to the record's opening control and press Enter to open it.",
  "destructive-opens-confirmation": "Ask for confirmation before the action runs: name what will be affected, say whether it can be undone, and offer Cancel.",
  "dialog-restores-focus": "When the dialog closes, return focus to the control that opened it.",
  "dismiss-returns-focus": "When the surface closes, return focus to the control that opened it.",
  "redundant-dismissal-controls": "Keep one dismissal control and give each other action a distinct consequence.",
  "failed-load-shows-error": "When loading fails, say so and offer Retry instead of showing the empty state.",
  "tab-content-gap": "Leave at least Acorn md between the tab divider and the first text or frame in each panel.",
  "card-title-layout": "Use one shared inset for the header and body. Let the title wrap beside badges and actions.",
  "structured-loading": "Use the shared structured skeleton with a single accessible status.",
  "visualization-loading": "Use the shared visualization skeleton with a single accessible status.",
  "tabular-loading": "Use the shared tabular skeleton with a single accessible status.",
  "audio-loading": "Use the shared audio skeleton with a single accessible status.",
  "artifact-refresh": "Keep the current artifact visible until the replacement is ready.",
  "artifact-action": "Use loading on the initiating Acorn button and keep its content visible.",
  "balanced-block-spacing": "Open the block and compare both gaps at desktop and mobile widths.",
  "query-table": "Compare the populated table with the returned fields at both widths.",
  "report-navigation": "Skip blank headings and render citations with one source per destination.",
  "artifact-recovery": "Use one local alert. Offer retry only for recoverable reads.",
  "visual-generation": "Use one Acorn visual cover, one centered status and respect reduced motion.",
  "artifact-divider": "Keep the conversation flush with the split and retain a single one-pixel divider in both sidebar sizes.",
  "artifact-transcript": "Use a sender heading, secondary timestamp and separate body text for each supplied message in order.",
  "email-thread": "Use compact FileThumbnail attachments and keep the recipient chevron visible. Use primary text for senders, secondary text for timestamps and one visible filename per attachment preview.",
  "focus-indicator-visible": "Keep keyboard focus visible. Use a subtle background change on Acorn controls except transparent Email Thread recipients, where only the chevron weight changes, and preserve forced colors.",
  "artifact-controls": "Show download and fullscreen on inline hover, keyboard focus and touch. Use directional right-sidebar icons for panel expansion and collapse.",
  "artifact-expansion": "Use the shared fullscreen reader or expand the companion to 75% of the split while keeping the minimum chat width.",
  "timeline-events": "Keep event order and supplied icons. Leave unspecified progress unlabeled. Use plain text for routine progress and reserve emphasis for errors.",
  "artifact-empty-state": "Use Acorn EmptyState with a heading, standard icon sizing and one frame. Leave space above and below the content inside the table border.",
  "no-sparkles": "Remove sparkles or use a shared icon that describes the task.",
  "uniform-card-edges": "Remove the side stripe in every state. Use a uniform frame, a subtle fill or a status label.",
  "no-horizontal-overflow": "Let content wrap or stack when there isn't enough room, so nothing scrolls sideways.",
  "disabled-when-unavailable": "Disable the control while it cannot be used, and say why when that isn't obvious."
};

const becauseLabels: Record<UnfinishedCheck["because"], string> = {
  missing_evidence: "Missing evidence",
  low_confidence: "Low model confidence",
  model_undecided: "The model found the evidence insufficient",
  check_unavailable: "Check unavailable",
  waiting_for_lint: "Waiting for the lint run",
  waiting_for_reviewer: "Waiting for the reviewer",
  unknown: "Not finished"
};
const becauseExplanations: Partial<Record<UnfinishedCheck["because"], string>> = {
  low_confidence: "The judging model answered, but not confidently enough to call this a pass or a problem. It is not a change request.",
  model_undecided: "The judging model said the collected text and states are not enough to decide. Collect what the rule needs and review again.",
  waiting_for_lint: "Pass the lint step's result to review_ui to grade it.",
  waiting_for_reviewer: "Bugspray does not run this check. The reviewing agent reports its result with the technical details, or as a reviewer recommendation if it found a problem.",
  unknown: "No reason was reported."
};

/** A missing evidence ID in plain words: `save:disabled` is "whether save is disabled", `helper` is "helper text". */
const plainNeed = (id: string) => id.includes(":") ? `whether ${id.replace(":", " is ")}` : `${id.replace(/[-_.]/g, " ")} text`;
const sentence = (text: string) => text.trim().replace(/\.$/, "");
const quote = (text: string) => `“${text}”`;
const refOf = (result: Result | SelectedRule): RuleRef => ({ ...(typeof result.reference === "string" ? { reference: result.reference } : {}), ruleId: result.id, ruleSet: (result.ruleSet as { name?: string } | null)?.name ?? null, revisionId: (result.revisionId as string | null) ?? null });

function describeRule(result: Result | SelectedRule, { feedback: ruleFeedback, explanations }: RuleText) {
  const own = (result as { feedback?: DesignRule["feedback"] }).feedback ?? ruleFeedback.get(result.id);
  const summary = String((result as { summary?: string }).summary ?? (result as { criterion?: string }).criterion ?? result.id);
  // The rule's plain-English explanation, written for people, reads better than the summary written for agents.
  const explanation = (result as { explanation?: string }).explanation ?? explanations.get(result.id);
  const area = result.id.includes("/") ? result.id.split("/")[0] : undefined;
  const legacyType = (result as { method?: string }).method === "judge" ? "Copy" : "Behavior";
  const fixType = own?.fixType ?? (area ? fixTypes[area] ?? area.replace(/-/g, " ").replace(/^./, letter => letter.toUpperCase()) : legacyType);
  return { title: sentence(own?.title ?? summary), fixType, recommended: own?.recommended ?? explanation ?? summary, impact: impactOf(result) };
}

const impactOf = (result: object) => "priority" in result && (result.priority === "P0" || result.priority === "P1") ? "big" as const : "small" as const;

/** The exact wording of one example, with the control states beside it. */
function currentCopy(example: Example) {
  const entries = Object.entries(example.wording);
  const parts = entries.map(([id, text]) => entries.length === 1 ? quote(text) : `${quote(text)} (${id.replace(/[-_.]/g, " ")})`);
  const states = Object.entries(example.states ?? {}).filter(([, value]) => value !== null)
    .map(([key, value]) => { const [id, state] = key.split("."); return `${id} is ${value ? "" : "not "}${state}`; });
  return [parts.join(", "), states.join(", ")].filter(Boolean).join("; ");
}

function failedProbe(result: Result) {
  const measurements = (result.evidence as { expected?: { id: string }; verdict: string; observed?: { action: string; target: string } }[] | undefined) ?? [];
  const failed = measurements.filter(item => item.verdict === "fail");
  const lines = failed.map(item => probeFailures[item.expected?.id ?? ""]
    ?? (item.observed ? `After “${item.observed.action}”, ${item.observed.target} was not in the expected state.` : "The measured behavior differs from the rule."));
  return [...new Set(lines)].join(" ");
}

export function buildUiReviewFeedback({ results, delegated, ruleText, reviewer, notices }: {
  results: Record<string, unknown>[]; delegated: Delegated; ruleText: RuleText; reviewer: ReviewerRecommendation[] | undefined; notices: string[];
}): UiReviewFeedback {
  const items: (FeedbackItem & { impact: "big" | "small"; fixType: string })[] = [];
  const unfinished: UnfinishedCheck[] = [];
  const add = (item: (typeof items)[number]) => {
    const key = (other: (typeof items)[number]) => JSON.stringify([other.impact, other.fixType, other.title, other.source, other.current, other.recommended]);
    const existing = items.find(other => key(other) === key(item));
    if (!existing) { items.push(item); return; }
    // Duplicate findings merge: one change, every place it applies, every rule behind it.
    for (const location of item.locations) if (!existing.locations.includes(location)) existing.locations.push(location);
    for (const rule of item.details.rules) if (!existing.details.rules.some(other => other.ruleId === rule.ruleId)) existing.details.rules.push(rule);
  };
  // The plain explanation goes in the feedback; the technical reason stays under details.
  const open = (result: Result, because: UnfinishedCheck["because"], source: { reason?: string; explanation?: string; missing?: string[] }, location?: string) => {
    const { title, fixType } = describeRule(result, ruleText);
    unfinished.push({ fixType, title, ...(location ? { location } : {}), because,
      explanation: becauseExplanations[because] ?? source.explanation ?? "Bugspray could not finish this check.",
      ...(source.missing?.length ? { needs: source.missing.map(plainNeed) } : {}),
      details: { rules: [refOf(result)], ...(source.reason ? { reason: source.reason } : {}) } });
  };

  for (const result of results as Result[]) {
    const rule = describeRule(result, ruleText);
    const ref = refOf(result);
    const examples = result.examples as Example[] | undefined;
    if (examples) {
      for (const example of examples) {
        if (example.verdict === "fail") {
          add({ ...rule, source: "automated", locations: example.location ? [example.location] : [], details: { rules: [ref] },
            current: { kind: "copy", text: currentCopy(example) || "(no visible text)" }, recommended: { kind: "guidance", text: rule.recommended } });
        } else if (example.verdict === "unverified") {
          open(result, example.unverifiedBecause ?? "unknown", example, example.location);
        }
      }
      continue;
    }
    if (result.verdict === "fail") {
      const probeId = result.probeId as string | undefined;
      const lint = result.enforcement === "lint";
      add({ ...rule, source: "automated", locations: [], details: { rules: [ref] },
        current: { kind: "behavior", text: lint ? "The linter reports this rule in the changed files." : failedProbe(result) || "The check observed a violation of this rule." },
        recommended: { kind: "behavior", text: (ruleText.feedback.get(result.id)?.recommended ?? (probeId && probeFixes[probeId])) || rule.recommended } });
    } else if (result.verdict === "unverified") {
      open(result, (result.unverifiedBecause as UnverifiedBecause | undefined) ?? "unknown",
        { reason: result.reason as string | undefined, explanation: result.explanation as string | undefined, missing: result.missing as string[] | undefined });
    }
  }

  const reported = new Set<string>();
  for (const recommendation of reviewer ?? []) {
    const cited = recommendation.ruleId;
    if (cited) {
      const failed = (results as Result[]).some(result => result.id === cited && result.verdict === "fail");
      const agentRule = delegated?.agent.some(rule => rule.id === cited);
      if (!failed && !agentRule) {
        notices.push(`Reviewer recommendation "${recommendation.title}" was left out: it cites ${cited}, which Bugspray did not fail. An unfinished or passing check is not a change request.`);
        continue;
      }
      reported.add(cited);
    }
    const { impact, fixType, title, location, current, recommended } = recommendation;
    const match = (results as Result[]).find(rule => rule.id === cited) ?? delegated?.agent.find(rule => rule.id === cited);
    // A rewrite for an automated finding at the same place joins that finding instead of repeating it.
    const finding = cited && location && items.find(item => item.source === "automated" && !item.reviewer
      && item.locations.includes(location) && item.details.rules.some(rule => rule.ruleId === cited));
    if (finding) { finding.reviewer = recommended; continue; }
    add({ impact, fixType, title: sentence(title), source: "reviewer", locations: location ? [location] : [], current, recommended,
      details: { rules: match?.reference ? [refOf(match)] : cited ? [{ ruleId: cited, ruleSet: null, revisionId: null }] : [] } });
  }
  for (const rule of delegated?.lint ?? []) open(rule as unknown as Result, "waiting_for_lint", {});
  for (const rule of delegated?.agent ?? []) if (!reported.has(rule.id)) open(rule as unknown as Result, "waiting_for_reviewer", {});

  const group = (impact: "big" | "small") => {
    const groups: FeedbackGroup[] = [];
    for (const { impact: itemImpact, fixType, ...item } of items) {
      if (itemImpact !== impact) continue;
      const existing = groups.find(other => other.fixType === fixType);
      if (existing) existing.items.push(item); else groups.push({ fixType, items: [item] });
    }
    return groups;
  };
  const feedback = { bigThingsToFix: group("big"), smallThingsToImprove: group("small"), unfinishedChecks: unfinished };
  return { ...feedback, text: renderFeedback(feedback) };
}

const labels = {
  copy: ["Current copy", "Recommended copy"], behavior: ["Current behavior", "Recommended behavior"], guidance: ["", "Recommendation"]
} as const;

function citation(rules: RuleRef[]) {
  const refs = [...new Set(rules.flatMap(rule => rule.reference ? [rule.reference] : []))];
  return refs.length ? ` [${refs.join(", ")}]` : "";
}

export function renderFeedback({ bigThingsToFix, smallThingsToImprove, unfinishedChecks }: Omit<UiReviewFeedback, "text">) {
  const lines: string[] = [];
  const section = (heading: string, groups: FeedbackGroup[]) => {
    if (!groups.length) return;
    lines.push(heading, "");
    for (const { fixType, items } of groups) {
      for (const item of items) {
        lines.push(`${fixType} — ${item.title}${citation(item.details.rules)}${item.source === "reviewer" ? " (reviewer recommendation)" : ""}`, "");
        if (item.locations.length) lines.push(`* Where: ${item.locations.join("; ")}`);
        lines.push(`* ${labels[item.current.kind][0]}: ${item.current.text}`);
        lines.push(`* ${labels[item.recommended.kind][1]}: ${item.recommended.text}`);
        if (item.reviewer) lines.push(`* Reviewer's ${labels[item.reviewer.kind][1].toLowerCase()}: ${item.reviewer.text}`);
        lines.push("");
      }
    }
  };
  section("Big things to fix", bigThingsToFix);
  section("Small things to improve", smallThingsToImprove);
  if (!bigThingsToFix.length && !smallThingsToImprove.length) lines.push("No changes recommended by the completed checks.", "");
  if (unfinishedChecks.length) {
    lines.push("Unfinished checks", "");
    for (const check of unfinishedChecks) {
      const needs = check.needs?.length ? ` Needs: ${check.needs.join(", ")}.` : "";
      lines.push(`* ${check.fixType} — ${check.title}${citation(check.details.rules)}${check.location ? ` (${check.location})` : ""}: ${becauseLabels[check.because]}. ${check.explanation}${needs}`);
    }
    lines.push("");
  }
  const all = [...bigThingsToFix, ...smallThingsToImprove].flatMap(group => group.items);
  if (all.some(item => item.source === "reviewer" || item.reviewer)) {
    lines.push("Items marked (reviewer recommendation) and lines marked Reviewer's come from the reviewing agent, not from Bugspray's automated checks.");
  }
  else if (all.length) lines.push("Every change above comes from Bugspray's automated checks.");
  return lines.join("\n").trim();
}
