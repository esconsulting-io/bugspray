import {
  BLUEPRINT_RETURN_NOTE_MAX, PHONE_MAX_WIDTH,
  type BlueprintCheck, type BlueprintCheckSummary, type BlueprintContent, type BlueprintExample, type BlueprintHealth, type BlueprintKind, type BlueprintPointResult, type CheckMethod,
  type ChecklistPoint, type ImageRegion, type ResolvedBlueprintContent
} from "@shared/blueprints";

/* ----------------------------------------------------------------------------------------------
 * Limits and copy from the contract and the designs
 * -------------------------------------------------------------------------------------------- */

export const LIMITS = { name: 80, sentence: 400, alternativeWhen: 200, points: 20, examplesPerVerdict: 3, alternatives: 6, note: 400 } as const;
/** Example images the asset route accepts. */
export const ASSET_TYPES = ["image/png", "image/jpeg", "image/webp"] as const;
export const MAX_ASSET_BYTES = 2 * 1024 * 1024;

/** Library group descriptions, shown beside the kind label. */
export const kindDescriptions: Record<BlueprintKind, string> = {
  list: "Finding, comparing and opening records. The difference is where a record's details appear.",
  page: "How a page is divided into sections, and how people move between them.",
  workspace: "Tools people keep open while they work, with more than one thing in view.",
  step: "Tasks done in a fixed order, one step at a time."
};
export const kindSingular: Record<BlueprintKind, string> = { list: "List", page: "Page", workspace: "Workspace", step: "Step by step" };

/** The point editor's method choices (the chips elsewhere use the contract's checkMethodLabels). */
export const methodChoices: Record<CheckMethod, { label: string; hint: string }> = {
  screenshot: { label: "Look at a screenshot", hint: "Visible at a glance" },
  interaction: { label: "Click through it", hint: "Needs actions to test" },
  phone: { label: "Phone size", hint: "Small screens only" },
  wording: { label: "Read the wording", hint: "Labels and copy" }
};

export const pointNumber = (index: number) => String(index + 1).padStart(2, "0");

/* ----------------------------------------------------------------------------------------------
 * Editing
 * -------------------------------------------------------------------------------------------- */

/**
 * What a draft save sends: the blueprint's own items with the read-only fields the server resolves (inherited
 * items, image URLs, alternative refs) removed, because the contract's strict schema rejects them.
 */
export function toEditableContent(content: ResolvedBlueprintContent): BlueprintContent {
  return {
    name: content.name,
    kind: content.kind,
    useWhen: content.useWhen,
    examples: content.examples.filter((example) => !example.inheritedFrom).map(({ inheritedFrom: _i, imageUrl: _u, ...example }) => example),
    checklist: content.checklist.filter((point) => !point.inheritedFrom).map(({ inheritedFrom: _i, ...point }) => point),
    alternatives: content.alternatives.filter((alternative) => !alternative.inheritedFrom).map(({ when, blueprintId }) => ({ when, blueprintId }))
  };
}

/**
 * The draft body a save sends: editable content without unfinished items. A point with no text yet, or a
 * "Pick a different blueprint when" line with no reason, stays on screen but isn't sent until it's written, so
 * adding one never blocks saving everything else.
 */
export function savableContent(content: ResolvedBlueprintContent): BlueprintContent {
  const editable = toEditableContent(content);
  const checklist = editable.checklist.filter((point) => point.text.trim());
  const kept = new Set(checklist.map((point) => point.id));
  const inherited = content.checklist.filter((point) => point.inheritedFrom).map((point) => point.id);
  inherited.forEach((id) => kept.add(id));
  return {
    ...editable,
    checklist,
    examples: editable.examples.map((example) => example.pointId && !kept.has(example.pointId) ? (({ pointId: _p, ...rest }) => rest)(example) : example),
    alternatives: editable.alternatives.filter((alternative) => alternative.when.trim())
  };
}

/** A new checklist point or example ID that follows the contract's pattern and is unused, inherited items included. */
export function newItemId(prefix: "point" | "example", taken: Iterable<string>) {
  const used = new Set(taken);
  for (let n = 1; ; n++) {
    const id = `${prefix}-${n}`;
    if (!used.has(id)) return id;
  }
}

/** Swaps an own item with its neighbour; inherited items keep their place at the top. */
export function moveItem<T>(items: T[], index: number, offset: -1 | 1) {
  const target = index + offset;
  if (target < 0 || target >= items.length) return items;
  const next = [...items];
  [next[index], next[target]] = [next[target], next[index]];
  return next;
}

/** What stops a draft from saving, per field: a blank name or "Use this when…", and over-long text. Blank points and alternatives are unfinished, not errors (see savableContent). */
export function contentProblems(content: ResolvedBlueprintContent) {
  const problems: Record<string, string> = {};
  if (!content.name.trim()) problems.name = "Give the blueprint a name.";
  else if (content.name.trim().length > LIMITS.name) problems.name = `Keep the name under ${LIMITS.name} characters.`;
  if (!content.useWhen.trim()) problems.useWhen = "Say when agents should use this blueprint.";
  else if (content.useWhen.trim().length > LIMITS.sentence) problems.useWhen = `Keep this under ${LIMITS.sentence} characters.`;
  content.checklist.forEach((point) => {
    if (point.inheritedFrom) return;
    if (point.text.trim().length > LIMITS.sentence) problems[`point:${point.id}`] = `Keep this under ${LIMITS.sentence} characters.`;
  });
  content.alternatives.forEach((alternative, index) => {
    if (alternative.inheritedFrom) return;
    if (alternative.when.trim().length > LIMITS.alternativeWhen) problems[`alternative:${index}`] = `Keep this under ${LIMITS.alternativeWhen} characters.`;
  });
  return problems;
}

export const examplesOf = (content: Pick<ResolvedBlueprintContent, "examples">, verdict: BlueprintExample["verdict"]) => content.examples.filter((example) => example.verdict === verdict);
export const canAddExample = (content: Pick<ResolvedBlueprintContent, "examples">, verdict: BlueprintExample["verdict"]) => examplesOf(content, verdict).length < LIMITS.examplesPerVerdict;

export function pointLabel(checklist: Pick<ChecklistPoint, "id" | "text">[], pointId: string | null | undefined) {
  const index = checklist.findIndex((point) => point.id === pointId);
  return index < 0 ? null : `${pointNumber(index)} · ${checklist[index].text}`;
}

/* ----------------------------------------------------------------------------------------------
 * Health and wording
 * -------------------------------------------------------------------------------------------- */

export const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

export type HealthTone = "danger" | "warning" | "success" | "neutral";

/** The one-line health a library card shows: fixes first, then screens not checked against the latest version. */
export function healthSummary(health: BlueprintHealth): { tone: HealthTone; label: string } {
  if (health.needsFix > 0) return { tone: "danger", label: plural(health.needsFix, "needs a fix", "need a fix") };
  const waiting = health.outdated + health.unverified;
  if (waiting > 0) return { tone: "warning", label: `${waiting} not checked yet` };
  if (health.screens > 0) return { tone: "success", label: "All passing" };
  return { tone: "neutral", label: "Not used yet" };
}

export const toneText: Record<HealthTone, string> = {
  danger: "text-[#b91c1c]", warning: "text-[#854d0e]", success: "text-[#166534]", neutral: "text-[#6b6b6b]"
};
export const toneDot: Record<HealthTone, string> = {
  danger: "bg-[#b91c1c]", warning: "bg-[#854d0e]", success: "bg-[#166534]", neutral: "bg-[#9e9e9e]"
};

/**
 * How a screen's latest check reads in lists: outdated first, since its result no longer applies. A desktop-only check
 * says so when it passes, so a reviewer can tell its phone points were never checked.
 */
export function checkStatus(check: Pick<BlueprintCheckSummary, "outdated" | "counts" | "widths">): { tone: HealthTone; label: string } {
  if (check.outdated) return { tone: "neutral", label: "Outdated" };
  if (check.counts.fail > 0) return { tone: "danger", label: "Needs a fix" };
  if (check.counts.unverified > 0) return { tone: "warning", label: "Couldn't tell" };
  return { tone: "success", label: check.widths === "desktop" ? "Passing at desktop" : "Passing" };
}

/** A check's points in one line for tables; out-of-scope points are named apart from passes, and only when there are any. */
export function pointCounts(counts: BlueprintCheckSummary["counts"]) {
  const parts = [`${counts.pass} pass`, `${counts.fail} fail`, `${counts.unverified} unclear`];
  if (counts["out-of-scope"] > 0) parts.push(`${counts["out-of-scope"]} out of scope`);
  return parts.join(" · ");
}

/* ----------------------------------------------------------------------------------------------
 * Image coordinates
 * -------------------------------------------------------------------------------------------- */

/** A region in image pixels as percentages of the image, so markers stay put however large the image is drawn. */
export function regionPercent(region: ImageRegion, natural: { width: number; height: number }) {
  const pct = (value: number, total: number) => Math.max(0, Math.min(100, (value / total) * 100));
  return {
    left: pct(region.x, natural.width),
    top: pct(region.y, natural.height),
    width: pct(Math.min(region.width, natural.width - region.x), natural.width),
    height: pct(Math.min(region.height, natural.height - region.y), natural.height)
  };
}

/** Converts a box drawn on the displayed image into whole image pixels, clamped to the image. */
export function toNaturalRegion(box: ImageRegion, displayed: { width: number; height: number }, natural: { width: number; height: number }): ImageRegion {
  const sx = natural.width / displayed.width, sy = natural.height / displayed.height;
  const x = Math.max(0, Math.floor(box.x * sx)), y = Math.max(0, Math.floor(box.y * sy));
  const right = Math.min(natural.width, Math.ceil((box.x + box.width) * sx)), bottom = Math.min(natural.height, Math.ceil((box.y + box.height) * sy));
  return { x, y, width: Math.max(1, right - x), height: Math.max(1, bottom - y) };
}

/** Normalises a drag between two points into a positive box inside `bounds`. */
export function boxBetween(a: { x: number; y: number }, b: { x: number; y: number }, bounds: { width: number; height: number }): ImageRegion {
  const clamp = (value: number, max: number) => Math.max(0, Math.min(max, value));
  const x1 = clamp(Math.min(a.x, b.x), bounds.width), y1 = clamp(Math.min(a.y, b.y), bounds.height);
  const x2 = clamp(Math.max(a.x, b.x), bounds.width), y2 = clamp(Math.max(a.y, b.y), bounds.height);
  return { x: x1, y: y1, width: x2 - x1, height: y2 - y1 };
}

/** Moves or resizes a box by keyboard, in image fractions (0–1), keeping it inside the image. */
export function nudgeBox(box: ImageRegion, key: string, resize: boolean, step = 0.02): ImageRegion {
  const dx = key === "ArrowLeft" ? -step : key === "ArrowRight" ? step : 0;
  const dy = key === "ArrowUp" ? -step : key === "ArrowDown" ? step : 0;
  if (resize) {
    const width = Math.max(0.02, Math.min(1 - box.x, box.width + dx)), height = Math.max(0.02, Math.min(1 - box.y, box.height + dy));
    return { ...box, width, height };
  }
  return { ...box, x: Math.max(0, Math.min(1 - box.width, box.x + dx)), y: Math.max(0, Math.min(1 - box.height, box.y + dy)) };
}

/* ----------------------------------------------------------------------------------------------
 * Sending a check back to the agent
 * -------------------------------------------------------------------------------------------- */

/** Plain-text instructions an agent can act on, for "Copy fix for the agent". */
export function fixInstructions(check: Pick<BlueprintCheck, "blueprint" | "screen">, failures: BlueprintPointResult[]) {
  const lines = failures.map((result, index) => [`${index + 1}. ${result.pointText}`, result.now ? `   Now: ${result.now}` : null, result.shouldBe ? `   Should be: ${result.shouldBe}` : null].filter(Boolean).join("\n"));
  return `Bugspray checked ${check.screen.route} against the “${check.blueprint.name}” blueprint. Fix these, then check the screen again:\n\n${lines.join("\n\n")}`;
}

/**
 * The prefilled "Send back to the agent" note, within the note's limit: every fix in full when it fits, else one line
 * per fix, cut short as a last resort. Without failures it lists the required points Bugspray couldn't tell, with what
 * to send. Without either, a desktop-only check asks for a check at phone size too, for a reviewer who knows the screen
 * is used on phones. Empty when there is nothing to send back.
 */
export function sendBackNote(check: Pick<BlueprintCheck, "blueprint" | "screen" | "results">, max = BLUEPRINT_RETURN_NOTE_MAX) {
  const failures = check.results.filter((result) => result.outcome === "fail");
  const unclear = check.results.filter((result) => result.outcome === "unverified" && result.required);
  const scopedOut = check.results.filter((result) => result.outcome === "out-of-scope");
  const numbered = (results: BlueprintPointResult[], line: (result: BlueprintPointResult) => string) => results.map((result, index) => `${index + 1}. ${line(result)}`).join("\n");
  const candidates = failures.length ? [
    fixInstructions(check, failures),
    `Fix these on ${check.screen.route}, then check the screen again:\n${numbered(failures, (result) => result.shouldBe ?? result.pointText)}`
  ] : unclear.length ? [
    `Bugspray couldn't tell these on ${check.screen.route}. Send what each one needs, then check the screen again:\n\n${unclear.map((result, index) => `${index + 1}. ${result.pointText}${result.reason ? `\n   ${result.reason}` : ""}`).join("\n\n")}`,
    `Bugspray couldn't tell these on ${check.screen.route}. Send what each one needs, then check the screen again:\n${numbered(unclear, (result) => result.pointText)}`
  ] : scopedOut.some(result => result.method !== "phone" || !result.reason?.startsWith("The screen is built for desktop only")) ? [
    `Review the scope of these checks on ${check.screen.route} and rerun any that apply.\n\n${numbered(scopedOut, result => result.pointText)}`
  ] : scopedOut.length ? [
    `${check.screen.route} is used on phones too, so its phone-size points apply. Check it again without widths: "desktop", and send a screenshot ${PHONE_MAX_WIDTH} pixels wide or narrower for these:\n\n${numbered(scopedOut, (result) => result.pointText)}`,
    `${check.screen.route} is used on phones too. Check it again without widths: "desktop", and send a screenshot ${PHONE_MAX_WIDTH} pixels wide or narrower.`
  ] : [];
  const fit = candidates.find((candidate) => candidate.length <= max) ?? candidates.at(-1) ?? "";
  return fit.length <= max ? fit : `${fit.slice(0, max - 1).trimEnd()}…`;
}
