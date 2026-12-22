import assert from "node:assert/strict";
import express from "express";
import { chromium } from "@playwright/test";
import { uiReviewProjectsSchema, type UiReviewInput } from "../../shared/ui-review.js";
import { listenSelfCheckApp } from "./mcp-gateway-self-check-helpers.js";
import { createUiReviewCapture } from "./ui-review-browser.js";
import { copyExamples, copyRuleManifest, summarizeCalibration } from "./ui-review-copy-examples.js";
import { createUiReviewProbes } from "./ui-review-probes.js";
import { reviewUi, type ClefInvoker } from "./ui-review.js";
import { buildUiReviewFeedback } from "./ui-review-feedback.js";

/**
 * The whole copy-review workflow on a fixture screen: capture each example with readCopy, check the evidence is
 * sufficient, judge each example separately, and render the plain-language feedback. Clef is stubbed with the
 * examples' agreed outcomes, so this validates Bugspray's plumbing and wording, not Clef's judgment; the live
 * check of Clef against labelled examples is `pnpm clef:calibrate` (scripts/clef-calibration.ts).
 */
const app = express();
app.get("/project-settings", (_req, res) => {
  res.type("html").send(`<!doctype html><title>Project settings</title><h1>Project settings</h1>
    <section aria-label="Account form"><label for="email">Email address</label><input id="email"><p id="email-help">Enter your email address</p></section>
    <section aria-label="Invite form"><label for="invite">Email address</label><input id="invite"><p id="invite-help">Enter your email address</p></section>
    <section aria-label="Delivery form"><label for="retry">Retry limit</label><input id="retry"><p id="retry-help">Enter 0 to disable retries. The maximum is 10.</p>
      <div id="frequency"><label for="freq">Digest frequency</label> <select id="freq"><option>Weekly</option><option>Daily</option><option>Never</option></select>
        <div role="listbox" hidden><div role="option">Hidden option</div></div><span aria-hidden="true">decorative</span></div></section>
    <section aria-label="Editor"><p id="status">No unsaved changes</p><button id="save" disabled>Save</button></section>
    <section aria-label="Notification settings"><button id="submit">Submit</button></section>
    <section aria-label="Integration settings"><button id="save-config">Save config</button></section>
    <table><tbody><tr id="project"><td>Apollo</td><td><button id="delete" onclick="project.remove()">Delete</button></td></tr></tbody></table>
    <dialog id="confirm" aria-label="Delete this project?"></dialog>`);
});

const repository = "example-org/design-rules";
const projects = uiReviewProjectsSchema.parse([{ id: "copy-review", manifests: [{ repository, repositoryId: 7, path: "rules.json" }] }]);
const configuration = { environment: () => projects };
const manifests = [{ repository, content: JSON.stringify(copyRuleManifest) }];
const ruleIds = copyRuleManifest.rules.map(rule => rule.id);

// Stub Clef: answers from the agreed outcome of the example whose wording and states it receives.
const calls: Record<string, unknown>[] = [];
const invoke: ClefInvoker = async (_model, input) => {
  const state = JSON.parse(input.state) as Record<string, unknown>;
  calls.push(state);
  const example = copyExamples.find(item => Object.entries(item.text).every(([id, text]) => state[id] === text)
    && Object.entries(item.states ?? {}).every(([id, { state: name, value }]) => state[`${id}.${name}`] === value)
    && Object.keys(state).length === Object.keys(item.text).length + Object.keys(item.states ?? {}).length);
  assert(example, `The stub has no agreed outcome for ${input.state}`);
  if (example.id === "button-save-config") {
    return { model: "stub-clef", answers: { criterion: { type: "choice", choice: "pass", confidence: 0.08, probabilities: { pass: 0.5, fail: 0.37, unverified: 0.13 } } } };
  }
  const choice = example.expected === "unverified" ? "unverified" : example.expected;
  return { model: "stub-clef", answers: { criterion: { type: "choice", choice, confidence: 0.93 } } };
};

const fixture = await listenSelfCheckApp(app);
const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  await page.goto(`${fixture.baseUrl}/project-settings`);
  const capture = createUiReviewCapture(page, "Project settings", "settings");

  // Visible copy only: a closed dropdown contributes its selected option, never the others or hidden nodes.
  await capture.readText("frequency", page.locator("#frequency"));
  await capture.readText("hidden-listbox", page.getByRole("listbox", { includeHidden: true }));

  await createUiReviewProbes(capture, 300).run("destructive-opens-confirmation", {
    trigger: page.getByRole("button", { name: "Delete" }), confirmation: page.locator("#confirm"), targetRecord: page.locator("#project")
  });
  await capture.readCopy("account-email", "Account form › Email address", { label: page.locator("label[for=email]"), helper: page.locator("#email-help") });
  await capture.readCopy("invite-email", "Invite form › Email address", { label: page.locator("label[for=invite]"), helper: page.locator("#invite-help") });
  await capture.readCopy("delivery-retry", "Delivery form › Retry limit", { label: page.locator("label[for=retry]"), helper: page.locator("#retry-help") });
  await capture.readCopy("editor-status", "Editor › Save status", { status: page.locator("#status") }, { save: page.locator("#save") });
  await capture.readCopy("notification-submit", "Notification settings › Footer", { action: page.locator("#submit") });
  await capture.readCopy("integration-save-config", "Integration settings › Footer", { action: page.locator("#save-config") });
  const evidence = await capture.evidence();

  assert.deepEqual(evidence.text.find(item => item.id === "frequency")?.text, "Digest frequency Weekly");
  assert(!evidence.text.some(item => item.id === "hidden-listbox"), "a hidden listbox contributes no text");
  assert.deepEqual(evidence.states?.filter(item => item.instance === "editor-status").map(item => [item.state, item.value]), [["visible", true], ["disabled", true]]);

  const review = (extra: Partial<UiReviewInput> = {}) => reviewUi({ project: "copy-review", evidence, ruleIds, manifests, ...extra }, configuration, { invoke });
  const result = await review({ reviewerRecommendations: [
    { impact: "small", fixType: "Copy", title: "Say what the button does", location: "Notification settings › Footer",
      current: { kind: "copy", text: "“Submit”" }, recommended: { kind: "copy", text: "“Save notification settings”" }, ruleId: "information-clarity/button-names-its-action" },
    // The reviewer's own finding, citing no rule: listed as a reviewer recommendation.
    { impact: "big", fixType: "Layout", title: "Keep Save visible on phones",
      current: { kind: "behavior", text: "The Save button sits beyond the right edge of a small screen." },
      recommended: { kind: "behavior", text: "Move the buttons onto separate lines when there isn't enough room." } },
    // The status rule passed, so a change request citing it is refused.
    { impact: "small", fixType: "Copy", title: "Reword the status", current: { kind: "copy", text: "“No unsaved changes”" },
      recommended: { kind: "copy", text: "“All changes saved”" }, ruleId: "information-clarity/status-matches-controls" }
  ] });
  const verdicts = Object.fromEntries((result.results as { id: string; verdict: string }[]).map(item => [item.id, item.verdict]));
  assert.deepEqual(verdicts, {
    "workflows/irreversible-action-requires-confirmation": "fail",
    "information-clarity/helper-text-adds-information": "fail",
    "information-clarity/status-matches-controls": "pass",
    "information-clarity/button-names-its-action": "fail"
  });
  // Each example is judged on its own: three label/helper pairs, one status, two buttons.
  assert.equal(calls.length, 6);
  assert(calls.some(state => state["save.disabled"] === true), "the status rule saw the Save button's state");

  // Technical details stay in results: the ambiguous label keeps both numbers and the gate it missed.
  const button = (result.results as { id: string; examples: { instance: string; verdict: string; unverifiedBecause?: string; reason?: string; judge?: { confidence: number; probabilities?: Record<string, number> } }[] }[])
    .find(item => item.id === "information-clarity/button-names-its-action")!;
  const saveConfig = button.examples.find(example => example.instance === "integration-save-config")!;
  assert.equal(saveConfig.verdict, "unverified");
  assert.equal(saveConfig.unverifiedBecause, "low_confidence");
  // A coin flip (pass 0.50, confidence 0.08, like the first Blueprints feedback) stays unfinished under the 0.17 default.
  assert.equal(saveConfig.judge?.confidence, 0.08);
  assert.equal(saveConfig.judge?.probabilities?.pass, 0.5);
  assert.match(String(saveConfig.reason), /Clef confidence 0\.08 is below the 0\.17 threshold, so this is not a pass or a change request\. Its pass probability was 0\.50\./);

  const { feedback } = result;
  assert.deepEqual(feedback.bigThingsToFix.map(group => [group.fixType, group.items.map(item => item.source)]), [["Actions", ["automated"]], ["Layout", ["reviewer"]]]);
  assert.deepEqual(feedback.smallThingsToImprove.map(group => [group.fixType, group.items.map(item => [item.title, item.source])]), [
    // Within a group, items follow rule priority (P2 before P3). The reviewer's rewrite for "Submit" joins its finding.
    ["Copy", [["Say what the button does", "automated"], ["Remove repeated instructions", "automated"]]]
  ]);
  assert.deepEqual(feedback.smallThingsToImprove[0].items[0].reviewer, { kind: "copy", text: "“Save notification settings”" });
  const repeated = feedback.smallThingsToImprove[0].items[1];
  assert.deepEqual(repeated.locations, ["Account form › Email address", "Invite form › Email address"], "duplicate findings merge");
  assert.deepEqual(repeated.details.rules.map(rule => rule.ruleId), ["information-clarity/helper-text-adds-information"]);
  assert.deepEqual(feedback.unfinishedChecks.map(check => [check.title, check.location, check.because]),
    [["Say what the button does", "Integration settings › Footer", "low_confidence"]]);
  assert.match(result.notices.join("\n"), /Reviewer recommendation "Reword the status" was left out: it cites information-clarity\/status-matches-controls, which Bugspray did not fail/);

  const expectedText = `Big things to fix

Actions — Ask before deleting

* Current behavior: Activating the destructive action does not ask for confirmation. The record is removed before anyone confirms.
* Recommended behavior: Ask “Delete this project?” Show its name, explain that deletion is permanent, and offer Cancel and Delete.

Layout — Keep Save visible on phones (reviewer recommendation)

* Current behavior: The Save button sits beyond the right edge of a small screen.
* Recommended behavior: Move the buttons onto separate lines when there isn't enough room.

Small things to improve

Copy — Say what the button does

* Where: Notification settings › Footer
* Current copy: “Submit”
* Recommendation: Name the action and what it acts on, such as “Save settings”.
* Reviewer's recommended copy: “Save notification settings”

Copy — Remove repeated instructions

* Where: Account form › Email address; Invite form › Email address
* Current copy: “Email address” (label), “Enter your email address” (helper)
* Recommendation: Remove the hint and keep the field label, or replace it with something the label doesn't already say.

Unfinished checks

* Copy — Say what the button does (Integration settings › Footer): Low model confidence. The judging model answered, but not confidently enough to call this a pass or a problem. It is not a change request.

Items marked (reviewer recommendation) and lines marked Reviewer's come from the reviewing agent, not from Bugspray's automated checks.`;
  assert.equal(feedback.text, expectedText);
  // Plain language only: no rule IDs, scores, code or evidence IDs, in any scenario.
  const technical = /information-clarity\/|workflows\/|\d\.\d\d|unverified|missing_evidence|check_unavailable|capture\.|readCopy|Clef|Workers AI|\w+\.\w+-\w+/;
  assert.doesNotMatch(feedback.text, technical);
  assert.doesNotMatch(feedback.text, /Retry limit|No unsaved changes/, "agreed passes never appear as changes");

  // Sufficiency: a status without its Save button is not judged; the result says exactly what to collect.
  const partial = createUiReviewCapture(page, "Project settings", "settings");
  await partial.readCopy("editor-status", "Editor › Save status", { status: page.locator("#status") });
  const before = calls.length;
  const insufficient = await reviewUi({ project: "copy-review", evidence: await partial.evidence(), ruleIds: ["information-clarity/status-matches-controls"], manifests },
    configuration, { invoke });
  assert.equal(calls.length, before, "an incomplete comparison is never sent to Clef");
  const status = insufficient.results[0] as { verdict: string; unverifiedBecause: string; missing: string[]; reason: string };
  assert.deepEqual([status.verdict, status.unverifiedBecause, status.missing], ["unverified", "missing_evidence", ["save", "save:disabled"]]);
  assert.match(status.reason, /^Missing for Editor › Save status: save text, whether save is disabled\. Collect it with capture\.readCopy\("editor-status"/);
  assert.equal(insufficient.feedback.text, `No changes recommended by the completed checks.

Unfinished checks

* Copy — Keep the status message true to the Save button (Editor › Save status): Missing evidence. Not everything this check compares was collected, so it was not judged. Needs: save text, whether save is disabled.`);
  assert.match(String(insufficient.feedback.unfinishedChecks[0].details.reason), /capture\.readCopy\("editor-status"/, "the technical reason stays in details");

  // Unavailable checks say so without guessing a cause.
  const offline = await reviewUi({ project: "copy-review", evidence, ruleIds: ["information-clarity/button-names-its-action"], manifests }, configuration);
  assert.deepEqual((offline.results[0] as { examples: { unverifiedBecause: string }[] }).examples.map(example => example.unverifiedBecause), ["check_unavailable", "check_unavailable"]);
  assert.match(offline.feedback.text, /\(Integration settings › Footer\): Check unavailable\. The judging model is unavailable\./);
  assert.doesNotMatch(offline.feedback.text, technical);

  // An ambiguous locator fails loudly instead of being reported as missing text.
  await assert.rejects(capture.readText("buttons", page.locator("section button")), /matches \d+ elements; read one element per text ID/);

  // Without feedback.recommended, a judge rule's recommendation is its plain-English explanation, not its summary for agents.
  const explained = { ...copyRuleManifest, rules: copyRuleManifest.rules.map(rule => rule.id !== "information-clarity/button-names-its-action" ? rule
    : { ...rule, feedback: { title: "Say what the button does" }, explanation: "Buttons should say what happens when you press them. For example, “Save settings” rather than “Submit”." }) };
  const withExplanation = await reviewUi({ project: "copy-review", evidence, ruleIds: ["information-clarity/button-names-its-action"],
    manifests: [{ repository, content: JSON.stringify(explained) }] }, configuration, { invoke });
  assert.match(withExplanation.feedback.text, /\* Recommendation: Buttons should say what happens when you press them\. For example, “Save settings” rather than “Submit”\./);

  // Calibration: synthetic examples never justify a threshold change.
  const decisions = copyExamples.map(example => example.id === "button-save-config" ? { exampleId: example.id, choice: "pass" as const, confidence: 0.66 }
    : { exampleId: example.id, choice: example.expected, confidence: 0.93 });
  const calibration = summarizeCalibration(copyExamples, decisions);
  assert.equal(calibration.ready, false);
  assert.match(calibration.note, /must not be used to change the threshold/);
  assert.deepEqual(calibration.rows.find(row => row.threshold === 0.7), { threshold: 0.7, agreed: 8, wrong: 0, undecided: 0 });
  assert.deepEqual(calibration.rows.find(row => row.threshold === 0.6), { threshold: 0.6, agreed: 7, wrong: 1, undecided: 0 });
  // A rule deferred to a later check pass gets its own short section: never a change to make or an unfinished check.
  const deferredOnly = buildUiReviewFeedback({ results: [{ id: "composition/dismissal-returns-focus", verdict: "deferred", deferredPass: "keyboard", priority: "P1",
    summary: "Focus returns to the control that opened a closed surface.", reference: "AC-007", ruleSet: { name: "acorn-ui" }, revisionId: "rev-1" }],
  delegated: undefined, ruleText: { feedback: new Map(), explanations: new Map() }, reviewer: undefined, notices: [] });
  assert.deepEqual([deferredOnly.bigThingsToFix, deferredOnly.smallThingsToImprove, deferredOnly.unfinishedChecks], [[], [], []]);
  assert.deepEqual(deferredOnly.deferredChecks, [{ pass: "keyboard", fixType: "Interaction", title: "Focus returns to the control that opened a closed surface",
    details: { rules: [{ reference: "AC-007", ruleId: "composition/dismissal-returns-focus", ruleSet: "acorn-ui", revisionId: "rev-1" }] } }]);
  assert.equal(deferredOnly.text, "No changes recommended by the completed checks.\n\nDeferred to a later pass\n\n* keyboard pass — Focus returns to the control that opened a closed surface [AC-007]");
  console.log("ui review feedback self-check passed");
} finally {
  await browser.close();
  await new Promise<void>(resolve => fixture.server.close(() => resolve()));
}
