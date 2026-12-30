import {
  PHONE_MAX_WIDTH,
  type BlueprintJudge, type BlueprintJudgeDecision, type BlueprintJudgeRequest, type BlueprintPointResult, type ChecklistPoint,
  type EvaluateBlueprintCheck, type ImageRegion, type SubmitBlueprintCheck
} from "../../shared/blueprints.js";
import { canonicalProbes, isCanonicalProbe, probeObservationId, type CanonicalProbeId } from "../../shared/canonical-probes.js";
import type { DesignRule } from "../../shared/design-rules.js";
import type { UiReviewEvidence } from "../../shared/ui-review.js";
import { evaluateCanonicalProbe, evaluateWithClef, type ClefInvoker } from "./ui-review.js";

/**
 * Grades a screen against a blueprint's published checklist. Every result is pass, fail, unverified or out-of-scope;
 * missing or weak evidence is unverified, never a pass, and nothing the agent says about its own screen passes a point.
 *
 * - screenshot and wording points go to the judge (Clef in production); phone points go with only the screenshots
 *   whose viewport is at most PHONE_MAX_WIDTH wide.
 * - With widths "desktop" (a screen used at a desk only), phone points are out-of-scope and never sent to the judge;
 *   any phone-size screenshots sent are ignored for them. Other methods are graded as usual.
 * - interaction points pass or fail only from observations a canonical Bugspray probe helper stamped, verified by
 *   review_ui's own `evaluateCanonicalProbe`. The point must name the probe that proves it (`point.probe`), so a
 *   stamped run of an unrelated probe cannot pass it.
 * - A decision below minConfidence, or "unclear", is unverified.
 */
export const evaluateBlueprintCheck: EvaluateBlueprintCheck = async ({ content, evidence, minConfidence }, judge) =>
  mapLimit(content.checklist, JUDGE_CONCURRENCY, point => evaluatePoint(point, evidence, minConfidence, judge));

/** Thrown by a judge that could not run at all (no model, timeout, unusable answer), as opposed to "couldn't tell". */
export class BlueprintJudgeUnavailable extends Error {}

/**
 * Adapts Bugspray's Clef client. It asks Clef the point as a pass / fail / "can't tell" question and returns Clef's
 * choice and confidence unfiltered: `evaluateBlueprintCheck` applies the threshold. Without Workers AI (`invoke`
 * undefined, as in local Node), or when Clef fails, it throws BlueprintJudgeUnavailable and the point is unverified.
 */
export function createClefBlueprintJudge(invoke: ClefInvoker | undefined): BlueprintJudge {
  return async request => {
    if (!invoke) throw new BlueprintJudgeUnavailable("Bugspray's checking model isn't available here, so this point wasn't checked.");
    // Threshold 0: reuse review_ui's request, timeout and parsing, and keep Clef's own choice and confidence.
    const outcome = await evaluateWithClef({ criterion: clefCriterion(request), requiredText: request.text.map(item => item.id) },
      request.text, request.images.map(image => ({ ...image, contentType: image.contentType as "image/png" })), 0, invoke);
    const verdict = outcome.judge as { choice: "pass" | "fail" | "unverified"; confidence: number; probabilities?: Record<string, number> } | undefined;
    if (!verdict) throw new BlueprintJudgeUnavailable("Bugspray couldn't reach its checking model, so this point wasn't checked. Try the check again.");
    const probability = verdict.probabilities?.[verdict.choice];
    return { decision: verdict.choice === "unverified" ? "unclear" : verdict.choice, confidence: verdict.confidence, ...(probability !== undefined ? { probability } : {}) };
  };
}

const JUDGE_CONCURRENCY = 4;
const DESKTOP_ONLY = "The screen is built for desktop only, so phone-size points don't apply.";

function clefCriterion({ criterion, method, images }: BlueprintJudgeRequest) {
  const framing = {
    screenshot: "Judge the screen in the attached screenshots against this point of an approved page layout.",
    phone: `Judge the screen at phone size: the attached screenshots were taken at a viewport at most ${PHONE_MAX_WIDTH} pixels wide. Apply this point of an approved page layout.`,
    wording: "Judge the visible wording given in state (and shown in any attached screenshots) against this point of an approved page layout."
  }[method];
  return `${framing} Point: ${criterion}${images.length ? "" : " No screenshots are attached."}`;
}

// Bind the shortcut to the approved wording too. Editing the requirement must invalidate the shortcut.
function primaryActionWording(point: ChecklistPoint, evidence: SubmitBlueprintCheck) {
  if (point.method !== "wording" || point.id !== "commit-names-transaction" ||
      point.text !== "Name what the primary action creates or uploads." || !evidence.primaryAction) return;
  const { heading, label, accessibleName } = evidence.primaryAction;
  const normalize = (s: string) => s.trim().replace(/\s+/g, " ").toLowerCase();
  const name = normalize(label);
  if (normalize(accessibleName) !== name || evidence.text?.some(item =>
    (["primary-action", "primary-button"].includes(item.id) && normalize(item.text) !== name) ||
    (item.id === "title" && normalize(item.text) !== normalize(heading)))) {
    return unverified("The captured heading or primary action conflicts with other wording evidence. Recapture the same form.");
  }
  const object = /^(?:new|create|generate|upload) (?:an? )?([a-z][a-z -]*)$/.exec(normalize(heading))?.[1];
  if (object && ["generate", "create", "upload"].some(verb => name === verb + " " + object)) {
    return { outcome: "pass" as const, now: null, shouldBe: null, reason: null, imageId: null, region: null };
  }
  if (/^(submit|continue|ok|create|generate|upload|save|next)$/.test(name)) {
    return { outcome: "fail" as const, now: `“${label}” does not name what the action creates or uploads.`,
      shouldBe: point.text, reason: null, imageId: null, region: null };
  }
}

async function evaluatePoint(point: ChecklistPoint, evidence: SubmitBlueprintCheck, minConfidence: number, judge: BlueprintJudge): Promise<BlueprintPointResult> {
  const base = { pointId: point.id, pointText: point.text, method: point.method, required: point.required };
  if (point.method === "phone" && evidence.widths === "desktop") {
    const ignored = evidence.screenshots.filter(shot => shot.viewport.width <= PHONE_MAX_WIDTH).length;
    const note = !ignored ? "" : ignored === 1 ? " The phone-size screenshot sent was ignored for this point." : " The phone-size screenshots sent were ignored for this point.";
    return { ...base, outcome: "out-of-scope", now: null, shouldBe: null, reason: `${DESKTOP_ONLY}${note}`, imageId: null, region: null };
  }

  if (point.appliesWhen) {
    const feature = evidence.capabilities?.find(item => item.id === point.appliesWhen);
    if (!feature) return { ...base, ...unverified(`Confirm whether this screen supports ${point.appliesWhen} and inspect its controls.`) };
    const deletion = evidence.capabilities?.find(item => item.id === "deletion");
    if (feature.id === "remove-or-delete" && !feature.supported && (deletion?.supported || deletion?.rendered)) {
      return { ...base, ...unverified("Deletion evidence conflicts with the reported removal scope.") };
    }
    if (!feature.supported) {
      if (feature.rendered || evidence.observations?.some(item => item.pointId === point.id)) {
        return { ...base, ...unverified(`Resolve conflicting evidence for ${feature.id}.`) };
      }
      return { ...base, outcome: "out-of-scope", reason: `${feature.id} is outside this workflow. ${feature.basis}`,
        now: null, shouldBe: null, imageId: null, region: null };
    }
    if (!feature.rendered) return { ...base, outcome: "fail", now: `The expected ${feature.id} control is missing.`,
      shouldBe: point.text, reason: null, imageId: null, region: null };
  }
  if (point.method === "interaction") return { ...base, ...evaluateInteraction(point, evidence) };
  const action = primaryActionWording(point, evidence);
  if (action) return { ...base, ...action };
  const screenshots = point.method === "phone"
    ? evidence.screenshots.filter(shot => shot.viewport.width <= PHONE_MAX_WIDTH)
    // Prefer the wider screenshots for layout and wording; fall back to whatever was sent.
    : preferWide(evidence.screenshots);
  if (point.method === "phone" && !screenshots.length) {
    return { ...base, ...unverified(`No phone-size screenshot was sent. Take one at ${PHONE_MAX_WIDTH} pixels wide or narrower and check again.`) };
  }
  const text = point.method === "wording" ? [...(evidence.text ?? [])] : [];
  if (point.method === "wording" && point.id === "commit-names-transaction" && evidence.primaryAction) {
    text.push({ id: "creation-heading", text: evidence.primaryAction.heading },
      { id: "creation-button", text: evidence.primaryAction.label });
  }
  if (point.method === "wording" && !text.length) {
    return { ...base, ...unverified("The agent didn't send the screen's visible wording (button labels, headings, messages), so it couldn't be read.") };
  }
  const images = screenshots.map(({ id, contentType, base64 }) => ({ id, contentType, base64 }));
  let decision: BlueprintJudgeDecision;
  try {
    decision = await judge({ criterion: point.text, method: point.method, images, text });
  } catch (error) {
    return { ...base, ...unverified(error instanceof BlueprintJudgeUnavailable ? error.message : "Bugspray couldn't run this check. Try the check again.") };
  }
  if (decision.decision === "unclear") {
    return { ...base, ...unverified(point.method === "phone"
      ? "Bugspray couldn't tell from the phone-size screenshots. Send a screenshot that shows this part of the screen."
      : "Bugspray couldn't tell from what was sent. Send a screenshot (or wording) that shows this part of the screen.") };
  }
  if (!(decision.confidence >= minConfidence)) {
    // Say which way it leaned, as review_ui does, so a near-miss reads differently from a coin flip. A lean is never a result.
    const leaning = decision.probability === undefined ? ""
      : ` It leaned toward ${decision.decision === "pass" ? "pass" : "needs a fix"} (${percent(decision.probability)} likely), which isn't enough to count.`;
    return { ...base, ...unverified(`Bugspray wasn't sure enough to call this either way (${percent(decision.confidence)} sure; it needs ${percent(minConfidence)}).${leaning}`) };
  }
  if (decision.decision === "pass") return { ...base, outcome: "pass", now: null, shouldBe: null, reason: null, imageId: null, region: null };
  // A region with no image named belongs to the only image sent; an image the agent didn't send is dropped with its region.
  const imageId = decision.imageId === undefined ? (images.length === 1 && decision.region ? images[0].id : null)
    : images.some(image => image.id === decision.imageId) ? decision.imageId : null;
  return {
    ...base, outcome: "fail",
    now: plain(decision.now) ?? failedNow(point),
    shouldBe: plain(decision.shouldBe) ?? point.text,
    reason: null,
    imageId,
    region: imageId && validRegion(decision.region) ? decision.region! : null
  };
}

function failedNow(point: ChecklistPoint) {
  return {
    screenshot: "The screenshot doesn't show this.",
    phone: "At phone size, the screen doesn't do this.",
    wording: "The wording on the screen doesn't do this."
  }[point.method as "screenshot" | "phone" | "wording"];
}

/**
 * Observations name the helper's observation in `probe.id`: `<probe>.<observation>`, exactly the `id` the canonical
 * helper records (e.g. `dialog-restores-focus.launcher`). A probe with a single observation may be named by its probe
 * ID alone. Every observation of the mapped probe must be sent, as review_ui requires.
 */
function evaluateInteraction(point: ChecklistPoint, evidence: SubmitBlueprintCheck): Omit<BlueprintPointResult, "pointId" | "pointText" | "method" | "required"> {
  const probeId = point.probe;
  if (!probeId) return unverified("This point doesn't name a click-through Bugspray can run, so a person needs to try it. Pick one in the blueprint's checklist to have Bugspray check it.");
  const sent = (evidence.observations ?? []).filter(observation => observation.pointId === point.id);
  if (!sent.length) return unverified(`Bugspray needs to try this itself in the browser, and the agent didn't send that click-through (run the ${probeId} helper).`);

  const canonical = canonicalProbes[probeId];
  const observations: UiReviewEvidence["observations"] = [];
  for (const observation of sent) {
    const named = resolveObservation(observation.probe.id);
    if (!named && observation.probe.id === probeId) {
      return unverified(`The click-through results weren't labeled step by step, so Bugspray couldn't read them (send each observation under its own ID, like ${probeObservationId(probeId, canonical.expect[0].observation)}).`);
    }
    if (!named || named.probe !== probeId) {
      return unverified(`The agent sent a click-through that doesn't test this point (it needs the ${probeId} helper).`);
    }
    if (observation.probe.version !== canonical.version) {
      return unverified(`Bugspray received ${probeId} v${observation.probe.version}. This server supports v${canonical.version}. Align the plugin and server versions and rerun the click-through.`);
    }
    const expectation = canonical.expect.find(item => item.observation === named.observation)!;
    observations.push({
      id: probeObservationId(probeId, named.observation), action: point.text, target: named.observation, state: expectation.state,
      before: observation.before, after: observation.after,
      probe: { id: probeId, version: observation.probe.version, facts: observation.probe.facts }
    });
  }
  // review_ui's own verification: stamp, helper version, required facts, baseline, then the expected end state.
  const rule = { probe: { id: probeId, steps: point.text } } as Extract<DesignRule, { enforcement: "probe" }>;
  const outcome = evaluateCanonicalProbe(rule, { observations } as UiReviewEvidence);
  if (outcome.verdict === "pass") return { outcome: "pass", now: null, shouldBe: null, reason: null, imageId: null, region: null };
  if (outcome.verdict === "fail") {
    return { outcome: "fail", now: interactionNow[probeId], shouldBe: point.text, reason: null, imageId: null, region: null };
  }
  return unverified(`Bugspray's click-through didn't finish, so this wasn't proved either way (run the ${probeId} helper again from a fresh start and send every observation it records).`);
}

function resolveObservation(id: string): { probe: CanonicalProbeId; observation: string } | null {
  const [probe, observation, ...rest] = id.split(".");
  if (rest.length || !isCanonicalProbe(probe)) return null;
  const expectations = canonicalProbes[probe].expect;
  if (observation === undefined) return expectations.length === 1 ? { probe, observation: expectations[0].observation } : null;
  return expectations.some(item => item.observation === observation) ? { probe, observation } : null;
}

/** What a failed click-through showed, in plain words, per canonical probe. */
const interactionNow: Record<CanonicalProbeId, string> = {
  "list-controls-together": "An expected control is missing or the controls are not grouped above their list.",
  "secondary-settings": "Secondary settings did not toggle cleanly or primary controls disappeared.",
  "submission-recovery": "The uncertain submission lost context, lacked a recovery path or submitted again.",
  "pointer-opens-record": "Clicking an ordinary cell did not open the expected record.",
  "cancel-deletion": "The record disappeared before confirmation or was lost on cancellation.",
  "focus-on-dismissal": "One or more checks failed for “Dismissal returns focus and respects outside focus”.",
  "invalid-field-focus-order": "One or more checks failed for “Invalid fields reveal corrections before receiving focus”.",
  "contained-horizontal-scroll": "One or more checks failed for “Only designated regions scroll sideways”.",
  "row-and-cell-actions": "One or more checks failed for “Row activation leaves independent controls free to act”.",
  "protected-draft-exits": "One or more checks failed for “Dirty drafts survive dismissal until a decision”.",
  "read-error-and-retry": "One or more checks failed for “Failed reads offer a scoped retry and distinguish empty results”.",
  "complete-filter-reset": "One or more checks failed for “Removing a final filter restores all matching records”.",
  "destructive-and-reversible": "One or more checks failed for “Declining preserves the record and reversible changes skip confirmation”.",
  "single-dialog-dismissal": "One or more checks failed for “One icon-only header control and Escape dismiss the dialog”.",
  "commit-preserves-context": "One or more checks failed for “Completion updates both views and retains the list”.",
  "named-confirmation": "One or more checks failed for “Consequential actions name the target, effect and choices before commitment”.",
  "dismissal-focus-paths": "Dismissal lost the retained heading or moved focus away from another task.",
  "validation-order": "Focus reached the invalid field before its message was visible.",
  "regional-overflow": "Unexpected horizontal overflow, clipped text or an unwrapped long value was found.",
  "independent-cell-effect": "The row action did not produce its expected effect or opened another record.",
  "draft-exit-decisions": "The editor lost work before a decision or did not honor the chosen outcome.",
  "scoped-read-retry": "Recovery repeated the wrong read, lost context or presented failure as empty.",
  "restored-result-set": "Filter removal lost the query or restored the wrong records.",
  "confirmation-decline": "Declining lost the record or draft, or a reversible removal asked for confirmation.",
  "dialog-controls": "The close icon, footer action or Escape path is missing or misplaced.",
  "panel-commit-result": "The dialog stayed open, a view remained stale, or the list lost context.",
  "confirmation-content": "Confirmation was a form, lacked the consequence or did not name both choices.",
  "facts-match-object": "Previous object facts remained while loading or after failure.",
  "preview-recovery": "Preview progress, failure or recovery escaped the pane or retried the wrong operation.",
  "preview-isolation": "Closing or switching previews changed the underlying record or showed results from the previous resource.",
  "section-link-and-history": "Direct entry, reload, section history or the parent breadcrumb led to the wrong place.",
  "retain-drafts-when-switching": "Changing sections lost a draft without a decision.",
  "guard-departure-with-unsaved-work": "An exit lost edits, discarded the wrong state or continued before save confirmation.",
  "restore-directory-context": "The directory lost its previous controls, results or scroll position.",
  "preview-returns-context": "Preview lost focus, the selection or unsaved input.",
  "preview-stale-output": "The notice failed to track the inputs used by the displayed output.",
  "preserve-work": "Changing display mode lost focus, expanded state or working context.",
  "companion-context": "Related evidence lost the object, context or return path.",
  "named-facts": "The facts region lacks its expected accessible name or the page has multiple main landmarks.",
  "keyboard-section-navigation": "Keyboard navigation lost focus or did not identify and display the chosen section.",
  "return-preserves-context": "The detail did not open and close with the original values and scroll position intact.",
  "select-visible-labels": "A selector lacks a visible label or shares its name with a peer.",
  "tab-content-gap": "The first text or frame sits too close to the tab divider.",
  "card-title-layout": "A card title is clipped or misaligned with its body.",
  "structured-loading": "A structured artifact uses an incorrect placeholder.",
  "visualization-loading": "A data visualization uses an incorrect placeholder.",
  "tabular-loading": "A tabular artifact uses an incorrect placeholder.",
  "audio-loading": "An audio artifact uses an incorrect placeholder.",
  "artifact-refresh": "An update removed the current result.",
  "artifact-action": "The active artifact button lacks isolated progress.",
  "balanced-block-spacing": "Space above and below the first block is uneven or missing.",
  "query-table": "The query title repeats, SQL has its own action row or a column is hidden or misaligned.",
  "report-navigation": "The report has a broken contents menu, missing citations or duplicate sources.",
  "artifact-recovery": "The artifact has a misleading error or retry state.",
  "visual-generation": "Visual generation uses a competing or inaccessible preview.",
  "artifact-divider": "The conversation and artifact have an extra frame or gap.",
  "artifact-transcript": "The transcript lost message order or hierarchy.",
  "email-thread": "The email reader lost its sender hierarchy or repeats a file name.",
  "saved-file": "File actions, navigation or feedback are inconsistent.",
  "artifact-controls": "Artifact controls are missing or use the wrong expansion affordance.",
  "artifact-expansion": "An artifact fails to expand to the expected size.",
  "timeline-events": "A timeline event has the wrong status, order or marker.",
  "artifact-empty-state": "An empty artifact uses inconsistent framing or content.",
  "inline-sparkline": "An inline trend includes extra content, interactive controls or incorrect sizing.",
  "citation-reader": "The cited passage repeats its title or requires sideways scrolling.",
  "inline-citation": "Check the inline source icon, spacing and text alignment.",
  "no-sparkles": "A sparkle icon is visible.",
  "uniform-card-edges": "A component has a decorative stripe on one side.",
  "row-roles-aligned": "Values in the same column start or end at different positions.",
  "invalid-field-revealed": "The invalid field or its message stayed hidden, or the field did not receive focus.",
  "dismissal-guards-draft": "One dismissal path skipped the discard decision.",
  "focus-indicator-visible": "The keyboard stop lacks the expected visible focus treatment.",
  "pending-action-blocks-repeat": "A pending action changed name, stayed enabled or sent a second request.",
  "actions-reachable-short-host": "A keyboard stop was clipped or covered in a short surface.",
  "remove-last-filter": "Clearing the last filter lost the query or left the wrong results visible.",
  "row-opens-record": "Bugspray's click-through showed the row doesn't open its item the way it should (by clicking the row, by keyboard, or a control inside a row opened it too).",
  "keyboard-opens-record": "Bugspray's click-through couldn't open the item with the keyboard.",
  "destructive-opens-confirmation": "Bugspray's click-through showed the action didn't ask for confirmation first, or the item was gone before it was confirmed.",
  "dialog-restores-focus": "Bugspray's click-through showed that after closing, the popup stayed open or the keyboard focus didn't go back to what opened it.",
  "dismiss-returns-focus": "Bugspray's click-through showed that after closing, the keyboard focus didn't go back to what opened it.",
  "redundant-dismissal-controls": "Bugspray's click-through found two controls that dismiss the same surface with the same outcome.",
  "failed-load-shows-error": "Bugspray's click-through made loading fail, and the screen didn't show an error with a way to try again (or showed an empty state instead).",
  "no-horizontal-overflow": "Bugspray's click-through found the screen scrolls sideways at a narrow width.",
  "settings-action-gap": "A standalone settings action is closer to the nearest field than the small spacing token allows.",
  "drawer-header-scroll-fade": "Bugspray found the drawer header fade was missing after scrolling or stayed visible at the top.",
  "disabled-when-unavailable": "Bugspray's click-through showed the control stays usable when it shouldn't be."
};

function unverified(reason: string) {
  return { outcome: "unverified" as const, now: null, shouldBe: null, reason, imageId: null, region: null };
}

function preferWide<T extends { viewport: { width: number } }>(screenshots: T[]) {
  const wide = screenshots.filter(shot => shot.viewport.width > PHONE_MAX_WIDTH);
  return wide.length ? wide : screenshots;
}

const plain = (value: string | undefined) => value?.trim() ? value.trim() : null;
const percent = (value: number) => `${Math.round(Math.max(0, Math.min(1, value || 0)) * 100)}%`;
const validRegion = (region: ImageRegion | undefined) =>
  !!region && [region.x, region.y].every(value => Number.isFinite(value) && value >= 0) && region.width > 0 && region.height > 0;

async function mapLimit<T, R>(items: T[], limit: number, map: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await map(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}
