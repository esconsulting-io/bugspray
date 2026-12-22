import assert from "node:assert/strict";
import type {
  BlueprintJudge, BlueprintJudgeDecision, BlueprintJudgeRequest, BlueprintPointResult, ChecklistPoint, ResolvedBlueprintContent, SubmitBlueprintCheck
} from "../../shared/blueprints.js";
import { BlueprintJudgeUnavailable, blueprintReadiness, createClefBlueprintJudge, evaluateBlueprintCheck } from "./blueprint-check.js";
import { starterInteractionProbes } from "./blueprint-starter.js";
import type { ClefInvoker } from "./ui-review.js";

const png = "iVBORw0KGgo=";
const desktop = { id: "desktop", label: "Desktop", viewport: { width: 1440, height: 900 }, contentType: "image/png" as const, base64: png };
const narrow = { id: "phone", label: "Phone", viewport: { width: 390, height: 844 }, contentType: "image/png" as const, base64: png };
const atLimit = { ...narrow, id: "phone-480", viewport: { width: 480, height: 800 } };

// Interaction points with a starter ID name that starter's probe, as the starter library does; other IDs name none.
const point = (id: string, method: ChecklistPoint["method"], required = true): ChecklistPoint => {
  const probe = method === "interaction" ? (starterInteractionProbes as Record<string, ChecklistPoint["probe"]>)[id] : undefined;
  return { id, text: `Point ${id}.`, method, required, ...(probe ? { probe } : {}) };
};
const content = (checklist: ResolvedBlueprintContent["checklist"]): ResolvedBlueprintContent =>
  ({ name: "List with side panel", kind: "list", useWhen: "Use this when testing.", examples: [], alternatives: [], checklist });
const evidence = (extra: Partial<SubmitBlueprintCheck> = {}): SubmitBlueprintCheck =>
  ({ blueprintId: "bp_starter-list-with-side-panel", screen: { route: "/exceptions" }, screenshots: [desktop, narrow], ...extra });

/** A fake judge that answers per criterion and records what it was asked. */
function fakeJudge(answers: Record<string, BlueprintJudgeDecision | Error>) {
  const calls: BlueprintJudgeRequest[] = [];
  const judge: BlueprintJudge = async request => {
    calls.push(request);
    const answer = answers[request.criterion];
    if (!answer) throw new Error(`Unexpected judge call for ${request.criterion}`);
    if (answer instanceof Error) throw answer;
    return answer;
  };
  return { judge, calls };
}

async function run(checklist: ChecklistPoint[], answers: Record<string, BlueprintJudgeDecision | Error>, extra: Partial<SubmitBlueprintCheck> = {}, minConfidence = 0.7) {
  const { judge, calls } = fakeJudge(answers);
  const results = await evaluateBlueprintCheck({ content: content(checklist), evidence: evidence(extra), minConfidence }, judge);
  return { results, calls, by: (id: string) => results.find(result => result.pointId === id)! };
}

const assertUnverified = (result: BlueprintPointResult, reason: RegExp) => {
  assert.equal(result.outcome, "unverified", `${result.pointId} should be unverified`);
  assert.match(result.reason ?? "", reason);
  assert.equal(result.now, null);
  assert.equal(result.shouldBe, null);
};

// ── Judged points ───────────────────────────────────────────────────────────

{
  const region = { x: 10, y: 20, width: 300, height: 80 };
  const { results, calls, by } = await run([
    point("passes", "screenshot"),
    point("fails-with-words", "screenshot"),
    point("fails-bare", "screenshot", false),
    point("unknown-image", "screenshot"),
    point("unclear", "screenshot"),
    point("low-confidence", "screenshot"),
    point("leaning-pass", "screenshot"),
    point("nan-confidence", "screenshot"),
    point("judge-down", "screenshot"),
    point("judge-crashed", "screenshot")
  ], {
    "Point passes.": { decision: "pass", confidence: 0.9 },
    "Point fails-with-words.": { decision: "fail", confidence: 0.95, now: " The list is hidden. ", shouldBe: "The list stays visible.", imageId: "desktop", region },
    "Point fails-bare.": { decision: "fail", confidence: 0.8 },
    "Point unknown-image.": { decision: "fail", confidence: 0.8, imageId: "nope", region },
    "Point unclear.": { decision: "unclear", confidence: 0.99 },
    "Point low-confidence.": { decision: "fail", confidence: 0.69 },
    "Point leaning-pass.": { decision: "pass", confidence: 0.1, probability: 0.5 },
    "Point nan-confidence.": { decision: "pass", confidence: Number.NaN },
    "Point judge-down.": new BlueprintJudgeUnavailable("Bugspray's checking model isn't available here."),
    "Point judge-crashed.": new Error("boom")
  });
  assert.deepEqual(results.map(result => result.pointId), ["passes", "fails-with-words", "fails-bare", "unknown-image", "unclear", "low-confidence", "leaning-pass", "nan-confidence", "judge-down", "judge-crashed"],
    "results keep checklist order");
  assert.deepEqual(by("passes"), { pointId: "passes", pointText: "Point passes.", method: "screenshot", required: true, pass: "shape", outcome: "pass",
    now: null, shouldBe: null, reason: null, imageId: null, region: null });
  assert.deepEqual({ ...by("fails-with-words") }, { pointId: "fails-with-words", pointText: "Point fails-with-words.", method: "screenshot", required: true, pass: "shape",
    outcome: "fail", now: "The list is hidden.", shouldBe: "The list stays visible.", reason: null, imageId: "desktop", region });
  assert.equal(by("fails-bare").outcome, "fail");
  assert.equal(by("fails-bare").now, "The screenshot doesn't show this.", "a fail without words gets a plain fallback");
  assert.equal(by("fails-bare").shouldBe, "Point fails-bare.");
  assert.equal(by("fails-bare").required, false);
  assert.equal(by("unknown-image").imageId, null, "an image the agent didn't send is dropped");
  assert.equal(by("unknown-image").region, null, "a region without its image is dropped");
  assertUnverified(by("unclear"), /couldn't tell/);
  assertUnverified(by("low-confidence"), /wasn't sure enough.*69%.*70%\)\.$/);
  assertUnverified(by("leaning-pass"), /wasn't sure enough.*10% sure; it needs 70%\)\. It leaned toward pass \(50% likely\), which isn't enough to count\.$/);
  assertUnverified(by("nan-confidence"), /wasn't sure enough/);
  assertUnverified(by("judge-down"), /isn't available here/);
  assertUnverified(by("judge-crashed"), /couldn't run this check/);
  // Screenshot points prefer the wide screenshots and send no text.
  for (const call of calls) {
    assert.equal(call.method, "screenshot");
    assert.deepEqual(call.images.map(image => image.id), ["desktop"]);
    assert.deepEqual(call.text, []);
    assert.deepEqual(Object.keys(call.images[0]).sort(), ["base64", "contentType", "id"]);
  }
}

{
  // A single image with a region but no imageId pins the region to that image.
  const region = { x: 0, y: 0, width: 10, height: 10 };
  const { by } = await run([point("one-image", "screenshot")], { "Point one-image.": { decision: "fail", confidence: 0.9, region } }, { screenshots: [desktop] });
  assert.equal(by("one-image").imageId, "desktop");
  assert.deepEqual(by("one-image").region, region);
}

{
  // Only phone screenshots: screenshot points fall back to them rather than going unchecked.
  const { calls } = await run([point("layout", "screenshot")], { "Point layout.": { decision: "pass", confidence: 0.9 } }, { screenshots: [narrow] });
  assert.deepEqual(calls[0].images.map(image => image.id), ["phone"]);
}

// ── Phone points ────────────────────────────────────────────────────────────

{
  const { by, calls } = await run([point("phone-ok", "phone"), point("phone-fails", "phone")], {
    "Point phone-ok.": { decision: "pass", confidence: 0.75 },
    "Point phone-fails.": { decision: "fail", confidence: 0.75 }
  }, { screenshots: [desktop, narrow, atLimit] });
  assert.equal(by("phone-ok").outcome, "pass");
  assert.equal(by("phone-fails").now, "At phone size, the screen doesn't do this.");
  for (const call of calls) {
    assert.equal(call.method, "phone");
    assert.deepEqual(call.images.map(image => image.id), ["phone", "phone-480"], "only screenshots at most 480 wide, the limit included");
  }
}
{
  const { by, calls } = await run([point("phone-missing", "phone")], {}, { screenshots: [desktop] });
  assertUnverified(by("phone-missing"), /No phone-size screenshot was sent/);
  assert.equal(calls.length, 0, "the judge is never asked without a phone screenshot");
}
{
  const { by } = await run([point("phone-unclear", "phone")], { "Point phone-unclear.": { decision: "unclear", confidence: 0.2 } });
  assertUnverified(by("phone-unclear"), /phone-size screenshots/);
}

// ── Wording points ──────────────────────────────────────────────────────────

{
  const { by, calls } = await run([point("wording-missing", "wording")], {});
  assertUnverified(by("wording-missing"), /visible wording/);
  assert.equal(calls.length, 0);
}
{
  const text = [{ id: "primary-button", text: "Save delivery target" }];
  const { by, calls } = await run([point("wording-ok", "wording"), point("wording-bad", "wording")], {
    "Point wording-ok.": { decision: "pass", confidence: 0.9 },
    "Point wording-bad.": { decision: "fail", confidence: 0.9, shouldBe: "Name the result, like \"Save delivery target\"." }
  }, { text });
  assert.equal(by("wording-ok").outcome, "pass");
  assert.equal(by("wording-bad").now, "The wording on the screen doesn't do this.");
  assert.equal(by("wording-bad").shouldBe, "Name the result, like \"Save delivery target\".");
  assert.deepEqual(calls[0].text, text);
  assert.equal(calls[0].method, "wording");
}

// ── Interaction points ──────────────────────────────────────────────────────

const stamp = (id: string, facts: Record<string, boolean | number | string> = {}, version = 1) => ({ id, version, facts });
const observation = (pointId: string, probeId: string, before: boolean | null, after: boolean | null, facts?: Record<string, boolean | number | string>, version?: number) =>
  ({ pointId, probe: stamp(probeId, facts, version), before, after });

// The probe comes from the point, not its ID: a person's own point that names a probe is checked by it.
{
  const own: ChecklistPoint = { id: "close-returns-focus", text: "Closing the panel puts focus back on the order.", method: "interaction", required: true, probe: "dismiss-returns-focus" };
  const { by } = await run([own], {}, { observations: [observation("close-returns-focus", "dismiss-returns-focus", false, true)] });
  assert.equal(by("close-returns-focus").outcome, "pass");
}

{
  const { by, calls } = await run([
    point("not-mapped", "interaction"),
    point("focus-returns-to-list", "interaction"),
    point("open-with-keyboard", "interaction"),
    point("no-overflow", "interaction"),
    point("next-disabled", "interaction"),
    point("load-error", "interaction")
  ], {}, {
    observations: [
      observation("not-mapped", "dismiss-returns-focus", false, true),
      // Bare probe ID for a single-observation probe, passing.
      observation("focus-returns-to-list", "dismiss-returns-focus", false, true),
      // Namespaced ID, failing.
      observation("open-with-keyboard", "keyboard-opens-record.record-detail-via-keyboard", false, false, { reachedByTab: true }),
      // A stamped run of a different probe never proves this point.
      observation("no-overflow", "dismiss-returns-focus", false, true),
      // An unsupported helper version is not trusted.
      observation("next-disabled", "disabled-when-unavailable", false, true, {}, 2)
    ]
  });
  assert.equal(calls.length, 0, "interaction points never go to the judge");
  assertUnverified(by("not-mapped"), /doesn't name a click-through/);
  assert.equal(by("focus-returns-to-list").outcome, "pass");
  assert.equal(by("open-with-keyboard").outcome, "fail");
  assert.match(by("open-with-keyboard").now ?? "", /keyboard/);
  assert.equal(by("open-with-keyboard").shouldBe, "Point open-with-keyboard.");
  assertUnverified(by("no-overflow"), /doesn't test this point.*no-horizontal-overflow/);
  assertUnverified(by("next-disabled"), /didn't finish/);
  assertUnverified(by("load-error"), /didn't send that click-through.*failed-load-shows-error/);
}

{
  // Required facts: the keyboard path must really be reached with Tab.
  const { by } = await run([point("open-with-keyboard", "interaction")], {}, {
    observations: [observation("open-with-keyboard", "keyboard-opens-record", false, true, { reachedByTab: false })]
  });
  assertUnverified(by("open-with-keyboard"), /didn't finish/);
}

{
  // Multi-observation probes need every observation, each named; a baseline that didn't hold is not a result.
  const complete = [
    observation("popup-focus-returns", "dialog-restores-focus.dialog", true, false),
    observation("popup-focus-returns", "dialog-restores-focus.launcher", false, true)
  ];
  assert.equal((await run([point("popup-focus-returns", "interaction")], {}, { observations: complete })).by("popup-focus-returns").outcome, "pass");

  const stillOpen = [complete[0], { ...complete[1], after: false }];
  assert.equal((await run([point("popup-focus-returns", "interaction")], {}, { observations: stillOpen })).by("popup-focus-returns").outcome, "fail");

  const half = await run([point("popup-focus-returns", "interaction")], {}, { observations: [complete[1]] });
  assertUnverified(half.by("popup-focus-returns"), /didn't finish/);

  const bare = await run([point("popup-focus-returns", "interaction")], {}, { observations: [observation("popup-focus-returns", "dialog-restores-focus", false, true)] });
  assertUnverified(bare.by("popup-focus-returns"), /weren't labeled step by step.*dialog-restores-focus\.dialog/);

  const badBaseline = await run([point("popup-focus-returns", "interaction")], {}, { observations: [{ ...complete[0], before: false }, complete[1]] });
  assertUnverified(badBaseline.by("popup-focus-returns"), /didn't finish/);

  const notCompleted = await run([point("popup-focus-returns", "interaction")], {}, { observations: [complete[0], { ...complete[1], after: null }] });
  assertUnverified(notCompleted.by("popup-focus-returns"), /didn't finish/);
}

{
  // row-opens-record checks the row was clicked outside any link or control.
  const rows = (clickedInteractive: boolean) => [
    observation("whole-row-opens", "row-opens-record.record-detail", false, true, { clickedInteractive }),
    observation("whole-row-opens", "row-opens-record.record-detail-via-keyboard", false, true, { reachedByTab: true }),
    observation("whole-row-opens", "row-opens-record.record-detail-from-cell-control", false, false)
  ];
  assert.equal((await run([point("whole-row-opens", "interaction")], {}, { observations: rows(false) })).by("whole-row-opens").outcome, "pass");
  assertUnverified((await run([point("whole-row-opens", "interaction")], {}, { observations: rows(true) })).by("whole-row-opens"), /didn't finish/);
}

{
  // Observations for non-interaction points are ignored: they never pass a screenshot point.
  const { by } = await run([point("layout", "screenshot")], { "Point layout.": { decision: "unclear", confidence: 0 } }, {
    observations: [observation("layout", "dismiss-returns-focus", false, true)]
  });
  assert.equal(by("layout").outcome, "unverified");
}

{
  // Inherited points are graded like the blueprint's own.
  const parent = { id: "bp_starter-list-with-side-panel", name: "List with side panel", kind: "list" as const };
  const results = await evaluateBlueprintCheck({
    content: content([{ ...point("inherited", "screenshot"), inheritedFrom: parent }, point("own", "screenshot")]),
    evidence: evidence(), minConfidence: 0.7
  }, async () => ({ decision: "pass", confidence: 1 }));
  assert.deepEqual(results.map(result => [result.pointId, result.outcome]), [["inherited", "pass"], ["own", "pass"]]);
  assert.equal("inheritedFrom" in results[0], false, "results carry the point, not its provenance");
}

{
  // Judge calls run concurrently, at most four at a time, and results keep checklist order.
  let active = 0, peak = 0;
  const checklist = Array.from({ length: 10 }, (_, index) => point(`p${index}`, "screenshot"));
  const results = await evaluateBlueprintCheck({ content: content(checklist), evidence: evidence(), minConfidence: 0.7 }, async request => {
    active++; peak = Math.max(peak, active);
    await new Promise(resolve => setTimeout(resolve, request.criterion.endsWith("0.") ? 20 : 1));
    active--;
    return { decision: "pass", confidence: 1 };
  });
  assert.equal(peak, 4);
  assert.deepEqual(results.map(result => result.pointId), checklist.map(item => item.id));
  assert.deepEqual(await evaluateBlueprintCheck({ content: content([]), evidence: evidence(), minConfidence: 0.7 }, async () => { throw new Error("unused"); }), []);
}

// ── Check passes ────────────────────────────────────────────────────────────

{
  // Each point's pass comes from its method and probe, or its declared pass. Only requested passes reach the judge or
  // the probe check; the rest are deferred with the pass to run, even when evidence for them was sent.
  const checklist = [
    point("layout", "screenshot"), point("copy", "wording"), point("stacks", "phone"),
    point("focus-returns-to-list", "interaction"), point("whole-row-opens", "interaction"), point("no-overflow", "interaction"),
    { ...point("declared", "screenshot"), pass: "micro" as const }
  ];
  const observations = [observation("focus-returns-to-list", "dismiss-returns-focus", false, true)];
  const answers = { "Point layout.": { decision: "pass", confidence: 1 }, "Point copy.": { decision: "pass", confidence: 1 }, "Point stacks.": { decision: "pass", confidence: 1 },
    "Point declared.": { decision: "pass", confidence: 1 } } as const;
  const passOf = (results: BlueprintPointResult[]) => results.map(result => [result.pointId, result.pass, result.outcome, result.deferredPass ?? null]);

  const shape = await run(checklist, answers, { passes: ["shape"], text: [{ id: "title", text: "Exceptions" }], observations });
  assert.deepEqual(passOf(shape.results), [
    ["layout", "shape", "pass", null], ["copy", "shape", "pass", null], ["stacks", "phone", "deferred", "phone"],
    ["focus-returns-to-list", "keyboard", "deferred", "keyboard"], ["whole-row-opens", "micro", "deferred", "micro"],
    ["no-overflow", "phone", "deferred", "phone"], ["declared", "micro", "deferred", "micro"]
  ]);
  assert.deepEqual(shape.calls.map(call => call.criterion), ["Point layout.", "Point copy."], "deferred points never reach the judge");
  assert.equal(shape.by("focus-returns-to-list").reason, "Deferred to the keyboard pass.", "a passing observation for a deferred point is not graded");
  assert.deepEqual(blueprintReadiness(shape.results), { handoffReady: true, shapeReady: true, shipReady: false });

  const refine = await run(checklist, answers, { passes: ["refine"], text: [{ id: "title", text: "Exceptions" }], observations });
  assert.deepEqual(refine.results.filter(result => result.outcome !== "deferred").map(result => [result.pointId, result.outcome]),
    [["focus-returns-to-list", "pass"], ["whole-row-opens", "unverified"], ["declared", "pass"]], "refine runs keyboard and micro, not phone");
  assert.deepEqual(blueprintReadiness(refine.results), { handoffReady: false, shapeReady: false, shipReady: false });

  // Omitted passes and settings grade everything, as before passes existed.
  const all = await run(checklist, answers, { text: [{ id: "title", text: "Exceptions" }], observations });
  assert.equal(all.results.some(result => result.outcome === "deferred" || result.outcome === "not_applicable"), false);
  assert.equal(all.calls.length, 4);

  // A desk-only page: phone-pass points (a phone screenshot point and a narrow-width probe) don't apply, whatever passes ran.
  for (const passes of [undefined, ["shape" as const]]) {
    const desk = await run(checklist, answers, { passes, settings: ["desk"], text: [{ id: "title", text: "Exceptions" }], observations });
    assert.deepEqual([desk.by("stacks").outcome, desk.by("no-overflow").outcome], ["not_applicable", "not_applicable"]);
    assert.match(desk.by("stacks").reason ?? "", /page is not used on phones/);
    assert.equal(desk.by("stacks").deferredPass, undefined);
    assert.ok(!desk.calls.some(call => call.criterion === "Point stacks."));
  }
  const deskAll = await run(checklist.filter(item => item.id !== "whole-row-opens"), answers, { settings: ["desk", "wall"], text: [{ id: "title", text: "Exceptions" }], observations });
  assert.deepEqual(blueprintReadiness(deskAll.results), { handoffReady: true, shapeReady: true, shipReady: true }, "not applicable points never hold back shipping");
}

{
  // Readiness: optional points never block hand-off, but an optional deferred point still keeps shipReady false.
  const result = (pointId: string, outcome: BlueprintPointResult["outcome"], required: boolean, pass: BlueprintPointResult["pass"]): BlueprintPointResult =>
    ({ pointId, pointText: pointId, method: "screenshot", required, pass, outcome, now: null, shouldBe: null, reason: null, imageId: null, region: null });
  assert.deepEqual(blueprintReadiness([result("a", "pass", true, "shape"), result("b", "deferred", false, "phone")]), { handoffReady: true, shapeReady: true, shipReady: false });
  assert.deepEqual(blueprintReadiness([result("a", "unverified", true, "shape"), result("b", "pass", true, "keyboard")]), { handoffReady: false, shapeReady: false, shipReady: false });
  assert.deepEqual(blueprintReadiness([result("a", "pass", true, "shape"), result("b", "fail", true, "keyboard")]), { handoffReady: false, shapeReady: true, shipReady: false });
  assert.deepEqual(blueprintReadiness([result("a", "pass", true, "shape"), result("b", "not_applicable", true, "phone"), result("c", "unverified", false, "micro")]),
    { handoffReady: true, shapeReady: true, shipReady: true });
  assert.deepEqual(blueprintReadiness([]), { handoffReady: true, shapeReady: true, shipReady: true });
}

// ── Clef adapter ────────────────────────────────────────────────────────────

{
  await assert.rejects(createClefBlueprintJudge(undefined)({ criterion: "x", method: "screenshot", images: [], text: [] }), BlueprintJudgeUnavailable);

  const requests: Parameters<ClefInvoker>[1][] = [];
  const reply = (choice: string, confidence: number): ClefInvoker => async (_model, input) => {
    requests.push(input);
    return { model: "clef-test", answers: { criterion: { type: "choice", choice, confidence } } };
  };
  const request: BlueprintJudgeRequest = { criterion: "The open item is highlighted.", method: "phone", images: [{ id: "phone", contentType: "image/png", base64: png }], text: [{ id: "title", text: "Exceptions" }] };
  assert.deepEqual(await createClefBlueprintJudge(reply("pass", 0.42))(request), { decision: "pass", confidence: 0.42 }, "the adapter does not apply the threshold");
  assert.deepEqual(await createClefBlueprintJudge(reply("fail", 0.9))(request), { decision: "fail", confidence: 0.9 });
  assert.deepEqual(await createClefBlueprintJudge(reply("unverified", 0.8))(request), { decision: "unclear", confidence: 0.8 });
  const withProbabilities: ClefInvoker = async () => ({ model: "clef-test", answers: { criterion: { type: "choice", choice: "pass", confidence: 0.1, probabilities: { pass: 0.5, fail: 0.37, unverified: 0.13 } } } });
  assert.deepEqual(await createClefBlueprintJudge(withProbabilities)(request), { decision: "pass", confidence: 0.1, probability: 0.5 }, "the adapter keeps the chosen option's probability");
  const sent = requests[0];
  assert.match(sent.questions.criterion.instructions, /phone size.*480 pixels.*The open item is highlighted\./);
  assert.deepEqual(sent.images, [{ content_type: "image/png", base64: png }]);
  assert.deepEqual(JSON.parse(sent.state), { title: "Exceptions" });

  await assert.rejects(createClefBlueprintJudge(async () => ({ nonsense: true }))(request), BlueprintJudgeUnavailable);
  await assert.rejects(createClefBlueprintJudge(async () => { throw new Error("network"); })(request), BlueprintJudgeUnavailable);

  // End to end: no Workers AI locally means every judged point is unverified, never a pass.
  const local = await evaluateBlueprintCheck({ content: content([point("layout", "screenshot")]), evidence: evidence(), minConfidence: 0.7 }, createClefBlueprintJudge(undefined));
  assertUnverified(local[0], /isn't available here/);
}

console.log("blueprint-check self-check passed");
