import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import type {
  BlueprintContent, BlueprintDetail, BlueprintKind, BlueprintPointResult, CheckOutcome, EvaluateBlueprintCheck, ResolvedBlueprintContent, SubmitBlueprintCheck
} from "../../shared/blueprints.js";
import { evaluateBlueprintCheck } from "./blueprint-check.js";
import { CatalogError } from "./catalog-common.js";
import { createSqliteCatalogStore, initializeCatalog } from "./catalog-sqlite.js";
import type { CatalogStore } from "./catalog-store.js";
import type { BlueprintAssetStorage } from "./blueprints-assets.js";
import { blueprintChanges, starterBlueprintId } from "./blueprints-content.js";
import { initializeBlueprints } from "./blueprints-sqlite.js";
import { createBlueprints, type BlueprintContext, type BlueprintDependencies } from "./blueprints.js";

/** Blueprints over real SQLite with a fake engine: seeding, drafts, publishing, inheritance, archive, suggestions, checks, check actions, selection, images. */

export const pngBytes = (size = 64) => { const bytes = new Uint8Array(size); bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]); return bytes; };
export const pngBase64 = (size = 64) => Buffer.from(pngBytes(size)).toString("base64");

/** A starter library whose blueprints name each other (and one unknown blueprint, which seeding drops). */
export function fixtureStarter(): BlueprintDependencies["starter"] {
  const base = (kind: BlueprintKind, name: string, useWhen: string): BlueprintContent => ({
    name, kind, useWhen,
    examples: [{ id: "sketch", verdict: "do", caption: "The basic shape.", image: { type: "sketch", template: kind === "list" ? "list-side-panel" : "settings" } }],
    checklist: [
      { id: "open-item", text: "The open item is highlighted in the list.", method: "screenshot", required: true, exampleId: "sketch" },
      { id: "phone", text: "On a phone the panel covers the list.", method: "phone", required: false }
    ],
    alternatives: []
  });
  return {
    contentFor: kind => base(kind, "Untitled blueprint", "Describe when to use this shape."),
    library: () => [
      { ...base("list", "List with side panel", "People work through a queue of items one at a time and open each beside the list."),
        alternatives: [{ when: "Each item needs the whole page.", blueprintId: starterBlueprintId("Settings page") }, { when: "Never.", blueprintId: "bp_starter-unknown" }] },
      base("page", "Settings page", "People change account settings and preferences and save them together."),
      base("step", "Step by step setup", "People finish a guided setup wizard one step at a time.")
    ]
  };
}

export function memoryAssets(): BlueprintAssetStorage & { objects: Map<string, Uint8Array> } {
  const objects = new Map<string, Uint8Array>();
  return { objects, async put(key, bytes) { objects.set(key, bytes); }, async get(key) { return objects.get(key) ?? null; } };
}

/** Grades each point from `outcomes` (default pass) and records what it was asked. */
export function fakeEngine() {
  const calls: { content: ResolvedBlueprintContent; minConfidence: number; evidence: SubmitBlueprintCheck }[] = [];
  const outcomes = new Map<string, CheckOutcome>();
  const evaluate: EvaluateBlueprintCheck = async ({ content, minConfidence, evidence }, judge) => {
    calls.push({ content, minConfidence, evidence });
    await judge({ criterion: "probe", method: "screenshot", images: [], text: [] });
    return content.checklist.filter(point => point.id !== "skipped").map((point): BlueprintPointResult => {
      const outcome = outcomes.get(point.id) ?? "pass";
      return { pointId: point.id, pointText: "ignored: the server copies point text", method: point.method, required: point.required, outcome,
        now: outcome === "fail" ? "The list is replaced by the item." : null, shouldBe: outcome === "fail" ? "The list stays beside the item." : null,
        reason: outcome === "unverified" ? "No phone-size screenshot." : null, imageId: outcome === "fail" ? "desktop" : null,
        region: outcome === "fail" ? { x: 1, y: 2, width: 30, height: 40 } : null };
    });
  };
  let judged = 0;
  return { calls, outcomes, evaluate, judge: async () => { judged++; return { decision: "unclear" as const, confidence: 0 }; }, judged: () => judged };
}

export async function expectError(promise: Promise<unknown>, status: number, code?: string) {
  try { await promise; } catch (error) {
    assert.ok(error instanceof CatalogError, `expected CatalogError, got ${String(error)}`);
    assert.equal(error.status, status, error.message);
    if (code) assert.equal(error.code, code, error.message);
    return error;
  }
  assert.fail(`expected ${status}${code ? ` ${code}` : ""}`);
}

export function blueprintServices(store: CatalogStore, deps: BlueprintDependencies) {
  const as = (principal: string, canWrite = true, author?: string) =>
    createBlueprints(store, { principal, canWrite, author, baseUrl: "https://bugspray.example" } satisfies BlueprintContext, deps);
  return { editor: as("user:editor", true, "Andy"), other: as("user:other", true, "Sam"), reader: as("user:reader", false), agent: as("service:agent", true, "Coding agent") };
}

/** The whole lifecycle against any CatalogStore (SQLite here, D1 in blueprints-d1-self-check.ts). */
export async function checkBlueprintLifecycle(store: CatalogStore, assets: BlueprintAssetStorage) {
  const engine = fakeEngine();
  const deps: BlueprintDependencies = { assets, evaluate: engine.evaluate, judge: engine.judge, starter: fixtureStarter(), minConfidence: 0.8 };
  const { editor, other, reader, agent } = blueprintServices(store, deps);
  const listId = starterBlueprintId("List with side panel"), settingsId = starterBlueprintId("Settings page"), stepId = starterBlueprintId("Step by step setup");

  // Seeding: concurrent first reads seed the starters once, published as revision 1, with only known alternatives.
  const [first, second] = await Promise.all([reader.list(), agent.list()]);
  assert.deepEqual(first.items.map(item => item.id).sort(), [listId, settingsId, stepId].sort());
  assert.equal(second.items.length, 3);
  assert.equal((await store.all("SELECT COUNT(*) AS n FROM blueprint_revisions", []))[0].n, 3);
  const list = await reader.get(listId);
  assert.equal(list.published?.sequence, 1);
  assert.equal(list.published?.publishedBy, "Bugspray");
  assert.deepEqual(list.published?.content.alternatives.map(item => item.blueprint?.id), [settingsId]);
  assert.equal(list.published?.content.examples[0].imageUrl, null);
  assert.equal(first.capabilities.canEdit, false);
  assert.deepEqual(first.items.find(item => item.id === listId)?.cover, { type: "sketch", template: "list-side-panel" });
  assert.deepEqual((await reader.list({ kind: "page" })).items.map(item => item.id), [settingsId]);

  // Read-only callers cannot edit; validation is per field.
  await expectError(reader.create({ requestId: "ro-create", start: "scratch", kind: "list" }), 403, "forbidden");
  const invalid = await expectError(editor.create({ requestId: "bad", start: "scratch", kind: "grid" }), 400, "validation");
  assert.ok(Object.keys(invalid.fieldErrors ?? {}).length);

  // From scratch: a draft only, seeded from the kind's starter, idempotent on requestId.
  const scratch = await editor.create({ requestId: "scratch-1", start: "scratch", kind: "page", name: "Billing settings" });
  assert.equal(scratch.status, "active"); assert.equal(scratch.published, null); assert.equal(scratch.version, 1);
  assert.equal(scratch.draft?.content.name, "Billing settings"); assert.equal(scratch.draft?.content.kind, "page");
  assert.equal(scratch.draft?.origin, "person"); assert.deepEqual(scratch.draft?.changes, [{ kind: "details", summary: "First published version." }]);
  assert.equal((await editor.create({ requestId: "scratch-1", start: "scratch", kind: "page", name: "Billing settings" })).id, scratch.id, "replay returns the same blueprint");
  await expectError(editor.create({ requestId: "scratch-1", start: "scratch", kind: "list" }), 409, "request_conflict");
  await expectError(editor.discardDraft(scratch.id, { requestId: "discard-new", expectedVersion: 1 }), 409, "never_published");

  // Draft save: expectedVersion guards concurrent editors; content references are validated.
  const content = { ...scratch.draft!.content, examples: scratch.draft!.content.examples.map(({ imageUrl: _url, inheritedFrom: _from, ...example }) => example),
    checklist: scratch.draft!.content.checklist.map(({ inheritedFrom: _from, ...point }) => point), alternatives: [] };
  const saved = await editor.saveDraft(scratch.id, { requestId: "save-1", expectedVersion: 1, content: { ...content, useWhen: "People change billing details and save them together." } });
  assert.equal(saved.version, 2);
  await expectError(other.saveDraft(scratch.id, { requestId: "save-stale", expectedVersion: 1, content }), 409, "version_conflict");
  const badRefs = await expectError(editor.saveDraft(scratch.id, { requestId: "save-bad", expectedVersion: 2, content: { ...content,
    checklist: [{ ...content.checklist[0], exampleId: "missing" }], alternatives: [{ when: "Always.", blueprintId: scratch.id }, { when: "Sometimes.", blueprintId: "bp_doesnotexist" }] } }), 400, "validation");
  assert.deepEqual(Object.keys(badRefs.fieldErrors!).sort(), ["content.alternatives.0.blueprintId", "content.alternatives.1.blueprintId", "content.checklist.0.exampleId"]);
  await expectError(editor.saveDraft(scratch.id, { requestId: "save-asset", expectedVersion: 2, content: { ...content,
    examples: [{ id: "shot", verdict: "do", caption: "A real screen.", image: { type: "asset", assetId: "bpa_doesnotexist" } }], checklist: [] } }), 400, "validation");

  // Images: signature checked against the declared type; served back with the stored type.
  await expectError(editor.uploadAsset(pngBytes(), "image/jpeg"), 400, "validation");
  await expectError(editor.uploadAsset(pngBytes(), "text/html"), 415);
  await expectError(editor.uploadAsset(pngBytes(2 * 1024 * 1024 + 1), "image/png"), 413);
  await expectError(reader.uploadAsset(pngBytes(), "image/png"), 403);
  const { assetId } = await editor.uploadAsset(pngBytes(), "image/png; charset=binary");
  assert.deepEqual(await reader.readAsset(assetId), { contentType: "image/png", bytes: pngBytes() });
  await expectError(reader.readAsset("bpa_doesnotexist"), 404);
  await expectError(reader.readAsset("../etc/passwd"), 404);

  // Publish appends revision 1; the next draft's changes read in plain words.
  const published = await editor.publish(scratch.id, { requestId: "publish-1", expectedVersion: 2, note: "First cut" });
  assert.equal(published.version, 3); assert.equal(published.draft, null); assert.equal(published.published?.sequence, 1);
  const own = { ...content, useWhen: "People change billing details and save them together." };
  const next = { ...own, name: "Billing", checklist: [{ ...own.checklist[0], text: "The selected plan is highlighted." }, { id: "save", text: "One Save button sits at the bottom.", method: "screenshot" as const, required: true }],
    examples: [...own.examples, { id: "real", verdict: "avoid" as const, caption: "Two save buttons.", image: { type: "asset" as const, assetId }, pointId: "save" }],
    alternatives: [{ when: "There is a list of accounts.", blueprintId: listId }] };
  const drafted = await editor.saveDraft(scratch.id, { requestId: "save-2", expectedVersion: 3, content: next });
  assert.deepEqual(drafted.draft?.changes.map(change => change.summary), [
    "Renamed to “Billing”.", "Reworded point 01.", "Added point 02: “One Save button sits at the bottom.”.", "Removed point 02: “On a phone the panel covers the list.”.",
    "Added an example to avoid: “Two save buttons.”.", "Added an alternative for when “There is a list of accounts.”."]);
  assert.equal(drafted.draft?.content.examples[1].imageUrl, `https://bugspray.example/api/blueprint-assets/${assetId}`);
  assert.equal(drafted.published?.content.name, "Billing settings", "agents keep reading the published revision");
  const discarded = await editor.discardDraft(scratch.id, { requestId: "discard-1", expectedVersion: 4 });
  assert.equal(discarded.draft, null); assert.equal(discarded.version, 5);
  await expectError(editor.publish(scratch.id, { requestId: "publish-nothing", expectedVersion: 5 }), 409, "no_draft");
  await editor.saveDraft(scratch.id, { requestId: "save-3", expectedVersion: 5, content: next });
  const second2 = await editor.publish(scratch.id, { requestId: "publish-2", expectedVersion: 6 });
  assert.equal(second2.published?.sequence, 2);
  const revisions = await reader.revisions(scratch.id);
  assert.deepEqual(revisions.map(revision => [revision.sequence, revision.note]), [[2, null], [1, "First cut"]]);
  assert.equal(revisions[0].changes.length, 6); assert.equal(revisions[0].publishedBy, "Andy");

  // Specific versions inherit the parent's published content and add their own.
  const unpublished = await editor.create({ requestId: "unpublished", start: "scratch", kind: "list" });
  await expectError(editor.create({ requestId: "child-of-draft", start: "specific", parentId: unpublished.id, name: "Nope" }), 409, "parent_unavailable");
  const child = await editor.create({ requestId: "child-1", start: "specific", parentId: listId, name: "Exceptions queue" });
  assert.equal(child.parent?.id, listId); assert.equal(child.draft?.content.checklist.length, 2);
  assert.ok(child.draft?.content.checklist.every(point => point.inheritedFrom?.id === listId));
  await expectError(editor.create({ requestId: "grandchild", start: "specific", parentId: child.id, name: "Too deep" }), 400, "validation");
  const childOwn: BlueprintContent = { name: "Exceptions queue", kind: "list", useWhen: "Ops staff work through delivery exceptions one at a time.",
    examples: [], checklist: [{ id: "count", text: "The queue shows how many exceptions are left.", method: "wording", required: true }, { id: "skipped", text: "Optional extra.", method: "screenshot", required: false }], alternatives: [] };
  const clash = await expectError(editor.saveDraft(child.id, { requestId: "child-clash", expectedVersion: 1, content: { ...childOwn, kind: "page", checklist: [{ ...childOwn.checklist[0], id: "open-item" }] } }), 400, "validation");
  assert.deepEqual(Object.keys(clash.fieldErrors!).sort(), ["content.checklist.0.id", "content.kind"]);
  await editor.saveDraft(child.id, { requestId: "child-save", expectedVersion: 1, content: childOwn });
  const childPublished = await editor.publish(child.id, { requestId: "child-publish", expectedVersion: 2 });
  assert.deepEqual(childPublished.published?.content.checklist.map(point => [point.id, point.inheritedFrom?.id ?? null]),
    [["open-item", listId], ["phone", listId], ["count", null], ["skipped", null]]);
  assert.deepEqual((await reader.get(listId)).children.map(item => item.id), [child.id]);

  // edit_blueprint's path: inherited points and examples are edited on the parent; unknown IDs are field errors.
  const inheritedEdit = await expectError(editor.editContent(child.id, { requestId: "child-edit-inherited", expectedVersion: 3,
    points: [{ id: "open-item", text: "Reworded." }], removePoints: ["phone", "nope"] }), 400, "validation");
  assert.deepEqual(Object.keys(inheritedEdit.fieldErrors!).sort(), ["points.0.id", "removePoints.0", "removePoints.1"]);
  assert.match(inheritedEdit.message, /comes from the parent blueprint\. Edit it there/);
  await expectError(editor.editContent(child.id, { requestId: "child-edit-stale", expectedVersion: 2, name: "Queue" }), 409, "version_conflict");
  await expectError(reader.editContent(child.id, { requestId: "child-edit-reader", expectedVersion: 3, name: "Queue" }), 403);

  // Checks: graded against the resolved published revision; screenshots stored; unknown or skipped points are unverified.
  engine.outcomes.set("open-item", "fail");
  const screen = { route: "/exceptions", repository: "acme/ops", file: "src/exceptions.tsx" };
  const evidence = { blueprintId: child.id, screen, source: { agent: "Claude Code", sessionId: "s-1" },
    screenshots: [{ id: "desktop", label: "Desktop", viewport: { width: 1280, height: 800 }, contentType: "image/png", base64: pngBase64() }] };
  await expectError(agent.submitCheck({ ...evidence, screen: { route: "http://localhost:5173/exceptions" } }), 400, "validation");
  await expectError(agent.submitCheck({ ...evidence, screenshots: [{ ...evidence.screenshots[0], contentType: "image/webp" }] }), 400, "validation");
  const check = await reader.submitCheck(evidence);
  assert.equal(engine.calls.at(-1)?.minConfidence, 0.8); assert.equal(engine.judged(), 1);
  assert.equal(engine.calls.at(-1)?.content.checklist.length, 4);
  assert.deepEqual(check.results.map(result => [result.pointId, result.outcome]), [["open-item", "fail"], ["phone", "pass"], ["count", "pass"], ["skipped", "unverified"]]);
  assert.equal(check.results[0].pointText, "The open item is highlighted in the list.", "point text is copied from the blueprint, not the evaluator");
  assert.deepEqual(check.results[0].region, { x: 1, y: 2, width: 30, height: 40 });
  assert.deepEqual(check.counts, { pass: 2, fail: 1, unverified: 1, deferred: 0, not_applicable: 0 }); assert.equal(check.handoffReady, false);
  assert.deepEqual([check.passesRun, check.settings, check.deferredPointIds], [["shape", "phone", "keyboard", "micro"], ["desk", "phone"], []], "omitted passes and settings run every pass for desk and phone");
  assert.deepEqual(check.results.map(result => result.pass), ["shape", "phone", "shape", "shape"]);
  assert.deepEqual(check.source, { agent: "Claude Code", sessionId: "s-1" }); assert.equal(check.revisionSequence, 1); assert.equal(check.outdated, false);
  assert.equal(check.images.length, 1); assert.match(check.images[0].url, /^https:\/\/bugspray\.example\/api\/blueprint-assets\/bpa_/);
  const stored = await reader.readAsset(check.images[0].url.split("/").at(-1)!);
  assert.deepEqual(stored.bytes, pngBytes());
  assert.deepEqual(await reader.getCheck(check.id), check);
  await expectError(reader.getCheck("bpc_doesnotexist"), 404);

  engine.outcomes.clear();
  const passing = await agent.submitCheck({ ...evidence, screen: { route: "/exceptions", repository: "acme/ops" } });
  assert.equal(passing.handoffReady, true, "an optional unverified point never blocks");
  await agent.submitCheck({ ...evidence, screen: { route: "/returns", repository: "acme/ops" } });
  const screens = await reader.screens(child.id);
  assert.deepEqual(screens.map(item => [item.screen.route, item.earlierChecks, item.latest.id === passing.id]), [["/returns", 0, false], ["/exceptions", 1, true]]);
  assert.deepEqual((await reader.get(child.id)).health, { screens: 2, needsFix: 0, passing: 2, outdated: 0, unverified: 0 });
  const failed = await reader.failedChecks(child.id);
  assert.deepEqual(failed.map(item => [item.id, item.failed.map(result => result.pointId), item.images.length]), [[check.id, ["open-item"], 1]]);
  const page1 = await reader.checks(child.id, { limit: "2" });
  assert.equal(page1.items.length, 2); assert.ok(page1.nextCursor);
  const page2 = await reader.checks(child.id, { limit: "2", cursor: page1.nextCursor });
  assert.deepEqual(page2.items.map(item => item.id), [check.id]); assert.equal(page2.nextCursor, null);
  assert.deepEqual((await reader.checks(child.id, { route: "/returns" })).items.length, 1);
  await expectError(reader.checks(child.id, { cursor: page1.nextCursor!, route: "/returns" }), 400, "invalid_cursor");

  // A draft that adds a point names the screens to recheck; a parent publish outdates the child's checks.
  const recheck = await editor.saveDraft(child.id, { requestId: "child-recheck", expectedVersion: 3, content: { ...childOwn, checklist: [...childOwn.checklist, { id: "empty", text: "An empty queue says so.", method: "screenshot", required: false }] } });
  assert.equal(recheck.draft?.screensToRecheck, 2);
  assert.equal((await editor.saveDraft(child.id, { requestId: "child-reword", expectedVersion: 4, content: { ...childOwn, name: "Exception queue" } })).draft?.screensToRecheck, 0);
  const parentNow = await reader.get(listId);
  const parentOwn = parentNow.published!.content;
  await editor.saveDraft(listId, { requestId: "parent-save", expectedVersion: parentNow.version, content: { name: parentOwn.name, kind: parentOwn.kind, useWhen: parentOwn.useWhen,
    examples: parentOwn.examples.map(({ imageUrl: _url, inheritedFrom: _from, ...example }) => example), checklist: parentOwn.checklist.map(({ inheritedFrom: _from, ...point }) => ({ ...point, required: false })),
    alternatives: parentOwn.alternatives.map(({ blueprint: _ref, inheritedFrom: _from, ...alternative }) => alternative) } });
  await new Promise(resolve => setTimeout(resolve, 5));
  await editor.publish(listId, { requestId: "parent-publish", expectedVersion: parentNow.version + 1 });
  assert.deepEqual((await reader.get(child.id)).health, { screens: 2, needsFix: 0, passing: 0, outdated: 2, unverified: 0 });
  assert.equal((await reader.checks(child.id)).items.every(item => item.outdated), true);

  // Selection: deterministic ranking of active, published blueprints; prior checks on the same screen rank higher.
  const picked = await agent.select({ screen, purpose: "Ops staff work through a queue of delivery exceptions one at a time." });
  assert.equal(picked.noneFit, false);
  assert.deepEqual(picked.candidates.map(item => item.blueprint.id).slice(0, 2), [child.id, listId]);
  assert.match(picked.candidates[0].why, /checked against it before/);
  assert.equal(picked.library, undefined);
  const settings = await agent.select({ screen: { route: "/account/preferences" }, purpose: "People update their notification preferences." });
  assert.equal(settings.candidates[0].blueprint.id, settingsId);
  const nothing = await agent.select({ screen: { route: "/map" }, purpose: "Drivers see live vehicle positions on a map." });
  assert.equal(nothing.noneFit, true);

  // Suggestions: agent drafts with their proposal; publishing one makes it active.
  const suggestion = await agent.suggest({ requestId: "suggest-1", screen: { route: "/map", repository: "acme/ops" }, reason: "Nothing fits a full-screen map.",
    content: { name: "Full-screen map", kind: "workspace", useWhen: "People track things on a live map.", checklist: [{ id: "legend", text: "A legend explains the markers.", method: "screenshot", required: true }], alternatives: [] } });
  assert.equal(suggestion.status, "suggested"); assert.equal(suggestion.draft?.origin, "agent");
  assert.deepEqual(suggestion.draft?.proposal, { screen: { route: "/map", repository: "acme/ops" }, reason: "Nothing fits a full-screen map.", agent: "Coding agent" });
  assert.equal((await reader.list()).suggestionsWaiting, 1);
  assert.deepEqual((await reader.list({ status: "suggested" })).items.map(item => item.id), [suggestion.id]);
  const library = await agent.select({ screen: { route: "/map" }, purpose: "Drivers see live vehicle positions on a map.", includeLibrary: true });
  assert.deepEqual(library.candidates, nothing.candidates);
  assert.equal(library.noneFit, true);
  assert.ok(library.library?.some(item => item.blueprint.id === child.id && item.blueprint.name === "Exceptions queue"));
  assert.ok(library.library?.some(item => item.blueprint.id === listId && !library.candidates.some(candidate => candidate.blueprint.id === listId)));
  assert.ok(library.library?.every(item => ![unpublished.id, suggestion.id].includes(item.blueprint.id)));
  await expectError(agent.submitCheck({ ...evidence, blueprintId: suggestion.id }), 409, "not_published");
  const accepted = await editor.publish(suggestion.id, { requestId: "accept", expectedVersion: 1 });
  assert.equal(accepted.status, "active"); assert.equal((await reader.list()).suggestionsWaiting, 0);

  await checkCheckActions(store, deps, engine, { childId: child.id, settingsId });
  await checkCheckPasses(store, deps, engine, { childId: child.id, settingsId });

  // Archive cascades to specific versions and redirects agents; restore brings one back.
  await expectError(editor.archive(listId, { requestId: "archive-bad", expectedVersion: (await reader.get(listId)).version, redirectTo: child.id }), 400, "validation");
  const listVersion = (await reader.get(listId)).version;
  const archived = await editor.archive(listId, { requestId: "archive-list", expectedVersion: listVersion, redirectTo: settingsId });
  assert.equal(archived.status, "archived"); assert.equal(archived.archivedRedirect?.id, settingsId);
  const afterArchive = await agent.select({ screen, purpose: "Ops staff work through a queue of delivery exceptions one at a time.", includeLibrary: true });
  assert.ok(afterArchive.library?.every(item => ![listId, child.id].includes(item.blueprint.id)));
  const archivedChild = await reader.get(child.id);
  assert.equal(archivedChild.status, "archived"); assert.equal(archivedChild.archivedRedirect?.id, settingsId);
  assert.ok(!(await agent.select({ screen, purpose: "A queue of delivery exceptions." })).candidates.some(item => [listId, child.id].includes(item.blueprint.id)));
  const gone = await expectError(agent.submitCheck(evidence), 410, "archived");
  assert.match(gone.message, /Settings page/);
  // Redirects follow a chain of archived blueprints to the first active one.
  const settingsArchived = await editor.archive(settingsId, { requestId: "archive-settings", expectedVersion: (await reader.get(settingsId)).version, redirectTo: accepted.id });
  assert.equal((await reader.get(listId)).archivedRedirect?.id, accepted.id);
  assert.match((await expectError(agent.submitCheck(evidence), 410, "archived")).message, /Full-screen map/);
  await editor.restore(settingsId, { requestId: "restore-settings", expectedVersion: settingsArchived.version });
  await expectError(editor.restore(child.id, { requestId: "restore-child", expectedVersion: archivedChild.version }), 409, "parent_archived");
  const restored = await editor.restore(listId, { requestId: "restore-list", expectedVersion: archived.version });
  assert.equal(restored.status, "active"); assert.equal(restored.archivedRedirect, null);
  assert.equal((await reader.get(child.id)).status, "archived", "restore does not cascade");

  // A workspace that already holds blueprints is never re-seeded.
  assert.equal((await store.all("SELECT COUNT(*) AS n FROM blueprints WHERE id LIKE 'bp_starter-%'", []))[0].n, 3);
  await expectError(reader.get("not-an-id"), 404);
  return { child, listId, settingsId };
}

/**
 * Sending a check back and re-checking it against another blueprint. Runs on its own routes so selection, health and
 * paging assertions elsewhere are unaffected. `childId` and `settingsId` are active and published.
 */
async function checkCheckActions(store: CatalogStore, deps: BlueprintDependencies, engine: ReturnType<typeof fakeEngine>, { childId, settingsId }: { childId: string; settingsId: string }) {
  const { editor, other, reader, agent } = blueprintServices(store, deps);
  engine.outcomes.clear();
  engine.outcomes.set("open-item", "fail");
  const text = [{ id: "queue-count", text: "12 exceptions left" }];
  const observations = [{ pointId: "count", probe: { id: "keyboard-opens-record.open", version: 1, facts: { opened: true } }, before: false, after: true }];
  const evidence = { blueprintId: childId, screen: { route: "/recheck-me", repository: "acme/ops", file: "src/recheck.tsx" }, source: { agent: "Claude Code", sessionId: "s-9" },
    screenshots: [{ id: "desktop", label: "Desktop", viewport: { width: 1280, height: 800 }, contentType: "image/png", base64: pngBase64(80) }], text, observations };
  const original = await agent.submitCheck(evidence);
  assert.equal(original.returned, null); assert.equal(original.movedTo, null);
  assert.deepEqual(JSON.parse(String((await store.all("SELECT evidence_json FROM blueprint_checks WHERE id = ?", [original.id]))[0].evidence_json)), { text, observations },
    "a check keeps its text and observations for a re-check");

  // Return: reviewer work, idempotent on requestId, a newer note replaces the earlier one, and agents see it in the list.
  await expectError(reader.returnCheck(original.id, { requestId: "return-ro", note: "Fix it." }), 403, "forbidden");
  await expectError(editor.returnCheck(original.id, { requestId: "return-empty", note: "   " }), 400, "validation");
  await expectError(editor.returnCheck(original.id, { requestId: "return-long", note: "x".repeat(601) }), 400, "validation");
  await expectError(editor.returnCheck("bpc_doesnotexist", { requestId: "return-missing", note: "Fix it." }), 404, "not_found");
  const returned = await editor.returnCheck(original.id, { requestId: "return-1", note: "  Highlight the open row, then check again.  " });
  assert.equal(returned.returned?.note, "Highlight the open row, then check again."); assert.equal(returned.returned?.by, "Andy");
  assert.equal(returned.counts.fail, 1, "returning changes nothing about the grading");
  const replayed = await editor.returnCheck(original.id, { requestId: "return-1", note: "  Highlight the open row, then check again.  " });
  assert.deepEqual(replayed.returned, returned.returned, "a retried return replays instead of stamping a new time");
  await expectError(editor.returnCheck(original.id, { requestId: "return-1", note: "Something else." }), 409, "request_conflict");
  await new Promise(resolve => setTimeout(resolve, 2));
  const again = await other.returnCheck(original.id, { requestId: "return-2", note: "Also keep the list visible." });
  assert.equal(again.returned?.note, "Also keep the list visible."); assert.equal(again.returned?.by, "Sam"); assert.ok(again.returned!.at > returned.returned!.at);
  const listed = await agent.checks(childId, { route: "/recheck-me", repository: "acme/ops" });
  assert.deepEqual(listed.items[0].returned, again.returned, "agents read the note from the list of checks");

  // Re-check: the target must be another active, published blueprint.
  await expectError(reader.recheck(original.id, { requestId: "recheck-ro", blueprintId: settingsId }), 403, "forbidden");
  const same = await expectError(editor.recheck(original.id, { requestId: "recheck-same", blueprintId: childId }), 400, "validation");
  assert.deepEqual(Object.keys(same.fieldErrors!), ["blueprintId"]);
  await expectError(editor.recheck(original.id, { requestId: "recheck-unknown", blueprintId: "bp_doesnotexist" }), 400, "validation");
  const draftOnly = await editor.create({ requestId: "recheck-draft-target", start: "scratch", kind: "page", name: "Never published" });
  assert.match((await expectError(editor.recheck(original.id, { requestId: "recheck-draft", blueprintId: draftOnly.id }), 400, "validation")).message, /active, published/);
  await expectError(editor.recheck("bpc_doesnotexist", { requestId: "recheck-missing", blueprintId: settingsId }), 404, "not_found");

  // The stored screenshots, text and observations are re-graded against the target's published revision.
  engine.outcomes.clear();
  const assetsBefore = Number((await store.all("SELECT COUNT(*) AS n FROM blueprint_assets", []))[0].n);
  const moved = await editor.recheck(original.id, { requestId: "recheck-1", blueprintId: settingsId });
  const graded = engine.calls.at(-1)!;
  assert.equal(graded.evidence.blueprintId, settingsId);
  assert.deepEqual(graded.evidence.screen, evidence.screen); assert.deepEqual(graded.evidence.source, evidence.source);
  assert.deepEqual(graded.evidence.screenshots, evidence.screenshots, "the screenshot bytes are read back from asset storage");
  assert.deepEqual(graded.evidence.text, text); assert.deepEqual(graded.evidence.observations, observations);
  assert.deepEqual(graded.content.checklist.map(point => point.id), ["open-item", "phone"], "graded against the target's checklist");
  assert.equal(moved.blueprint.id, settingsId); assert.notEqual(moved.id, original.id);
  assert.deepEqual(moved.screen, evidence.screen); assert.deepEqual(moved.source, evidence.source);
  assert.deepEqual(moved.results.map(result => [result.pointId, result.outcome]), [["open-item", "pass"], ["phone", "pass"]]);
  assert.equal(moved.handoffReady, true); assert.equal(moved.returned, null, "a note stays with the check it was written for");
  assert.deepEqual(moved.images.map(image => image.url), original.images.map(image => image.url), "the screenshots are reused, not copied");
  assert.equal(Number((await store.all("SELECT COUNT(*) AS n FROM blueprint_assets", []))[0].n), assetsBefore);
  const old = await reader.getCheck(original.id);
  assert.deepEqual(old.movedTo, { checkId: moved.id, blueprint: moved.blueprint });
  assert.deepEqual((await agent.checks(childId, { route: "/recheck-me" })).items[0].movedTo, old.movedTo, "agents see where the screen moved");
  assert.equal((await reader.checks(settingsId, { route: "/recheck-me" })).items[0].id, moved.id);
  // The screen now belongs to the new blueprint: it leaves the old one's screens, and selection no longer favours the old one.
  assert.ok(!(await reader.screens(childId)).some(item => item.screen.route === "/recheck-me"), "a moved screen leaves the old blueprint's screens");
  assert.ok(!(await reader.failedChecks(childId)).some(item => item.id === original.id), "a moved check is no longer offered as the old blueprint's mistake");
  assert.ok((await reader.screens(settingsId)).some(item => item.latest.id === moved.id));
  const why = (await agent.select({ screen: evidence.screen, purpose: "Recheck me." })).candidates;
  assert.ok(!why.find(item => item.blueprint.id === childId)?.why.includes("checked against it before"), "the old blueprint isn't boosted for the moved screen");
  assert.equal((await editor.recheck(original.id, { requestId: "recheck-1", blueprintId: settingsId })).id, moved.id, "a retried re-check replays");
  assert.equal(Number((await store.all("SELECT COUNT(*) AS n FROM blueprint_checks WHERE screen_route = '/recheck-me'", []))[0].n), 2);
  await expectError(editor.recheck(original.id, { requestId: "recheck-2", blueprintId: settingsId }), 409, "rechecked");
  await expectError(editor.returnCheck(original.id, { requestId: "return-moved", note: "Too late." }), 409, "rechecked");
  // The new check holds the same evidence, so it can move on again.
  assert.deepEqual(JSON.parse(String((await store.all("SELECT evidence_json FROM blueprint_checks WHERE id = ?", [moved.id]))[0].evidence_json)), { text, observations });

  // With the real evaluator: a check stored before 0068 has no text or observations, so wording and click-through points
  // come back unverified with the evaluator's own reasons; a check with stored wording is graded on it.
  const target = await editor.create({ requestId: "recheck-target", start: "scratch", kind: "page", name: "Recheck target" });
  const targetContent: BlueprintContent = { name: "Recheck target", kind: "page", useWhen: "People confirm a re-check worked.", examples: [], alternatives: [], checklist: [
    { id: "layout", text: "The list is on the left.", method: "screenshot", required: true },
    { id: "label", text: "The count says how many are left.", method: "wording", required: true },
    { id: "keyboard", text: "An item opens with the keyboard.", method: "interaction", required: false, probe: "keyboard-opens-record" }
  ] };
  await editor.saveDraft(target.id, { requestId: "recheck-target-save", expectedVersion: 1, content: targetContent });
  const published: BlueprintDetail = await editor.publish(target.id, { requestId: "recheck-target-publish", expectedVersion: 2 });
  assert.equal(published.published?.sequence, 1);
  const real = blueprintServices(store, { ...deps, evaluate: evaluateBlueprintCheck, judge: async () => ({ decision: "pass", confidence: 1 }) });
  const legacy = await agent.submitCheck({ ...evidence, screen: { route: "/recheck-old", repository: "acme/ops" } });
  await store.batch([{ sql: "UPDATE blueprint_checks SET evidence_json = NULL WHERE id = ?", values: [legacy.id] }]);
  const legacyMoved = await real.editor.recheck(legacy.id, { requestId: "recheck-legacy", blueprintId: target.id });
  assert.deepEqual(legacyMoved.results.map(result => [result.pointId, result.outcome]), [["layout", "pass"], ["label", "unverified"], ["keyboard", "unverified"]]);
  assert.match(legacyMoved.results[1].reason!, /visible wording/); assert.match(legacyMoved.results[2].reason!, /keyboard-opens-record/);
  const kept = await agent.submitCheck({ ...evidence, screen: { route: "/recheck-kept", repository: "acme/ops" } });
  const keptMoved = await real.editor.recheck(kept.id, { requestId: "recheck-kept", blueprintId: target.id });
  assert.equal(keptMoved.results[1].outcome, "pass", "stored wording is re-graded");
}

/**
 * Check passes through the domain and its store: only requested passes are graded (the fake engine passes every point
 * it is shown, so a deferred result proves the server overrode it), what a check ran is stored and listed, a re-check
 * keeps it, and checks stored before passes read as having run every pass.
 */
async function checkCheckPasses(store: CatalogStore, deps: BlueprintDependencies, engine: ReturnType<typeof fakeEngine>, { childId, settingsId }: { childId: string; settingsId: string }) {
  const { editor, reader, agent } = blueprintServices(store, deps);
  engine.outcomes.clear();
  const shot = (id: string, width: number) => ({ id, label: id, viewport: { width, height: 800 }, contentType: "image/png", base64: pngBase64() });
  const evidence = { blueprintId: childId, screen: { route: "/passes", repository: "acme/ops" }, screenshots: [shot("desktop", 1280), shot("phone", 390)] };
  const points = (check: { results: BlueprintPointResult[] }) => check.results.map(result => [result.pointId, result.outcome, result.deferredPass ?? null]);

  // Shape only: the phone point is deferred even though a phone screenshot was sent and the engine passed it.
  const shape = await agent.submitCheck({ ...evidence, passes: ["shape"] });
  assert.deepEqual(points(shape), [["open-item", "pass", null], ["phone", "deferred", "phone"], ["count", "pass", null], ["skipped", "unverified", null]]);
  assert.equal(shape.results[1].reason, "Deferred to the phone pass."); assert.equal(shape.results[1].pass, "phone");
  assert.deepEqual(shape.counts, { pass: 2, fail: 0, unverified: 1, deferred: 1, not_applicable: 0 });
  assert.deepEqual([shape.passesRun, shape.settings, shape.deferredPointIds], [["shape"], ["desk", "phone"], ["phone"]]);
  assert.deepEqual([shape.handoffReady, shape.shapeReady, shape.shipReady], [true, true, false], "a deferred point, even an optional one, keeps the screen from shipping");
  assert.deepEqual(await reader.getCheck(shape.id), shape, "passes, settings and deferred points round-trip through the store");
  const listed = (await agent.checks(childId, { route: "/passes", repository: "acme/ops" })).items[0];
  assert.deepEqual([listed.id, listed.passesRun, listed.deferredPointIds, listed.shipReady, listed.counts.deferred], [shape.id, ["shape"], ["phone"], false, 1],
    "list_blueprint_checks shows which screens still have deferred points");
  const row = (await store.all("SELECT passes_json, settings_json, deferred_point_ids_json, shape_ready, ship_ready FROM blueprint_checks WHERE id = ?", [shape.id]))[0];
  assert.deepEqual({ ...row }, { passes_json: '["shape"]', settings_json: '["desk","phone"]', deferred_point_ids_json: '["phone"]', shape_ready: 1, ship_ready: 0 });
  assert.equal((await reader.get(childId)).health.passing, 0, "a screen with deferred points is not passing yet");

  // Refine: keyboard and micro only, so every point here (shape or phone) is deferred and none is graded.
  const refine = await agent.submitCheck({ ...evidence, screen: { route: "/passes-refine" }, passes: ["refine"] });
  assert.deepEqual(refine.passesRun, ["keyboard", "micro"], "refine is keyboard and micro, not phone");
  assert.deepEqual(refine.deferredPointIds, ["open-item", "phone", "count", "skipped"]);
  assert.deepEqual([refine.handoffReady, refine.shapeReady, refine.shipReady], [true, false, false]);
  const both = await agent.submitCheck({ ...evidence, screen: { route: "/passes-all" }, passes: ["shape", "all", "phone"] });
  assert.deepEqual(both.passesRun, ["shape", "phone", "keyboard", "micro"]); assert.deepEqual(both.deferredPointIds, []);
  assert.deepEqual([both.handoffReady, both.shapeReady, both.shipReady], [true, true, true]);

  // A desk-only page: the phone point doesn't apply, and doesn't hold back shipping.
  const desk = await agent.submitCheck({ ...evidence, screen: { route: "/passes-desk" }, settings: ["desk"] });
  assert.deepEqual(points(desk)[1], ["phone", "not_applicable", null]); assert.match(desk.results[1].reason!, /page is not used on phones/);
  assert.deepEqual([desk.settings, desk.deferredPointIds, desk.counts.not_applicable, desk.shipReady], [["desk"], [], 1, true]);
  const deskShape = await agent.submitCheck({ ...evidence, screen: { route: "/passes-desk-shape" }, settings: ["wall", "desk"], passes: ["shape"] });
  assert.deepEqual([points(deskShape)[1][1], deskShape.settings, deskShape.shipReady], ["not_applicable", ["desk", "wall"], true], "not applicable wins over deferred");

  // Names outside the passes and settings are refused by name.
  assert.match((await expectError(agent.submitCheck({ ...evidence, passes: ["tablet"] }), 400, "validation")).message, /"tablet" is not a check pass/);
  assert.match((await expectError(agent.submitCheck({ ...evidence, settings: ["car"] }), 400, "validation")).message, /"car" is not a page setting/);

  // A re-check grades the same passes for the same settings as the check it replaces.
  const moved = await editor.recheck(shape.id, { requestId: "recheck-passes", blueprintId: settingsId });
  assert.deepEqual([engine.calls.at(-1)!.evidence.passes, engine.calls.at(-1)!.evidence.settings], [["shape"], ["desk", "phone"]]);
  assert.deepEqual([moved.passesRun, moved.deferredPointIds], [["shape"], ["phone"]]);

  // A check stored before passes ran every pass for desk and phone, with its hand-off readiness as both flags.
  const legacy = await agent.submitCheck({ ...evidence, screen: { route: "/passes-legacy" }, passes: ["shape"] });
  await store.batch([{ sql: `UPDATE blueprint_checks SET passes_json = NULL, settings_json = NULL, deferred_point_ids_json = NULL, shape_ready = NULL, ship_ready = NULL,
    deferred_count = 0 WHERE id = ?`, values: [legacy.id] }, { sql: "UPDATE blueprint_check_results SET point_pass = NULL, outcome = 'pass' WHERE check_id = ? AND point_id = 'phone'", values: [legacy.id] }]);
  const old = await reader.getCheck(legacy.id);
  assert.deepEqual([old.passesRun, old.settings, old.deferredPointIds, old.handoffReady, old.shapeReady, old.shipReady],
    [["shape", "phone", "keyboard", "micro"], ["desk", "phone"], [], true, true, true]);
  assert.equal("pass" in old.results[1], false, "a result stored before passes has no pass");
}

export async function checkSeedingStopsForExistingBlueprints(store: CatalogStore) {
  const deps: BlueprintDependencies = { assets: memoryAssets(), ...fakeEngine(), starter: fixtureStarter() };
  const { editor } = blueprintServices(store, deps);
  // Created before any read, so the workspace is not empty and no starter is seeded.
  await editor.create({ requestId: "own-first", start: "scratch", kind: "list", name: "Our list" });
  assert.deepEqual((await editor.list()).items.map(item => item.name), ["Our list"]);
}

assert.deepEqual(blueprintChanges(null, fixtureStarter().library()[1]), [{ kind: "details", summary: "First published version." }]);
assert.equal(starterBlueprintId("  List with side panel! "), "bp_starter-list-with-side-panel");

if (import.meta.url === `file://${process.argv[1]}`) {
  const open = () => { const db = new DatabaseSync(":memory:"); db.exec("PRAGMA foreign_keys = ON"); initializeCatalog(db); initializeBlueprints(db); initializeBlueprints(db); return db; };
  await checkBlueprintLifecycle(createSqliteCatalogStore(open()), memoryAssets());
  await checkSeedingStopsForExistingBlueprints(createSqliteCatalogStore(open()));
  console.log("blueprints self-check passed");
}
