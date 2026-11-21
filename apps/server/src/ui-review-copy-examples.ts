import { designRuleManifestSchema } from "../../shared/design-rules.js";

/**
 * Copy rules and labelled examples for validating review_ui's copy checks and calibrating Clef's confidence
 * threshold. `reviewedBy: "synthetic"` marks an example Bugspray wrote; only examples designers have agreed on
 * (`reviewedBy: "designer"`) count toward changing the threshold. The default (DEFAULT_CLEF_MIN_CONFIDENCE) was lowered
 * to 0.17 by product decision before enough existed; re-calibrate once they do.
 *
 * - `pass`: designers agree the copy is fine; it must never become a change request.
 * - `fail`: an obvious copy problem; the feedback must name its location, exact wording and the agreed fix.
 * - `unverified`: designers disagree or the evidence cannot settle it; it must stay an unfinished check.
 */
export const copyRuleManifest = designRuleManifestSchema.parse({
  version: 1,
  owner: "copy-examples",
  rules: [
    { id: "information-clarity/helper-text-adds-information", summary: "Helper text adds information the field label does not.",
      source: "information-clarity.md#use-concise-specific-copy", priority: "P3", enforcement: "judge",
      feedback: { title: "Remove repeated instructions", fixType: "Copy", recommended: "Remove the hint and keep the field label, or replace it with something the label doesn't already say." },
      judge: { criterion: "The helper text below a field should add needed information beyond its label. Fail when the helper only restates the label.",
        requiredText: ["label", "helper"] } },
    { id: "information-clarity/status-matches-controls", summary: "Status messages agree with the controls beside them.",
      source: "information-clarity.md#keep-state-and-copy-consistent", priority: "P2", enforcement: "judge",
      feedback: { title: "Keep the status message true to the Save button", fixType: "Copy",
        recommended: "Show “No unsaved changes” only while Save is disabled; when there are changes, say so and enable Save." },
      judge: { criterion: "A save status message must agree with the save control's state. \"No unsaved changes\" is correct only when the save control is disabled.",
        requiredText: ["status", "save"], requiredStates: [{ id: "save", state: "disabled" }] } },
    { id: "information-clarity/button-names-its-action", summary: "Buttons say what they do.",
      source: "information-clarity.md#lead-with-the-decision-and-name-the-action", priority: "P2", enforcement: "judge",
      feedback: { title: "Say what the button does", fixType: "Copy", recommended: "Name the action and what it acts on, such as “Save settings”." },
      judge: { criterion: "A button label should name the action it performs and, where it helps, its object. Fail generic labels such as \"Submit\" or \"OK\" when a specific action is known.",
        requiredText: ["action"] } },
    { id: "workflows/irreversible-action-requires-confirmation", summary: "Irreversible actions ask for confirmation first.",
      source: "workflows.md#state-what-commits-and-what-closing-means", priority: "P1", enforcement: "probe",
      feedback: { title: "Ask before deleting", fixType: "Actions",
        recommended: "Ask “Delete this project?” Show its name, explain that deletion is permanent, and offer Cancel and Delete." },
      probe: { id: "destructive-opens-confirmation", steps: "Activate Delete; the project remains until confirmed." } }
  ]
});

type Expected = "pass" | "fail" | "unverified";
export type CopyExample = {
  id: string;
  ruleId: string;
  text: Record<string, string>;
  states?: Record<string, { state: "disabled" | "visible"; value: boolean }>;
  expected: Expected;
  reviewedBy: "designer" | "synthetic";
  note: string;
};

export const copyExamples: CopyExample[] = [
  { id: "helper-adds-limits", ruleId: "information-clarity/helper-text-adds-information", expected: "pass", reviewedBy: "synthetic",
    text: { label: "Retry limit", helper: "Enter 0 to disable retries. The maximum is 10." }, note: "The helper gives the range and the meaning of 0." },
  { id: "helper-repeats-label", ruleId: "information-clarity/helper-text-adds-information", expected: "fail", reviewedBy: "synthetic",
    text: { label: "Email address", helper: "Enter your email address" }, note: "The helper restates the label." },
  { id: "helper-work-email", ruleId: "information-clarity/helper-text-adds-information", expected: "unverified", reviewedBy: "synthetic",
    text: { label: "Email address", helper: "Use your work email" }, note: "Adds a little; designers split on whether it earns its place." },
  { id: "status-with-disabled-save", ruleId: "information-clarity/status-matches-controls", expected: "pass", reviewedBy: "synthetic",
    text: { status: "No unsaved changes", save: "Save" }, states: { save: { state: "disabled", value: true } }, note: "Save is disabled, so the message is true." },
  { id: "status-with-enabled-save", ruleId: "information-clarity/status-matches-controls", expected: "fail", reviewedBy: "synthetic",
    text: { status: "No unsaved changes", save: "Save" }, states: { save: { state: "disabled", value: false } }, note: "Save is enabled while the message says nothing changed." },
  { id: "button-save-settings", ruleId: "information-clarity/button-names-its-action", expected: "pass", reviewedBy: "synthetic",
    text: { action: "Save settings" }, note: "Names the action and its object." },
  { id: "button-submit", ruleId: "information-clarity/button-names-its-action", expected: "fail", reviewedBy: "synthetic",
    text: { action: "Submit" }, note: "Generic label." },
  { id: "button-save-config", ruleId: "information-clarity/button-names-its-action", expected: "unverified", reviewedBy: "synthetic",
    text: { action: "Save config" }, note: "The observed run: pass probability 0.87, confidence 0.66. Abbreviated object; designers split." }
];

export type CalibrationDecision = { exampleId: string; choice: "pass" | "fail" | "unverified"; confidence: number };
export type CalibrationRow = {
  threshold: number;
  // Decided the way designers expect: a pass or fail that matches, or an ambiguous example left unverified.
  agreed: number;
  // Decided against designers: the opposite verdict, or a pass or fail on an ambiguous example.
  wrong: number;
  // Left unverified although designers agree on a verdict.
  undecided: number;
};

/**
 * How each candidate threshold would have graded the examples. A threshold change is justified only by
 * designer-reviewed examples: `designerReviewed` counts them, and `ready` is false until there are at least
 * `minimumReviewed` with both pass and fail expectations represented.
 */
export function summarizeCalibration(examples: CopyExample[], decisions: CalibrationDecision[], thresholds = [0.6, 0.65, 0.7, 0.75, 0.8, 0.85],
  minimumReviewed = 30) {
  const reviewed = examples.filter(example => example.reviewedBy === "designer");
  const scored = reviewed.length >= minimumReviewed ? reviewed : examples;
  const rows: CalibrationRow[] = thresholds.map(threshold => {
    const row = { threshold, agreed: 0, wrong: 0, undecided: 0 };
    for (const example of scored) {
      const decision = decisions.find(item => item.exampleId === example.id);
      if (!decision) continue;
      const verdict = decision.confidence < threshold ? "unverified" : decision.choice;
      if (verdict === example.expected) row.agreed++;
      else if (verdict === "unverified") row.undecided++;
      else row.wrong++;
    }
    return row;
  });
  const ready = reviewed.length >= minimumReviewed && ["pass", "fail"].every(kind => reviewed.some(example => example.expected === kind));
  return {
    rows,
    designerReviewed: reviewed.length,
    ready,
    note: ready ? `Scored on ${reviewed.length} designer-reviewed examples.`
      : `Only ${reviewed.length} designer-reviewed examples (${minimumReviewed} needed, with both passes and failures). These rows use synthetic examples and must not be used to change the threshold.`
  };
}
