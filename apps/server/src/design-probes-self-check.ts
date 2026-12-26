import assert from "node:assert/strict";
import { chromium } from "@playwright/test";
import { designRuleSchema } from "../../shared/design-rules.js";
import { uiReviewEvidenceSchema } from "../../shared/ui-review.js";
import { evaluateCanonicalProbe } from "./ui-review.js";
import { createUiReviewCapture, createUiReviewProbes, type ProbeTargets } from "../../../plugins/bugspray/skills/review-ui-before-push/probes/bugspray-probes.mjs";

const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  page.setDefaultTimeout(1500);
  const find = (id: string) => page.locator("#" + id);
  async function check<P extends keyof ProbeTargets>(id: P, targets: ProbeTargets[P], expected: string) {
    const capture = createUiReviewCapture(page, "Review fixture", "detail");
    await createUiReviewProbes(capture, 80).run(id, targets);
    const rule = designRuleSchema.parse({ id: "layout/test", summary: "Check the fixture", priority: "P2",
      source: "layout.md", enforcement: "probe", probe: { id, steps: "Run the helper." } });
    assert.equal(rule.enforcement, "probe");
    const evidence = uiReviewEvidenceSchema.parse(await capture.evidence());
    const result = evaluateCanonicalProbe(rule, evidence);
    assert.equal(result.verdict, expected, id + " " + JSON.stringify(result));
    assert.equal(evaluateCanonicalProbe(rule, { ...evidence, observations: [] }).verdict, "unverified");
  }

  const panel = { tabs: find("tabs"), content: find("first") };
  await page.setContent('<div id="tabs" style="--acorn-space-md:1rem">Overview</div><div id="first">Description</div>');
  await check("tab-content-gap", panel, "fail");
  await panel.content.evaluate(el => el.style.marginTop = "1rem");
  await check("tab-content-gap", panel, "pass");
  await panel.tabs.evaluate(el => el.removeAttribute("style"));
  await check("tab-content-gap", panel, "unverified");

  const cards = page.locator("article");
  await page.setContent('<article style="border:1px solid silver;outline:2px solid blue">Focused</article><article hidden>Hidden</article>');
  await check("uniform-card-edges", { cards }, "pass");
  await check("uniform-card-edges", { cards: page.locator("[hidden]") }, "unverified");
  await check("uniform-card-edges", { cards: page.locator("aside") }, "unverified");
  for (const dir of ["ltr", "rtl"]) {
    await page.setContent(`<article>Plain</article><article dir="${dir}" style="border:1px solid silver;border-inline-start:3px solid blue">Trigger</article>`);
    await check("uniform-card-edges", { cards }, "fail");
  }

  for (const broken of [false, true]) {
    const verdict = broken ? "fail" : "pass";
    await page.setContent(`<label for="a">Origin</label><select id="a"></select>
      <span id="label">${broken ? "Origin" : "Destination"}</span><select aria-labelledby="label"></select>`);
    await check("select-visible-labels", { controls: page.locator("select") }, verdict);
    await page.setContent(`<input id="query" value="red"><button id="launch" onclick="panel.hidden=false">Open</button>
      <div id="list" style="overflow:auto;height:80px"><div style="height:500px"></div></div>
      <aside id="panel" hidden><button id="dismiss" onclick="panel.hidden=true;${broken ? "list.scrollTop=0" : ""}">Close</button></aside>`);
    await find("list").evaluate(el => el.scrollTop = 130);
    await check("return-preserves-context", { launcher: find("launch"), detail: find("panel"), dismiss: find("dismiss"),
      scroller: find("list"), signals: [find("query")] }, verdict);
    await page.setContent(`<section dir="rtl"><div>A</div><div style="margin-inline-start:${broken ? 4 : 0}px">Longer</div></section>`);
    await check("row-roles-aligned", { values: page.locator("div") }, verdict);
    await check("row-roles-aligned", { values: page.locator("div").first() }, "unverified");
    await page.setContent(`<input hidden id="field"><p hidden id="error">Required</p>
      <button id="submit" onclick="field.hidden=error.hidden=false;${broken ? "" : "field.focus()"}">Save</button>`);
    await check("invalid-field-revealed", { submit: find("submit"), field: find("field"), error: find("error") }, verdict);
    await check("dismissal-guards-draft", {
      field: find("draft"), close: find("dismiss"), confirmation: find("decision"),
      async reset() {
        await page.setContent(`<input id="draft" value="edited" onkeydown="if(event.key==='Escape')decision.hidden=false">
          <button id="dismiss" onclick="decision.hidden=${broken}">Close</button><p hidden id="decision">Discard?</p>`);
        await find("draft").focus();
      }
    }, verdict);
    await page.setContent(`<input id="search" value="red"><p id="empty">None</p><p id="item" hidden>Red</p>
      <button id="remove" onclick="this.remove();empty.hidden=true;item.hidden=false;${broken ? "search.value=''" : ""}">Clear</button>`);
    await check("remove-last-filter", { search: find("search"), remove: find("remove"), noMatches: find("empty"), record: find("item") }, verdict);
    await page.setContent(`<section id="host" style="height:192px;overflow:${broken ? "clip" : "auto"}">
      <button>First</button><div style="height:500px"></div><button>Last</button></section>`);
    await check("actions-reachable-short-host", { host: find("host"), controls: page.locator("button") }, verdict);
    await page.setContent(`<script>customElements.define("x-action", class extends HTMLElement {
        constructor() { super(); this.attachShadow({ mode: "open" }).innerHTML = "<button><slot></slot></button>"; } });</script>
      <section id="host" style="height:192px;overflow:${broken ? "clip" : "auto"}">
      <x-action><span>First</span></x-action><div style="height:500px"></div><x-action><span>Last</span></x-action></section>`);
    await check("actions-reachable-short-host", { host: find("host"), controls: page.locator("x-action button") }, verdict);
    await page.setContent(`<button id="save" onclick="this.disabled=${!broken};fetch('https://fixture.invalid/save').catch(()=>{})">Save</button>`);
    await check("pending-action-blocks-repeat", { control: find("save"), name: "Save", request: "**/save" }, verdict);
    await page.setContent(`<style>button:focus-visible {outline:${broken ? "none" : "2px solid blue"}}</style><button>Test</button>`);
    await check("focus-indicator-visible", { control: page.locator("button") }, verdict);
    await page.setContent('<style>button:focus-visible {outline:none;background:blue}</style><button>Custom focus</button>');
    await check("focus-indicator-visible", { control: page.locator("button") }, "unverified");
  }
  console.log("Design probes verified in Chromium.");
} finally {
  await browser.close();
}
