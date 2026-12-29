import assert from "node:assert/strict";
import { chromium } from "@playwright/test";
import { submitBlueprintCheckSchema } from "../../shared/blueprints.js";
import { collectReviewSeries, compareReviewSeries, reviewGeometry, type ReviewFrame } from "../../../plugins/bugspray/skills/review-ui-before-push/probes/bugspray-probes.mjs";

const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  const original = page.viewportSize();
  const find = (id: string) => page.locator("#" + id);
  const wide = { width: 1440, height: 900 }, phone = { width: 390, height: 844 };
  const targets: ReviewFrame["targets"] = {
    form: { locator: find("form") }, group: { locator: find("group") }, first: { locator: find("first"), owner: find("group") },
    second: { locator: find("second") }, next: { locator: find("next") }, last: { locator: find("last") },
    action: { locator: find("action"), accessible: { role: "button", name: "Save" }, owner: find("footer"), copy: true },
    hidden: { locator: find("hidden") }, missing: { locator: find("missing") }
  };
  const frames = [wide, phone].map((viewport, i) => ({
    id: i ? "phone" : "desktop", label: i ? "Phone" : "Desktop", viewport, targets, ready: find("form"), screenshot: true
  }));
  for (const broken of [false, true]) {
    await page.setContent(`<style>
      body {margin:0} main, section, article { display:grid } main {width:min(680px,100%);margin:auto;gap:${broken ? 10 : 32}px}
      section {gap:${broken ? 9 : 24}px} article {gap:${broken ? 8 : 16}px} input {height:30px}
      </style><main id="form"><section id="group"><article>
      <input id="first" value="Never copy this value"><input id="second"></article>
      <input id="next"></section><input id="last"></main>
      <footer id="footer"><button id="action" aria-label="${broken ? "Other" : "Save"}">Save</button></footer><p id="hidden" hidden>Private</p>`);
    await find("action").focus();
    const result = await collectReviewSeries(page, "drawer-form-spacing", "r3", frames);
    assert.deepEqual(page.viewportSize(), original);
    assert.equal(result.screenshots.length, 2);
    const groupGap = { frame: "phone", target: "next", relativeTo: "second", geometry: "verticalGap" } as const;
    const checks = compareReviewSeries(result, [
      { id: "name", read: { frame: "phone", target: "action", property: "nameMatches" }, compare: "equals", expected: true },
      { id: "field", read: { ...groupGap, target: "second", relativeTo: "first" }, compare: "equals", expected: 16 },
      { id: "group", read: groupGap, compare: "at-least", expected: 24 },
      { id: "section", read: { ...groupGap, target: "last", relativeTo: "group" }, compare: "equals", expected: 32 },
      { id: "ratio", read: { ...groupGap, target: "last", relativeTo: "group" }, compare: "at-least",
        expected: { ...groupGap, target: "second", relativeTo: "first" }, factor: 2 },
      { id: "width", read: { frame: "desktop", target: "form", property: "box.width" }, compare: "at-most", expected: 680 },
      { id: "height", read: { frame: "phone", target: "first", property: "box.height" }, compare: "equals",
        expected: { frame: "desktop", target: "first", property: "box.height" } },
      { id: "missing", read: { frame: "phone", target: "missing", property: "status" }, compare: "differs", expected: "visible" },
      { id: "hidden", read: { frame: "phone", target: "hidden", property: "status" }, compare: "equals", expected: "hidden" }
    ]);
    assert.deepEqual(checks.map(check => check.matches), [!broken, !broken, !broken, !broken, !broken, true, true, null, true]);
    submitBlueprintCheckSchema.parse({ blueprintId: "bp_example_form", screen: { route: "/test" }, screenshots: result.screenshots });
    assert.ok(!JSON.stringify(result.readings).includes("Never copy"));
    for (const { targets: t, viewport } of result.readings) {
      assert.equal(t.form.status, "visible");
      assert.equal(t.form.box.width, Math.min(viewport.width, 680));
      assert.equal(t.form.box.x, (viewport.width - t.form.box.width) / 2);
      assert.equal(reviewGeometry(t.first, t.second)?.verticalGap, broken ? 8 : 16);
      assert.equal(reviewGeometry(t.second, t.next)?.verticalGap, broken ? 9 : 24);
      assert.equal(reviewGeometry(t.group, t.last)?.verticalGap, broken ? 10 : 32);
      assert.equal(t.action.status, "visible");
      assert.equal(t.action.nameMatches, !broken);
      assert.equal(t.action.owned, true);
      assert.equal(t.action.copy, "Save");
      assert.equal(t.action.focused, true);
      assert.equal(t.missing.status, "missing");
      assert.equal(t.hidden.status, "hidden");
      assert.equal(reviewGeometry(t.hidden, t.action), null);
    }
  }
  const frame = frames[1];
  await assert.rejects(collectReviewSeries(page, "test", "r1", [frame, frame]), /unique/);
  await assert.rejects(collectReviewSeries(page, "test", "r1", [{ ...frame, targets: { item: { locator: page.locator("input") } } }]), /Ambiguous/);
  assert.deepEqual(page.viewportSize(), original);
  await assert.rejects(collectReviewSeries(page, "test", "r1", [{ ...frame, arrange: async () => { throw new Error("setup failed"); } }]), /setup failed/);
  assert.deepEqual(page.viewportSize(), original);
  await page.setContent(`<main><button id="load" aria-expanded="false" onclick="this.setAttribute('aria-expanded',true);result.hidden=false">Details</button>
    <div id="result" hidden>Ready</div></main>`);
  const initial = { id: "start", label: "Collapsed", ready: find("load"), targets: {
    result: { locator: find("result"), copy: true }, load: { locator: find("load"), owner: find("result") }
  } };
  const series = await collectReviewSeries(page, "state", "r2", [
    initial, { ...initial, id: "opened", label: "Opened", arrange: () => find("load").click(), ready: find("result") }
  ]);
  assert.equal(series.screenshots.length, 0);
  const [start, end] = series.readings;
  assert.equal(start.targets.result.status, "hidden");
  assert.equal(end.targets.result.status, "visible");
  assert.equal(end.targets.result.copy, "Ready");
  assert.equal(end.targets.load.status, "visible");
  assert.equal(end.targets.load.expanded, "true");
  assert.equal(end.targets.load.owned, false);
  console.log("Review series verified in Chromium.");
} finally {
  await browser.close();
}
