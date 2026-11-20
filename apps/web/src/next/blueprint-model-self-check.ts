import assert from "node:assert/strict";
import { blueprintContentSchema, type BlueprintCheck, type BlueprintDetail, type BlueprintPointResult, type ResolvedBlueprintContent } from "../../../shared/blueprints.js";
import { ApiError } from "../api.js";
import { fixtureBlueprintClient, fixtureControls } from "./blueprint-fixtures.js";
import {
  boxBetween, checkStatus, contentProblems, fixInstructions, healthSummary, moveItem, newItemId, nudgeBox, plural, regionPercent, savableContent, sendBackNote,
  toEditableContent, toNaturalRegion
} from "./blueprint-model.js";

// Pure checks for the Blueprints web model and the development fixtures behind the same client the pages use.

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
assert.equal(checkStatus({ outdated: true, counts: { pass: 0, fail: 2, unverified: 0 } }).label, "Outdated", "an outdated check never reads as a current failure");
assert.equal(checkStatus({ outdated: false, counts: { pass: 3, fail: 0, unverified: 1 } }).label, "Couldn't tell");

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

/* ----------------------------------------------------------------------------------------------
 * Fixtures behave like the contract
 * -------------------------------------------------------------------------------------------- */

fixtureControls.reset();
const list = await fixtureBlueprintClient.list({});
assert.ok(list.items.length >= 11 && list.suggestionsWaiting === 2, "the library has every kind plus two suggestions");
assert.ok(list.items.every((item) => item.status === "active"));
for (const item of [...list.items, ...(await fixtureBlueprintClient.list({ status: "suggested" })).items, ...(await fixtureBlueprintClient.list({ status: "archived" })).items]) {
  const detail = await fixtureBlueprintClient.get(item.id);
  for (const content of [detail.published?.content, detail.draft?.content]) {
    if (content) assert.ok(blueprintContentSchema.safeParse(toEditableContent(content)).success, `${item.id} has contract-valid content`);
  }
}

const sidePanel = await fixtureBlueprintClient.get("bp_list-side-panel");
assert.equal(sidePanel.health.needsFix, 1);
assert.ok(sidePanel.draft && sidePanel.draft.changes.some((change) => change.summary === "Reworded point 02"), "the seeded draft describes its changes");
const child = await fixtureBlueprintClient.get("bp_support-inbox");
assert.ok(child.published!.content.checklist[0].inheritedFrom, "a specific version resolves its parent's points as inherited");

const content = toEditableContent(sidePanel.draft!.content);
const saved = await fixtureBlueprintClient.saveDraft(sidePanel.id, { requestId: "save-1", expectedVersion: sidePanel.version, content: { ...content, name: "List with a side panel" } });
assert.equal(saved.version, sidePanel.version + 1);
assert.equal(saved.draft!.content.name, "List with a side panel");
const replayed = await fixtureBlueprintClient.saveDraft(sidePanel.id, { requestId: "save-1", expectedVersion: sidePanel.version, content: { ...content, name: "List with a side panel" } });
assert.equal(replayed.version, saved.version, "a repeated requestId replays instead of saving twice");

const rejection = (promise: Promise<unknown>) => promise.then(() => assert.fail("expected the request to fail"), (error: unknown) => error as ApiError);
const stale = await rejection(fixtureBlueprintClient.saveDraft(sidePanel.id, { requestId: "save-stale", expectedVersion: sidePanel.version, content }));
assert.ok(stale instanceof ApiError && stale.status === 409 && stale.response.code === "version_conflict", "a stale expectedVersion is a version conflict");
const invalid = await rejection(fixtureBlueprintClient.saveDraft(sidePanel.id, { requestId: "save-bad", expectedVersion: saved.version, content: resolved as unknown as typeof content }));
assert.ok(invalid instanceof ApiError && invalid.status === 400, "resolved content with read-only fields is rejected, like the strict server schema");

const published: BlueprintDetail = await fixtureBlueprintClient.publish(sidePanel.id, { requestId: "publish-1", expectedVersion: saved.version, note: "Synthetic publish" });
assert.equal(published.draft, null);
assert.equal(published.published!.sequence, 4);
const screens = await fixtureBlueprintClient.screens(sidePanel.id);
assert.ok(screens.every((screen) => screen.latest.outdated), "publishing makes every earlier check outdated");
const failed = await fixtureBlueprintClient.failedChecks(sidePanel.id, 30);
assert.ok(failed.length >= 2 && failed.every((check) => check.counts.fail > 0));

const archived = await fixtureBlueprintClient.archive(sidePanel.id, { requestId: "archive-1", expectedVersion: published.version, redirectTo: "bp_list-full-page" });
assert.equal(archived.status, "archived");
assert.equal(archived.archivedRedirect?.id, "bp_list-full-page");
assert.equal((await fixtureBlueprintClient.get("bp_support-inbox")).status, "archived", "archiving also archives specific versions");

// Check actions: send back (replayed by requestId) and re-check against another active, published blueprint.
const fresh = await fixtureBlueprintClient.check("bpc_exceptions-0004");
assert.equal(fresh.returned, null); assert.equal(fresh.movedTo, null);
assert.ok((await fixtureBlueprintClient.check("bpc_exceptions-0003")).returned, "the fixtures include a check that was sent back");
const sentBack = await fixtureBlueprintClient.returnCheck(fresh.id, { requestId: "return-1", note: "Highlight the open row." });
assert.equal(sentBack.returned?.note, "Highlight the open row.");
assert.deepEqual((await fixtureBlueprintClient.returnCheck(fresh.id, { requestId: "return-1", note: "Highlight the open row." })).returned, sentBack.returned, "a repeated requestId replays");
const conflicting = await rejection(fixtureBlueprintClient.returnCheck(fresh.id, { requestId: "return-1", note: "Other." }));
assert.ok(conflicting instanceof ApiError && conflicting.status === 409);
const tooLong = await rejection(fixtureBlueprintClient.returnCheck(fresh.id, { requestId: "return-long", note: "x".repeat(601) }));
assert.ok(tooLong instanceof ApiError && tooLong.status === 400);
const sameBlueprint = await rejection(fixtureBlueprintClient.recheck(fresh.id, { requestId: "recheck-same", blueprintId: "bp_list-side-panel" }));
assert.ok(sameBlueprint instanceof ApiError && sameBlueprint.status === 400 && sameBlueprint.response.fieldErrors?.blueprintId, "re-checking needs a different blueprint");
const moved: BlueprintCheck = await fixtureBlueprintClient.recheck(fresh.id, { requestId: "recheck-1", blueprintId: "bp_list-full-page" });
assert.equal(moved.blueprint.id, "bp_list-full-page"); assert.deepEqual(moved.screen, fresh.screen); assert.deepEqual(moved.images, fresh.images);
assert.equal(moved.results.length, (await fixtureBlueprintClient.get("bp_list-full-page")).published!.content.checklist.length);
assert.deepEqual((await fixtureBlueprintClient.check(fresh.id)).movedTo, { checkId: moved.id, blueprint: moved.blueprint });
assert.equal((await fixtureBlueprintClient.recheck(fresh.id, { requestId: "recheck-1", blueprintId: "bp_list-full-page" })).id, moved.id, "a repeated re-check replays");
const twice = await rejection(fixtureBlueprintClient.recheck(fresh.id, { requestId: "recheck-2", blueprintId: "bp_list-full-page" }));
assert.ok(twice instanceof ApiError && twice.status === 409, "a moved check can't move again");

const scratch = await fixtureBlueprintClient.create({ requestId: "create-1", start: "scratch", kind: "step" });
assert.equal(scratch.published, null);
assert.ok(scratch.draft!.content.checklist.length > 0, "a scratch blueprint starts with a starter checklist");
fixtureControls.reset();

console.log("blueprint model self-check passed");
