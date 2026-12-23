import assert from "node:assert/strict";
import { blueprintContentSchema, type BlueprintPointResult, type ResolvedBlueprintContent } from "../../../shared/blueprints.js";
import {
  boxBetween, checkStatus, contentProblems, fixInstructions, healthSummary, moveItem, newItemId, nudgeBox, plural, pointCounts, regionPercent, savableContent, sendBackNote,
  toEditableContent, toNaturalRegion
} from "./blueprint-model.js";

// Pure checks for the Blueprints web model, on small local data. The server self-checks cover the HTTP contract.

/* ----------------------------------------------------------------------------------------------
 * Draft content mapping
 * -------------------------------------------------------------------------------------------- */

const parent = { id: "bp_parent-blueprint", name: "List with side panel", kind: "list" as const };
const resolved: ResolvedBlueprintContent = {
  name: "Support inbox",
  kind: "list",
  useWhen: "Use this for support queues.",
  checklist: [
    { id: "list-and-item", text: "The list and the open item are on screen together.", method: "screenshot", required: true, inheritedFrom: parent },
    { id: "reply-box", text: "The reply box stays at the bottom.", method: "screenshot", required: true }
  ],
  examples: [
    { id: "good-queue", verdict: "do", caption: "Inherited example.", image: { type: "sketch", template: "list-side-panel" }, imageUrl: null, inheritedFrom: parent },
    { id: "example-1", verdict: "avoid", caption: "The reply box scrolls away.", image: { type: "asset", assetId: "bpa_reply-scrolls-01" }, imageUrl: "blob:local-preview", pointId: "reply-box" }
  ],
  alternatives: [
    { when: "Inherited reason", blueprintId: "bp_other-blueprint", blueprint: { id: "bp_other-blueprint", name: "Other", kind: "list" }, inheritedFrom: parent },
    { when: "Each conversation needs its own page", blueprintId: "bp_list-full-page", blueprint: null }
  ]
};
const editable = toEditableContent(resolved);
assert.deepEqual(editable.checklist.map((point) => point.id), ["reply-box"], "inherited points are not sent with a specific version's draft");
assert.deepEqual(editable.examples, [{ id: "example-1", verdict: "avoid", caption: "The reply box scrolls away.", image: { type: "asset", assetId: "bpa_reply-scrolls-01" }, pointId: "reply-box" }], "image URLs and inherited examples are stripped");
assert.deepEqual(editable.alternatives, [{ when: "Each conversation needs its own page", blueprintId: "bp_list-full-page" }], "resolved alternative refs are stripped");
assert.ok(blueprintContentSchema.safeParse(editable).success, "the mapped content passes the contract's strict schema");

assert.equal(newItemId("point", ["point-1", "point-2", "list-and-item"]), "point-3");
assert.equal(newItemId("example", []), "example-1");
assert.match(newItemId("point", ["point-1"]), /^[a-z0-9][a-z0-9-]{0,39}$/);
assert.deepEqual(moveItem(["a", "b", "c"], 0, 1), ["b", "a", "c"]);
assert.deepEqual(moveItem(["a", "b"], 0, -1), ["a", "b"], "moving past the top does nothing");

const unfinished: ResolvedBlueprintContent = {
  ...resolved,
  checklist: [...resolved.checklist, { id: "point-9", text: " ", method: "wording", required: false }],
  examples: resolved.examples.map((example) => ({ ...example, pointId: "point-9" })),
  alternatives: [...resolved.alternatives, { when: "", blueprintId: "bp_list-full-page", blueprint: null }]
};
const blank = contentProblems({ ...unfinished, name: " " });
assert.equal(blank.name, "Give the blueprint a name.");
assert.deepEqual(Object.keys(contentProblems(unfinished)), [], "a point or alternative still being written never blocks saving");
const savable = savableContent(unfinished);
assert.deepEqual(savable.checklist.map((point) => point.id), ["reply-box"], "an empty point isn't sent");
assert.equal(savable.examples[0].pointId, undefined, "an example linked to an unsent point loses the link");
assert.equal(savable.alternatives.length, 1, "an alternative without a reason isn't sent");
assert.ok(blueprintContentSchema.safeParse(savable).success);

/* ----------------------------------------------------------------------------------------------
 * Wording
 * -------------------------------------------------------------------------------------------- */

assert.equal(plural(1, "needs a fix", "need a fix"), "1 needs a fix");
assert.equal(plural(2, "needs a fix", "need a fix"), "2 need a fix");
assert.deepEqual(healthSummary({ screens: 6, needsFix: 1, passing: 4, outdated: 1, unverified: 0 }), { tone: "danger", label: "1 needs a fix" });
assert.deepEqual(healthSummary({ screens: 9, needsFix: 0, passing: 7, outdated: 1, unverified: 1 }), { tone: "warning", label: "2 not checked yet" });
assert.deepEqual(healthSummary({ screens: 3, needsFix: 0, passing: 3, outdated: 0, unverified: 0 }), { tone: "success", label: "All passing" });
assert.deepEqual(healthSummary({ screens: 0, needsFix: 0, passing: 0, outdated: 0, unverified: 0 }), { tone: "neutral", label: "Not used yet" });
const counts = (pass: number, fail: number, unverified: number, outOfScope = 0) => ({ pass, fail, unverified, "out-of-scope": outOfScope });
assert.equal(checkStatus({ outdated: true, widths: "desktop-and-phone", counts: counts(0, 2, 0) }).label, "Outdated", "an outdated check never reads as a current failure");
assert.equal(checkStatus({ outdated: false, widths: "desktop-and-phone", counts: counts(3, 0, 1) }).label, "Couldn't tell");
assert.deepEqual(checkStatus({ outdated: false, widths: "desktop-and-phone", counts: counts(3, 0, 0) }), { tone: "success", label: "Passing" });
assert.deepEqual(checkStatus({ outdated: false, widths: "desktop", counts: counts(3, 0, 0, 1) }), { tone: "success", label: "Passing at desktop" }, "a desktop-only pass says it was checked at desktop");
assert.equal(checkStatus({ outdated: false, widths: "desktop", counts: counts(2, 1, 0, 1) }).label, "Needs a fix");
assert.equal(pointCounts(counts(3, 1, 0)), "3 pass · 1 fail · 0 unclear", "no out-of-scope count when nothing was scoped out");
assert.equal(pointCounts(counts(3, 0, 0, 2)), "3 pass · 0 fail · 0 unclear · 2 out of scope", "out-of-scope points are named apart from passes");

/* ----------------------------------------------------------------------------------------------
 * Send back to the agent
 * -------------------------------------------------------------------------------------------- */

const pointResult = (pointId: string, outcome: BlueprintPointResult["outcome"], extra: Partial<BlueprintPointResult> = {}): BlueprintPointResult =>
  ({ pointId, pointText: `Point ${pointId} is visible.`, method: "screenshot", required: true, outcome, now: null, shouldBe: null, reason: null, imageId: null, region: null, ...extra });
const sendBack = { blueprint: { id: "bp_list-side-panel", name: "List with side panel", kind: "list" as const }, screen: { route: "/exceptions" } };
const oneFix = { ...sendBack, results: [pointResult("a", "fail", { now: "The row looks like the others.", shouldBe: "Highlight the open row." }), pointResult("b", "pass")] };
assert.equal(sendBackNote(oneFix), fixInstructions(oneFix, [oneFix.results[0]]), "a short note carries every fix in full");
const manyFixes = { ...sendBack, results: Array.from({ length: 6 }, (_, index) => pointResult(`p${index}`, "fail", { now: "x".repeat(80), shouldBe: `Fix number ${index}.` })) };
const compact = sendBackNote(manyFixes);
assert.ok(compact.length <= 600 && compact.includes("6. Fix number 5."), "long fixes shrink to one line each");
const huge = sendBackNote({ ...sendBack, results: Array.from({ length: 20 }, (_, index) => pointResult(`p${index}`, "fail", { shouldBe: "y".repeat(60) })) });
assert.equal(huge.length, 600); assert.ok(huge.endsWith("…"), "a note is cut to the limit as a last resort");
const unclearNote = sendBackNote({ ...sendBack, results: [pointResult("c", "unverified", { reason: "No phone-size screenshot was sent." }), pointResult("d", "unverified", { required: false })] });
assert.match(unclearNote, /couldn't tell/); assert.match(unclearNote, /No phone-size screenshot/); assert.doesNotMatch(unclearNote, /Point d/, "optional points never block hand-off");
assert.equal(sendBackNote({ ...sendBack, results: [pointResult("e", "pass")] }), "");
const scopedNote = sendBackNote({ ...sendBack, results: [pointResult("e", "pass"), pointResult("f", "out-of-scope", { method: "phone", reason: "The screen is built for desktop only, so phone-size points don't apply." })] });
assert.match(scopedNote, /used on phones too/); assert.match(scopedNote, /480 pixels wide or narrower/); assert.match(scopedNote, /1\. Point f is visible\./);
assert.doesNotMatch(scopedNote, /Point e/, "a desktop-only send-back lists only the points it scoped out");
assert.match(sendBackNote({ ...sendBack, results: [pointResult("g", "fail", { shouldBe: "Fix g." }), pointResult("f", "out-of-scope")] }), /Fix these/, "fixes come before scope");

/* ----------------------------------------------------------------------------------------------
 * Image coordinates
 * -------------------------------------------------------------------------------------------- */

// A 2× screenshot: regions are in image pixels, so markers scale by the natural size, not the CSS viewport.
assert.deepEqual(regionPercent({ x: 0, y: 376, width: 1640, height: 112 }, { width: 2880, height: 1800 }), { left: 0, top: 376 / 1800 * 100, width: 1640 / 2880 * 100, height: 112 / 1800 * 100 });
assert.equal(regionPercent({ x: 1400, y: 0, width: 400, height: 10 }, { width: 1440, height: 900 }).width, 40 / 1440 * 100, "regions are clipped to the image");
assert.deepEqual(toNaturalRegion({ x: 0.25, y: 0.5, width: 0.5, height: 0.1 }, { width: 1, height: 1 }, { width: 1440, height: 900 }), { x: 360, y: 450, width: 720, height: 90 });
assert.deepEqual(toNaturalRegion({ x: 100, y: 50, width: 50, height: 25 }, { width: 720, height: 450 }, { width: 1440, height: 900 }), { x: 200, y: 100, width: 100, height: 50 });
assert.deepEqual(boxBetween({ x: 0.8, y: 0.9 }, { x: 1.2, y: 0.5 }, { width: 1, height: 1 }), { x: 0.8, y: 0.5, width: 0.19999999999999996, height: 0.4 });
const nudged = nudgeBox({ x: 0.95, y: 0, width: 0.05, height: 0.1 }, "ArrowRight", false);
assert.equal(nudged.x, 0.95, "a box can't be pushed off the image");
assert.ok(nudgeBox({ x: 0.1, y: 0.1, width: 0.1, height: 0.1 }, "ArrowDown", true).height > 0.1, "Shift+arrow resizes");

console.log("blueprint model self-check passed");
