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
  await page.setContent(`
    <table id="reports"><thead><tr><th>Report</th><th hidden>Hidden</th><th>Created <span aria-hidden="true">↓</span></th></tr></thead>
      <tbody><tr><td>Private row</td><td>Today</td></tr></tbody></table>
    <div role="grid" id="other"><div role="row"><div role="columnheader">Other</div></div></div>
    <section id="chart"><h2>Pressure</h2><svg width="60" height="30"></svg><span>psi</span></section>`);
  const table = createUiReviewCapture(page, "Reports", "catalog");
  await page.evaluate(() => document.body.insertAdjacentHTML("beforeend",
    '<section id="drawer"><h2 id="title">New report</h2><button id="generate">Generate report</button></section><button id="outside">Create</button>'));
  const readAction = (id: string) => table.readPrimaryAction(find("drawer"), find("title"), find(id));
  assert.deepEqual(await readAction("generate"), { heading: "New report", label: "Generate report", accessibleName: "Generate report" });
  await assert.rejects(readAction("outside"), /inside this surface/);
  await find("generate").evaluate(node => node.setAttribute("aria-label", "Continue"));
  await assert.rejects(readAction("generate"), /accessible name/);
  await find("drawer").evaluate(node => node.remove());
  await find("outside").evaluate(node => node.remove());
  await table.readTableCopy("reports", "Saved reports", find("reports"));
  await table.readTableCopy("other", "Other grid", find("other"));
  assert.deepEqual(uiReviewEvidenceSchema.parse(await table.evidence()).text, [
    { id: "column-header", instance: "reports", location: "Saved reports", text: "Report | Created" },
    { id: "column-header", instance: "other", location: "Other grid", text: "Other" }
  ]);
  await assert.rejects(table.readTableCopy("empty", "Empty", find("chart")), /No visible column headers/);
  await assert.rejects(table.readTableCopy("many", "Many", page.locator("table, [role=grid]")), /one visible/);
  const chart = createUiReviewCapture(page, "Telemetry", "detail");
  await assert.rejects(chart.readChart("missing", "Missing", find("missing")), /visible panel/);
  await chart.readChart("pressure", "Pressure panel", find("chart"));
  await assert.rejects(chart.readChart("again", "Other chart", find("chart")), /separate capture/);
  const captured = uiReviewEvidenceSchema.parse(await chart.evidence());
  assert.deepEqual(captured.text, [{ id: "chart-context", instance: "pressure", location: "Pressure panel", text: "Pressure psi" }]);
  assert.equal(captured.images?.length, 1);
  assert.equal(captured.images?.[0].id, "chart-and-heading");
  assert.equal(captured.images?.[0].contentType, "image/png");

  async function check<P extends keyof ProbeTargets>(id: P, targets: ProbeTargets[P], expected: string) {
    const capture = createUiReviewCapture(page, "Review fixture", "detail");
    await createUiReviewProbes(capture, 80).run(id, targets);
    const rule = designRuleSchema.parse({ id: "layout/test", summary: "Check the fixture", priority: "P2",
      source: "layout.md", enforcement: "probe", probe: { id, steps: "Run the helper." } });
    assert.equal(rule.enforcement, "probe");
    const evidence = uiReviewEvidenceSchema.parse(await capture.evidence());
    const result = evaluateCanonicalProbe(rule, evidence);
    assert.equal(result.verdict, expected, id + " " + JSON.stringify(result));
    if (expected === "pass" && (id === "actions-reachable-short-host" || id === "focus-indicator-visible")) {
      assert.equal(result.helperVersion, 4);
      const old = id === "actions-reachable-short-host" ? 2 : 1;
      const incompatible = structuredClone(evidence);
      for (const item of incompatible.observations) item.probe!.version = old;
      const rejected = evaluateCanonicalProbe(rule, incompatible);
      assert.equal(rejected.verdict, "unverified");
      assert.match(JSON.stringify(rejected.evidence), new RegExp(`helper v${old} .*supported v4`));
    }
    assert.equal(evaluateCanonicalProbe(rule, { ...evidence, observations: [] }).verdict, "unverified");
  }

  const facts = { facts: find("facts"), name: "File information" };
  await page.setContent('<main>Document</main><aside id="facts" aria-label="File information">Size</aside>');
  await check("named-facts", facts, "pass");
  await check("named-facts", { ...facts, name: "Account" }, "fail");
  await page.locator("body").evaluate(body => body.insertAdjacentHTML("beforeend", "<main>Another</main>"));
  await check("named-facts", facts, "fail");
  await check("named-facts", { ...facts, facts: find("missing") }, "unverified");
  const section = { link: find("section"), heading: find("title"), content: find("destination") };
  for (const [activate, verdict] of [
    ["this.setAttribute('aria-current','page')", "pass"],
    ["this.setAttribute('aria-current','page');document.querySelector('h2').focus()", "pass"],
    ["this.setAttribute('aria-current','page');this.blur()", "fail"],
    ["this.setAttribute('aria-current','false')", "fail"]
  ] as const) {
    await page.setContent(`<a id="section" href="#destination" onclick="event.preventDefault();document.querySelector('section').hidden=false;${activate}">Events</a>
      <section hidden id="destination"><h2 id="title" tabindex="-1">Events</h2></section>`);
    await check("keyboard-section-navigation", section, verdict);
  }
  const originalSize = page.viewportSize();
  const settings = { field: find("field"), action: find("action") };
  for (const [desktop, phone, token, verdict] of [
    [8, 8, ".5rem", "pass"], [7, 8, "8px", "fail"], [8, 7, "8px", "fail"], [10, 10, "", "unverified"]
  ] as const) {
    await page.setContent(`<style>:root {--acorn-space-sm:${token}}body{display:flex;gap:${desktop}px}
      @media(max-width:480px){body{flex-direction:column;gap:${phone}px}}</style>
      <input id="field"><button disabled id="action">Reset</button>`);
    await check("settings-action-gap", settings, verdict);
    assert.deepEqual(page.viewportSize(), originalSize);
  }
  await check("settings-action-gap", { ...settings, field: find("missing") }, "unverified");

  const divider = { chat: find("chat"), artifact: find("sidebar") };
  await page.setContent('<main style="display:flex;height:300px;gap:1px"><div style="flex:1;display:flex"><section id="chat" style="flex:1"></section></div><aside id="sidebar" style="width:45%"></aside></main>');
  await check("artifact-divider", divider, "pass");
  await divider.artifact.evaluate(node => node.style.width = "75%");
  await divider.chat.evaluate(node => node.parentElement!.style.cssText += ";padding:8px;border:1px solid;border-radius:8px");
  await check("artifact-divider", divider, "fail");
  await divider.chat.evaluate(node => node.parentElement!.style.cssText = "flex:1;display:flex");
  await check("artifact-divider", divider, "pass");

  const transcript = { artifact: find("thread"), messages: [{ title: "Jo", date: "Today", description: "Ready?" }, { title: "Sam", description: "Yes" }] };
  await page.setContent('<ol id="thread"><li><strong>Jo</strong><div>Today</div><div>Ready?</div></li><li><acorn-heading><h3>Sam</h3></acorn-heading><acorn-text>Yes</acorn-text></li></ol>');
  await check("artifact-transcript", transcript, "fail");
  await transcript.artifact.locator("li").first().evaluate(el => el.innerHTML = '<acorn-heading><h3>Jo</h3></acorn-heading><acorn-text tone="secondary">Today</acorn-text><acorn-text>Ready?</acorn-text>');
  await check("artifact-transcript", transcript, "pass");
  const cited = transcript.artifact.locator("li").first();
  await cited.evaluate(row => row.insertAdjacentHTML("afterbegin",
    '<acorn-source-citation><div hidden><acorn-heading><h3>Report</h3></acorn-heading></div></acorn-source-citation>'));
  await check("artifact-transcript", transcript, "pass");
  await cited.evaluate(row => {
    row.querySelector("[hidden]")!.removeAttribute("hidden");
    row.querySelector("h3")!.textContent = "Jo";
    row.querySelector(":scope > acorn-heading")!.setAttribute("hidden", "");
  });
  await check("artifact-transcript", transcript, "fail");
  await cited.evaluate(row => {
    row.querySelector("acorn-source-citation")!.remove();
    row.querySelector(":scope > acorn-heading")!.removeAttribute("hidden");
  });
  const headline = cited.locator("h3");
  await headline.evaluate(h => h.innerHTML = '<a href="/article">Jo<span data-acorn-web-source-external style="display:block;width:16px;height:16px"></span></a>');
  await check("artifact-transcript", transcript, "fail");
  await headline.locator("span").evaluate(icon => icon.style.display = "inline-block");
  await check("artifact-transcript", transcript, "pass");
  await cited.evaluate(row => row.insertAdjacentHTML("afterbegin", '<acorn-source-citation><a href="/article">Publisher</a></acorn-source-citation>'));
  await check("artifact-transcript", transcript, "fail");
  await cited.locator("acorn-source-citation").evaluate(el => el.remove());
  await cited.evaluate(row => {
    row.setAttribute("data-news-extra", "");
    row.tabIndex = -1;
    row.style.outline = "2px solid blue";
    row.focus();
  });
  await check("artifact-transcript", transcript, "fail");
  await cited.evaluate(row => { row.style.outline = "none"; row.style.backgroundColor = "#eee"; });
  await check("artifact-transcript", transcript, "pass");
  await cited.evaluate(row => { row.blur(); row.removeAttribute("style"); row.removeAttribute("tabindex"); row.removeAttribute("data-news-extra"); });
  await headline.evaluate(h => h.textContent = "Jo");
  const plain = transcript.artifact.locator("li").last();
  await plain.evaluate(row => row.insertAdjacentHTML("beforeend", "<footer><p>Thread replies are unavailable.</p></footer>"));
  await check("artifact-transcript", transcript, "fail");
  await plain.locator("footer").evaluate(footer => footer.remove());
  const rich = { ...transcript, messages: [{ ...transcript.messages[0]!, reactions: [{ name: "Seen", emoji: "👀", count: 2 }],
    attachments: [{ name: "Quote.pdf" }], replies: [{ title: "Kim", description: "Sent" }] }, transcript.messages[1]!] };
  await check("artifact-transcript", rich, "fail");
  await transcript.artifact.locator("li").first().evaluate(el => el.insertAdjacentHTML("beforeend",
    '<acorn-badge aria-label="Seen: 2">👀 2</acorn-badge><acorn-file-thumbnail presentation="compact">Quote.pdf</acorn-file-thumbnail>' +
    '<button aria-controls="reply" aria-expanded="false">View 1 reply</button><div hidden id="reply"></div>'));
  // A filename and an accessible reaction label alone can hide a stretched file or illegible count.
  await page.addStyleTag({ content: "acorn-file-thumbnail {display:block;width:640px} acorn-badge {display:inline-flex}" });
  await check("artifact-transcript", rich, "fail");
  await page.addStyleTag({ content: "acorn-file-thumbnail {width:17rem}" });
  await check("artifact-transcript", rich, "fail");
  await page.locator("acorn-badge").evaluate(badge => {
    badge.innerHTML = '<span style="font-size:16px">👀</span><span style="font-size:12px">2</span>';
    badge.setAttribute("style", "border-radius:999px;align-items:center;gap:4px;padding:2px 8px");
  });
  await check("artifact-transcript", rich, "fail");
  const disclosure = transcript.artifact.locator('button[aria-controls="reply"]');
  await disclosure.evaluate(button => {
    button.innerHTML = '<acorn-avatar>Kim</acorn-avatar><span>1 reply</span>';
    button.setAttribute("aria-label", "Open thread with 1 reply");
    const root = document.createElement("section");
    document.body.insertBefore(root,document.querySelector("ol"));
    root.appendChild(document.querySelector("ol")!);
    root.appendChild(document.querySelector("#reply")!);
    root.id = "history";
  });
  rich.artifact = find("history");
  // Document previews can have their own disclosure before the message footer.
  await disclosure.evaluate(button => {
    const footer = document.createElement("footer");
    button.replaceWith(footer);
    footer.appendChild(button);
    footer.insertAdjacentHTML("beforebegin", '<button aria-controls="columns" aria-expanded="false">Show columns</button><div hidden id="columns"></div>');
  });
  await check("artifact-transcript", rich, "pass");
  await disclosure.evaluate(el => el.setAttribute("aria-expanded", "true"));
  await check("artifact-transcript", rich, "fail");
  await page.locator("#reply").evaluate(el => {
    el.removeAttribute("hidden");
    el.innerHTML = '<button aria-label="Close thread">Close</button><div data-acorn-slack-thread-messages><article><acorn-heading><h3>Kim</h3></acorn-heading><acorn-text>Sent</acorn-text></article></div>';
  });
  await check("artifact-transcript", rich, "fail");
  await page.locator("#reply").evaluate(el => {
    const parent = document.createElement("article");
    for (const child of Array.from(document.querySelectorAll("li:first-child > :not(footer)"))) parent.appendChild(child.cloneNode(true));
    el.insertBefore(parent,el.firstChild);
  });
  await check("artifact-transcript", rich, "pass");
  const selected = page.locator("#history li").first();
  await selected.evaluate(el => (el as HTMLElement).style.backgroundColor = "#f8f9fa");
  await check("artifact-transcript", rich, "fail");
  await selected.evaluate(el => (el as HTMLElement).style.backgroundColor = "");
  const photo = { ...rich, messages: [rich.messages[0]!, { ...transcript.messages[1]!,
    attachments: [{name:"Coast.jpg", mimeType:"image/jpeg"}, {name:"Map.pdf", mimeType:"application/pdf"}] }] };
  await plain.evaluate(el => el.insertAdjacentHTML("beforeend",
    '<div><div data-email-file style="width:17rem"><acorn-file-thumbnail presentation="compact">Coast.jpg</acorn-file-thumbnail><button aria-expanded="false">Preview</button></div></div>' +
    '<div><div data-email-file style="width:17rem"><acorn-file-thumbnail presentation="compact">Map.pdf</acorn-file-thumbnail><button aria-expanded="false">Preview</button></div></div>'));
  await check("artifact-transcript", photo, "fail");
  await plain.locator("button").first().evaluate(button => {
    button.setAttribute("aria-expanded", "true");
    button.parentElement!.insertAdjacentHTML("afterend", '<div data-email-preview><div data-document-image><img width="20" height="20" alt="Coast" src="data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs="></div></div>');
  });
  await check("artifact-transcript", photo, "pass");
  await plain.locator("button").last().evaluate(button => button.setAttribute("aria-expanded","true"));
  await check("artifact-transcript", photo, "fail");
  await plain.evaluate(el => el.querySelectorAll("div").forEach(div => div.remove()));
  // A fixed-height document host left hundreds of pixels between a photo and its reactions.
  await page.locator("#reply > article").evaluate(parent => parent.insertAdjacentHTML("beforeend",
    '<div data-email-preview style="height:560px"><div data-document-image><img style="display:block;width:240px;height:160px" alt="Photo"></div></div>'));
  await check("artifact-transcript", rich, "fail");
  await page.locator("[data-email-preview]").evaluate(preview => (preview as HTMLElement).style.height = "auto");
  await check("artifact-transcript", rich, "pass");
  await page.locator("[data-acorn-slack-thread-messages]").evaluate(list => (list as HTMLElement).style.height = "1600px");
  await check("artifact-transcript", rich, "fail");
  await page.addStyleTag({content:"#reply{max-height:60vh;overflow-y:auto}"});
  await check("artifact-transcript", rich, "pass");
  await disclosure.locator("span").evaluate(el => { el.textContent = "2 replies"; });
  await check("artifact-transcript", rich, "fail");

  const email = { thread: find("email") };
  await page.setContent('<section id="email"><button data-email-toggle><span>Alex</span><span>Today</span></button><div data-email-files><acorn-file-thumbnail>Terms.pdf</acorn-file-thumbnail><acorn-document-reader><p data-document-identity hidden>Terms.pdf</p></acorn-document-reader></div></section>');
  await check("email-thread", email, "fail");
  await email.thread.locator("span").last().evaluate(el => el.style.color = "#666");
  await check("email-thread", email, "pass");
  await email.thread.locator("p").evaluate(el => el.removeAttribute("hidden"));
  await check("email-thread", email, "fail");
  await email.thread.locator("p").evaluate(el => el.remove());
  await check("email-thread", email, "pass");

  await email.thread.evaluate(el => el.insertAdjacentHTML("beforeend", '<button data-acorn-popover-trigger style="display:flex;width:120px"><span style="min-width:0">procurement@department.example</span><svg width="12" height="12"></svg></button>'));
  await check("email-thread", email, "fail");
  await email.thread.locator("svg").evaluate(el => el.setAttribute("style", "flex:none"));
  await check("email-thread", email, "pass");

  await email.thread.evaluate(el => el.insertAdjacentHTML("afterbegin", "<header><button>Expand all</button></header>"));
  await check("email-thread", email, "fail");
  await email.thread.locator("header button").evaluate(el => el.textContent = "Reply");
  await check("email-thread", email, "pass");

  await email.thread.evaluate(el => el.insertAdjacentHTML("beforeend", '<div data-email-file><acorn-file-thumbnail presentation="list">Renewal.pdf</acorn-file-thumbnail></div>'));
  await check("email-thread", email, "fail");
  await email.thread.locator("[data-email-file] acorn-file-thumbnail").evaluate(el => el.setAttribute("presentation", "compact"));
  await check("email-thread", email, "pass");

  const trend = find("trend");
  const line = '<acorn-chart inert></acorn-chart>';
  const plainTrend = '<span id="trend" aria-label="Rising" style="display:inline-block;width:44px;height:14px;pointer-events:none">' + line + '</span>';
  for (const invalid of ['<button>' + plainTrend + '</button>', plainTrend.replace(line, '84' + line),
    plainTrend.replace(line, '<svg></svg>' + line), plainTrend.replace(" inert", ""), plainTrend.replace("44px", "112px")]) {
    await page.setContent(invalid);
    await check("inline-sparkline", { trend }, "fail");
  }
  await page.setContent('<main tabindex="-1">Orders ' + plainTrend + " rose.</main>");
  await check("inline-sparkline", { trend }, "pass");
  const reader = find("readerFixture");
  await page.setContent('<section id="readerFixture" style="width:140px"><h3>Policy</h3><pre hidden></pre><pre>A long passage about the delivery period</pre></section>');
  await check("citation-reader", { reader }, "fail");
  await reader.locator("pre:visible").evaluate(node => { node.style.whiteSpace = "pre-wrap"; });
  await check("citation-reader", { reader }, "pass");
  await reader.evaluate(node => node.insertAdjacentHTML("beforeend", "<b>Policy</b>"));
  await check("citation-reader", { reader }, "fail");

  const citations = page.locator(".source");
  const source = (tag: string) => `<span class="source"><${tag} data-acorn-source-trigger><span data-acorn-resource-reference-label>Guide</span></${tag}></span>`;
  await page.setContent(`<style>p{font:16px/24px sans-serif}button{font:inherit;padding:0;border:0}</style><p>See ${source("a")} and ${source("button")}.</p>`);
  await check("inline-citation", { citations }, "pass");
  await check("inline-citation", { citations: page.locator(".missing") }, "unverified");
  for (const badStyle of ["font-size:12px", "padding-inline:6px", "vertical-align:6px"]) {
    await page.locator("button").evaluate((button, style) => { button.style.cssText = style; }, badStyle);
    await check("inline-citation", { citations }, "fail");
  }

  await page.setContent('<p>See <span class="source"><a data-acorn-source-trigger><span data-acorn-resource-reference-label>Guide</span></a><span data-acorn-source-name>Guide</span><span data-acorn-source-title>Guide</span></span></p>');
  await check("inline-citation", { citations }, "fail");
  await page.locator("[data-acorn-source-title]").evaluate(node => node.setAttribute("hidden", ""));
  await check("inline-citation", { citations }, "pass");

  const expectedFile = { citations, fileTypes: ["pdf"] };
  await page.setContent('<p>See ' + source("a") + '</p>');
  await check("inline-citation", expectedFile, "fail");
  await citations.evaluate(host => {
    const icon = '<acorn-file-type type="pdf" style="display:inline-block;width:14px;height:14px"></acorn-file-type>';
    host.querySelector("a")!.insertAdjacentHTML("afterbegin", icon);
    host.insertAdjacentHTML("beforeend", '<span hidden data-acorn-source-header>' + icon + '</span>');
  });
  await check("inline-citation", expectedFile, "pass");
  await citations.locator("[data-acorn-source-header] acorn-file-type").evaluate(el => el.setAttribute("type", "csv"));
  await check("inline-citation", expectedFile, "fail");

  const controls = { artifact: find("artifact"), expand: find("expand") };
  const inline = { ...controls, placement: "inline" as const, download: find("download") };
  await page.setContent('<article id="artifact"><button id="expand">Expand</button></article>');
  await check("artifact-controls", inline, "fail");
  await check("artifact-controls", { ...controls, placement: "sidebar" }, "fail");
  await page.mouse.move(0, 0);
  await page.setContent('<style>button{border:0;background:transparent}article:not(:hover) button{opacity:0}</style><article id="artifact"><button id="expand">Expand</button><button id="download">Download</button></article>');
  await check("artifact-controls", inline, "pass");
  await page.mouse.move(0, 0);
  await controls.artifact.evaluate(el => el.insertAdjacentHTML("beforeend", '<acorn-workbook-reader style="display:block;height:80px"></acorn-workbook-reader>'));
  await check("artifact-controls", inline, "fail");
  await page.mouse.move(0, 0);
  await controls.artifact.locator("acorn-workbook-reader").evaluate(el => { el.style.marginTop = "8px"; });
  await check("artifact-controls", inline, "pass");
  await page.mouse.move(0, 0);
  await controls.artifact.locator("acorn-workbook-reader").evaluate(el => el.remove());
  await find("artifact").evaluate(root => {
    root.style.position = "relative";
    root.insertAdjacentHTML("beforeend", '<div id="cover" style="position:absolute;inset:0"></div>');
  });
  await check("artifact-controls", inline, "fail");
  await find("cover").evaluate(el => el.remove());
  await page.mouse.move(0, 0);
  await find("artifact").evaluate(root => {
    root.insertAdjacentHTML("beforeend", '<span data-acorn-python-metadata style="position:absolute;left:0;top:0;pointer-events:none">25 rows</span>');
  });
  await check("artifact-controls", inline, "fail");
  await page.mouse.move(0, 0);
  await find("artifact").locator("[data-acorn-python-metadata]").evaluate(el => el.style.left = "220px");
  await check("artifact-controls", inline, "pass");
  await page.mouse.move(0, 0);
  await find("artifact").locator("[data-acorn-python-metadata]").evaluate(el => {
    el.innerHTML = "<span>50 rows</span><br><span>2.10 s</span>";
  });
  await check("artifact-controls", inline, "fail");
  await page.mouse.move(0, 0);
  await find("artifact").locator("[data-acorn-python-metadata]").evaluate(el => el.remove());
  await find("artifact").evaluate(el => el.insertAdjacentHTML("beforeend",
    '<div data-acorn-podcast-voices><div style="display:flex;gap:140px"><button role="combobox" style="width:120px">Ara</button><button aria-label="Preview Nora voice">Play</button></div></div>'));
  await check("artifact-controls", inline, "fail");
  const row = page.locator("[data-acorn-podcast-voices] > div");
  await row.evaluate(el => { el.style.gap = "4px"; });
  await page.mouse.move(0, 0);
  await check("artifact-controls", inline, "pass");
  await row.locator("[role=combobox]").evaluate(el => { el.style.width = "10px"; });
  await page.mouse.move(0, 0);
  await check("artifact-controls", inline, "fail");
  await row.evaluate(el => el.parentElement!.remove());
  await page.mouse.move(0, 0);
  await find("download").evaluate(el => { el.setAttribute("disabled", ""); el.style.border = "1px solid gray"; });
  await check("artifact-controls", inline, "fail");
  await find("download").evaluate(el => { el.style.border = "1px solid transparent"; });
  await check("artifact-controls", inline, "pass");
  await page.mouse.move(0, 0);
  await find("download").evaluate(el => el.style.float = "right");
  await check("artifact-controls", inline, "fail");
  await page.mouse.move(0, 0);
  await find("download").evaluate(el => { el.style.float = ""; el.style.display = "block"; });
  await check("artifact-controls", inline, "fail");
  await page.setContent('<article id="artifact"><button style="border:0" id="expand"><span data-acorn-icon="layout-sidebar-right-expand">Expand</span></button></article>');
  await check("artifact-controls", { ...controls, placement: "sidebar" }, "pass");
  await check("artifact-controls", { ...controls, placement: "expanded" }, "fail");
  await find("artifact").evaluate(el => el.insertAdjacentHTML("beforeend",
    '<acorn-table-reader><button aria-label="Show all columns for Votes">Show all columns</button><acorn-table></acorn-table></acorn-table-reader>'));
  await check("artifact-controls", { ...controls, placement: "sidebar" }, "fail");
  await page.locator("acorn-table-reader button").evaluate(el => el.setAttribute("hidden", ""));
  await check("artifact-controls", { ...controls, placement: "sidebar" }, "pass");

  // A workbook must scroll inside the artifact, even when its own content fits its oversized host.
  const sidebar = { ...controls, placement: "sidebar" as const };
  await controls.artifact.evaluate(root => {
    root.style.cssText = "display:block;width:320px";
    root.insertAdjacentHTML("beforeend", '<acorn-workbook-reader style="display:block;width:640px;height:80px"></acorn-workbook-reader>');
  });
  await check("artifact-controls", sidebar, "fail");
  const workbookHost = controls.artifact.locator("acorn-workbook-reader");
  await workbookHost.evaluate(el => {
    el.style.width = "100%";
    el.innerHTML = "<button>Show all columns</button>";
  });
  await check("artifact-controls", sidebar, "fail");
  await workbookHost.evaluate(el => { el.innerHTML = '<div style="overflow:auto"><table style="width:640px"><tr><td>Forecast</td></tr></table></div>'; });
  await check("artifact-controls", sidebar, "pass");

  await workbookHost.evaluate(el => {
    el.innerHTML = '<div data-acorn-workbook data-interactive style="display:flex"><div data-acorn-tabs-list>Sheet 1</div></div>';
  });
  await check("artifact-controls", sidebar, "fail");
  await workbookHost.locator("[data-acorn-tabs-list]").evaluate(el => (el as HTMLElement).style.margin = "8px");
  await check("artifact-controls", sidebar, "pass");

  await workbookHost.evaluate(el => {
    el.innerHTML = '<div data-acorn-workbook-editor><input aria-label="Formula bar" value="EastWest"></div>' +
      '<div data-acorn-workbook-cell><span data-acorn-workbook-cell-text>East\nWest</span>' +
      '<div data-acorn-cell-entry><input value="EastWest"></div></div>';
  });
  await check("artifact-controls", sidebar, "fail");
  await workbookHost.evaluate(el => {
    for (const input of Array.from(el.querySelectorAll("input"))) {
      const field = document.createElement("textarea");
      field.value = "East\nWest";
      field.style.height = "18px";
      input.replaceWith(field);
    }
  });
  await check("artifact-controls", sidebar, "pass");

  await workbookHost.evaluate(el => {
    el.innerHTML = '<div data-acorn-workbook-format style="height:48px;overflow:auto"><div style="height:80px">Colors</div>' +
      '<footer><button>Apply</button></footer></div>';
  });
  await check("artifact-controls", sidebar, "fail");
  await workbookHost.locator("footer").evaluate(el => { el.style.cssText = "position:sticky;bottom:0"; });
  await check("artifact-controls", sidebar, "pass");
  const swatch = workbookHost.locator("[data-acorn-workbook-format]");
  await swatch.evaluate(el => el.insertAdjacentHTML("afterbegin",
    '<button data-acorn-color-choice aria-pressed="true" style="box-shadow:inset 0 0 0 2px blue">Blue</button>'));
  await check("artifact-controls", sidebar, "fail");
  await swatch.locator("[data-acorn-color-choice]").evaluate(el => { el.style.boxShadow = "none"; });
  await check("artifact-controls", sidebar, "pass");

  await workbookHost.evaluate(el => {
    el.innerHTML = '<div data-acorn-workbook data-interactive style="display:flex;padding:8px;gap:8px">' +
      '<div data-acorn-tabs-list>Sheet 1</div><div data-acorn-workbook-summary>Count 4 · Sum 42</div></div>';
  });
  const summary = workbookHost.locator("[data-acorn-workbook-summary]");
  await check("artifact-controls", sidebar, "fail");
  await summary.evaluate(el => { el.textContent = "Sum 42"; });
  await check("artifact-controls", sidebar, "pass");
  await summary.evaluate(el => { el.style.transform = "translateY(24px)"; });
  await check("artifact-controls", sidebar, "fail");
  await summary.evaluate(el => {
    el.style.transform = "";
    el.insertAdjacentHTML("beforeend", '<button aria-label="Copy selection"></button>');
  });
  await check("artifact-controls", sidebar, "fail");
  const expansion = { opener: find("expand"), surface: find("surface") };
  await page.setContent('<button id="expand" hidden onclick="this.nextElementSibling.hidden=false">Expand</button><div id="surface" hidden style="position:fixed;inset:0"></div>');
  await check("artifact-expansion", expansion, "fail");
  await expansion.opener.evaluate(button => button.removeAttribute("hidden"));
  await check("artifact-expansion", expansion, "pass");
  await expansion.surface.evaluate(el => {
    el.setAttribute("hidden", "");
    el.innerHTML = '<div slot="header"><acorn-heading><h3><span data-acorn-heading-icon>▶</span>Delivery</h3></acorn-heading></div>';
  });
  await check("artifact-expansion", expansion, "fail");
  await expansion.surface.evaluate(el => {
    el.setAttribute("hidden", "");
    el.querySelector("h3")!.innerHTML = '<span data-acorn-heading-icon>▶</span><span style="margin-inline-start:8px">Delivery</span>';
  });
  await check("artifact-expansion", expansion, "pass");
  await expansion.surface.evaluate(el => {
    el.setAttribute("hidden", "");
    el.innerHTML = '<div slot="header"><acorn-heading>Delivery</acorn-heading></div><article data-media-kind="motion_html_canvas"><div data-acorn-media-info><h3>Delivery</h3></div></article>';
  });
  await check("artifact-expansion", expansion, "fail");
  await expansion.surface.evaluate(el => {
    el.setAttribute("hidden", "");
    el.innerHTML = '<div data-motion-player style="height:200px"><iframe style="height:80px;display:block"></iframe></div><div data-acorn-media-motion-controls><input type="range"></div>';
  });
  await check("artifact-expansion", expansion, "fail");
  await expansion.surface.evaluate(el => {
    el.setAttribute("hidden", "");
    el.querySelector("iframe")!.style.height = "180px";
  });
  await check("artifact-expansion", expansion, "pass");
  await expansion.surface.evaluate(el => {
    el.setAttribute("hidden", "");
    el.innerHTML = '<h2 data-acorn-dialog-title>Quiz</h2><div data-acorn-prepared-card-header><acorn-heading>Quiz</acorn-heading></div>';
  });
  await check("artifact-expansion", expansion, "fail");
  await expansion.surface.locator("acorn-heading").evaluate(el => el.setAttribute("hidden", ""));
  await expansion.surface.evaluate(el => el.setAttribute("hidden", ""));
  await check("artifact-expansion", expansion, "pass");
  for (const heading of ["Python completed", "Output"]) {
    await expansion.surface.evaluate((root, label) => {
      root.setAttribute("hidden", "");
      root.innerHTML = `<h2 data-acorn-dialog-title>Python completed</h2>
        <div data-acorn-dialog-body><acorn-surface-header><div slot="heading"><acorn-heading><h2>${label}</h2></acorn-heading></div></acorn-surface-header></div>`;
    }, heading);
    await check("artifact-expansion", expansion, heading === "Output" ? "pass" : "fail");
  }
  await expansion.surface.evaluate(root => {
    root.setAttribute("hidden", "");
    root.innerHTML = '<div data-acorn-structured-block><div data-acorn-structured-display><div data-acorn-structured-chart-frame data-presentation="sparkline"><acorn-chart style="display:block;width:120px"></acorn-chart></div></div></div>';
    root.querySelector("acorn-chart")!.attachShadow({ mode: "open" }).innerHTML = '<svg width="100%"><path data-chart-line stroke="black" d="M1 20 L100 10"/></svg>';
  });
  await check("artifact-expansion", expansion, "fail");
  const expandedTrend = expansion.surface.locator("acorn-chart");
  await expandedTrend.evaluate(el => el.style.width = "100%");
  await expansion.surface.evaluate(el => el.setAttribute("hidden", ""));
  await check("artifact-expansion", expansion, "pass");
  await expandedTrend.locator("path").evaluate(path => path.remove());
  await expansion.surface.evaluate(el => el.setAttribute("hidden", ""));
  await check("artifact-expansion", expansion, "fail");
  await expansion.surface.evaluate(el => {
    el.setAttribute("hidden", "");
    el.innerHTML = '<h2 data-acorn-dialog-title>Brief.pdf</h2><p data-document-identity>Brief.pdf</p>';
  });
  await check("artifact-expansion", expansion, "fail");
  await expansion.surface.evaluate(el => {
    el.setAttribute("hidden", "");
    el.querySelector("p")!.textContent = "Appendix.pdf";
  });
  await check("artifact-expansion", expansion, "pass");
  for (const label of ["Renewals", "Transcript"]) {
    await expansion.surface.evaluate((el, title) => {
      el.setAttribute("hidden", "");
      el.innerHTML = '<h2 data-acorn-dialog-title>Renewals</h2><article data-media-kind="podcast_episode"><acorn-surface-header><acorn-heading><h3></h3></acorn-heading></acorn-surface-header></article>';
      el.querySelector("h3")!.textContent = title;
    }, label);
    await check("artifact-expansion", expansion, label === "Renewals" ? "fail" : "pass");
  }
  // A section jump must scroll only the report, keeping its fullscreen shell in the viewport.
  for (const offset of [60, 0]) {
    await page.setContent(`<button id="expand" onclick="this.nextElementSibling.hidden=false">Expand</button>
      <section id="surface" hidden style="position:fixed;inset:0">
        <button id="contents" onclick="this.nextElementSibling.hidden=false">Contents</button>
        <button hidden id="section" onclick="this.parentElement.style.transform='translateY(-${offset}px)'">Results</button>
      </section>`);
    await check("artifact-expansion", { ...expansion, navigation: { trigger: find("contents"), destination: find("section") } }, offset ? "fail" : "pass");
  }
  for (const width of [980, 1050]) {
    await page.setContent(`<div id="split" style="width:1401px"><button id="expand" onclick="this.nextElementSibling.style.width='${width}px'">Expand</button><div id="surface" style="height:100px;width:640px"></div></div>`);
    await check("artifact-expansion", { ...expansion, split: find("split") }, width === 980 ? "fail" : "pass");
  }

  const timeline = find("timeline");
  const events = [{ title: "Call", status: null, icon: "phone" }];
  await page.setContent(`<ol id="timeline"><li data-acorn-milestone-row><span data-acorn-milestone-marker>
    <svg data-acorn-icon="phone"></svg></span><h3>Call</h3><span data-acorn-milestone-state>Completed</span></li></ol>`);
  await check("timeline-events", { timeline, events }, "fail");
  await timeline.locator("[data-acorn-milestone-state]").evaluate(el => el.textContent = "");
  await check("timeline-events", { timeline, events }, "pass");
  const completed = [{ ...events[0]!, status: "completed" }];
  const status = timeline.locator("[data-acorn-milestone-state]");
  await status.evaluate(el => el.innerHTML = '<span style="color:green">Completed</span>');
  await check("timeline-events", { timeline, events: completed }, "fail");
  await status.evaluate(el => el.textContent = "Completed");
  await check("timeline-events", { timeline, events: completed }, "pass");
  await status.evaluate(el => el.textContent = "");
  await timeline.locator("svg").evaluate(el => el.remove());
  await check("timeline-events", { timeline, events }, "fail");

  const panel = { tabs: find("tabs"), content: find("first") };
  await page.setContent('<div id="tabs" style="--acorn-space-md:1rem">Overview</div><div id="first">Description</div>');
  await check("tab-content-gap", panel, "fail");
  await panel.content.evaluate(el => el.style.marginTop = "1rem");
  await check("tab-content-gap", panel, "pass");
  await panel.tabs.evaluate(el => el.removeAttribute("style"));
  await check("tab-content-gap", panel, "unverified");

  const header = { title: find("title"), content: find("body") };
  await page.setContent('<article style="width:180px;padding:16px"><h3 id="title">Alpine collection design review</h3><div id="body">When</div></article>');
  await check("card-title-layout", header, "pass");
  await header.title.evaluate(el => el.style.paddingInlineStart = "16px");
  await check("card-title-layout", header, "fail");
  await header.title.evaluate(el => el.style.cssText = "overflow:hidden;text-overflow:ellipsis;white-space:nowrap");
  await check("card-title-layout", header, "fail");
  await header.title.evaluate(el => el.style.cssText = "display:none");
  await check("card-title-layout", header, "unverified");

  const structured = { artifact: find("structured"), shape: "document" as const };
  await page.setContent('<article id="structured"><div role="status" aria-label="Loading draft" data-acorn-artifact-loading="document"><acorn-skeleton aria-hidden="true" style="display:block;height:12px"></acorn-skeleton></div></article>');
  await check("structured-loading", structured, "pass");
  await check("structured-loading", { ...structured, shape: "list" }, "fail");
  await structured.artifact.evaluate(el => el.insertAdjacentHTML("beforeend", "<acorn-empty-state>No data</acorn-empty-state>"));
  await check("structured-loading", structured, "fail");
  await structured.artifact.evaluate(el => el.setAttribute("hidden", ""));
  await check("structured-loading", structured, "unverified");

  await page.setContent('<article id="artifact"><p id="current">Current data</p></article>');
  const retained = { artifact: find("artifact"), content: find("current") };
  await check("artifact-refresh", { ...retained, refresh: async () => { await retained.artifact.evaluate(el => el.setAttribute("aria-busy", "true")); } }, "pass");
  await check("artifact-refresh", { ...retained, refresh: async () => { await retained.content.evaluate(el => el.replaceWith(el.cloneNode(true))); } }, "fail");
  await check("artifact-refresh", { ...retained, content: find("missing"), refresh: async () => {} }, "unverified");

  await page.setContent('<article id="draft"><acorn-button><button id="save">Save</button></acorn-button><acorn-button><button id="create">Create</button></acorn-button></article>');
  const actionButton = { artifact: find("draft"), control: find("save") };
  const startAction = (id: string) => find(id).evaluate(el => {
    el.parentElement!.setAttribute("data-acorn-button-loading", "");
    el.setAttribute("aria-busy", "true");
    el.setAttribute("aria-disabled", "true");
  });
  await check("artifact-action", { ...actionButton, run: () => startAction("save") }, "pass");
  await check("artifact-action", { ...actionButton, control: find("create"), run: () => startAction("create") }, "fail");
  await check("artifact-action", { ...actionButton, control: find("missing"), run: async () => {} }, "unverified");

  await page.setContent('<article id="query"><h2>Orders</h2><table><thead><tr><th style="text-align:left"><button style="border:none;padding:0">Date</button></th></tr></thead><tbody><tr><td>2026-01-01</td></tr></tbody></table></article>');
  const gaps = { container: find("query"), block: page.locator("h2"), next: page.locator("table") };
  await gaps.container.evaluate(el => el.style.paddingTop = "20px");
  await gaps.block.evaluate(el => el.style.margin = "0 0 16px");
  await check("balanced-block-spacing", gaps, "fail");
  await gaps.block.evaluate(el => el.style.marginBottom = "20px");
  await check("balanced-block-spacing", gaps, "pass");
  await gaps.block.evaluate(el => el.style.marginBottom = "28px");
  await check("balanced-block-spacing", gaps, "fail");
  await gaps.block.evaluate(el => el.setAttribute("hidden", ""));
  await check("balanced-block-spacing", gaps, "unverified");
  await gaps.block.evaluate(el => el.removeAttribute("hidden"));
  const queryPanel = { artifact: find("query"), columns: 1 };
  await check("query-table", queryPanel, "pass");
  await check("query-table", { ...queryPanel, columns: 2 }, "fail");
  await page.locator("th button").evaluate(el => { el.style.paddingLeft = "12px"; });
  await check("query-table", queryPanel, "fail");
  await page.locator("th button").evaluate(el => { el.style.paddingLeft = "0"; });
  await find("query").evaluate(el => el.insertAdjacentHTML("afterbegin", "<acorn-query-reader><button>View SQL</button></acorn-query-reader>"));
  await check("query-table", queryPanel, "fail");
  await page.locator("acorn-query-reader").evaluate(el => el.remove());
  await find("query").evaluate(el => el.insertAdjacentHTML("afterbegin", "<h3>Orders</h3>"));
  await check("query-table", queryPanel, "fail");

  await page.setContent('<article id="failed"></article>');
  const fileReader = { artifact: find("failed"), state: "loading" as const };
  await fileReader.artifact.evaluate(el => {
    el.innerHTML = '<div data-document-reader data-state="loading"><div role="status"><acorn-loading-indicator style="display:inline-block;width:16px;height:16px"></acorn-loading-indicator><h3>Loading document</h3></div></div>';
  });
  await check("saved-file", fileReader, "fail");
  await fileReader.artifact.locator("h3").evaluate(el => el.replaceWith("Loading document"));
  await check("saved-file", fileReader, "pass");
  await fileReader.artifact.evaluate(el => {
    el.innerHTML = '<div data-document-reader data-state="error"><acorn-inline-alert style="display:block"><h3>Unable to preview file</h3>Read failed<acorn-button><button>Try again</button></acorn-button></acorn-inline-alert></div>';
  });
  await check("saved-file", { ...fileReader, state: "error" }, "fail");
  await fileReader.artifact.evaluate(el => {
    el.querySelector("h3")!.remove();
    el.querySelector("acorn-inline-alert")!.setAttribute("actions-layout", "inline");
    el.querySelector("acorn-button")!.setAttribute("variant", "secondary");
  });
  await check("saved-file", { ...fileReader, state: "error" }, "pass");
  await fileReader.artifact.evaluate(el => {
    el.setAttribute("data-acorn-chat-inline-media", "");
    el.innerHTML = '<button style="float:right;border:0" aria-label="Download file">Download</button><div data-document-reader data-state="ready"><span data-document-identity>Notes.csv</span><button>Show all columns</button></div>';
  });
  const readyFile = { ...fileReader, state: "ready" as const };
  await check("saved-file", readyFile, "fail");
  await fileReader.artifact.locator("[data-document-reader] button").evaluate(el => el.remove());
  await check("saved-file", readyFile, "pass");
  await fileReader.artifact.locator("button").evaluate(el => { el.style.float = "left"; });
  await check("saved-file", readyFile, "fail");
  await page.setContent('<article id="failed"><acorn-inline-alert style="display:block"><div role="alert">Read failed</div><acorn-button variant="secondary" size="sm"><button style="background:white">Try again</button></acorn-button></acorn-inline-alert></article>');
  const reportCheck = { report: find("report"), headings: ["One", "Two"], citations: 1, sources: 1 };
  await check("report-navigation", reportCheck, "unverified");
  const failedMarkup = await page.content();
  await page.setContent(`<section id="report"><button>Table of contents</button>
    <h2>One</h2><h3></h3><h2>Two</h2><acorn-source-citation data-acorn-inline-citation>Study</acorn-source-citation>
    <div data-report-sources hidden><a href="https://example.org">Study</a></div>
    <div id="items" hidden><div role="menuitem">One</div><div role="menuitem">Two</div><div role="menuitem">Sources</div></div></section>`);
  await check("report-navigation", reportCheck, "fail");
  await page.evaluate(() => {
    document.querySelector("button")!.onclick = () => { document.getElementById("items")!.hidden = false; };
    document.onkeydown = e => { if (e.key === "Escape") document.getElementById("items")!.hidden = true; };
  });
  await check("report-navigation", reportCheck, "pass");
  await page.locator("[data-report-sources]").evaluate(el => el.insertAdjacentHTML("beforeend", '<a href="https://example.org/">Duplicate</a>'));
  await check("report-navigation", reportCheck, "fail");
  await page.locator("[data-report-sources] a").last().evaluate(el => el.remove());
  await page.locator("acorn-source-citation").evaluate(el => { el.textContent = ""; });
  await check("report-navigation", reportCheck, "fail");
  await page.setContent(failedMarkup);
  const failedRead = { artifact: find("failed"), retryable: true };
  const retryFlow = { ...failedRead, recovered: find("recovered") };
  // A convincing but inert retry button must not count as recovery.
  await check("artifact-recovery", retryFlow, "fail");
  await failedRead.artifact.evaluate(el => el.insertAdjacentHTML("beforeend", '<p id="prior">Last version</p>'));
  const refresh = { ...retryFlow, retained: find("prior") };
  await failedRead.artifact.locator("button").evaluate(button => {
    button.onclick = () => {
      button.closest("acorn-inline-alert")!.remove();
      document.getElementById("prior")!.id = "recovered";
    };
  });
  // Replacing the alert can expose the new content while dropping keyboard focus to the page.
  await check("artifact-recovery", refresh, "fail");
  await page.setContent(failedMarkup);
  await failedRead.artifact.evaluate(el => {
    el.insertAdjacentHTML("beforeend", '<h3 tabindex="-1">Report</h3><p id="prior">Last version</p>');
    el.querySelector("button")!.onclick = () => {
      el.querySelector("h3")!.focus();
      el.querySelector("acorn-inline-alert")!.remove();
      el.querySelector("#prior")!.id = "recovered";
    };
  });
  await check("artifact-recovery", refresh, "pass");
  await page.setContent('<article id="failed"><acorn-inline-alert style="display:block"><div role="alert">Read failed</div><acorn-button variant="secondary" size="sm"><button style="background:white">Try again</button></acorn-button></acorn-inline-alert></article>');
  await check("artifact-recovery", refresh, "fail");
  const errorCopy = failedRead.artifact.getByRole("alert");
  await errorCopy.evaluate(el => { el.textContent = "Couldn’t load this change results."; });
  await check("artifact-recovery", failedRead, "fail");
  await errorCopy.evaluate(el => { el.textContent = "Couldn’t load this change summary."; });
  const retryButton = failedRead.artifact.locator("button");
  for (const fill of ["transparent", "#f1f3f5", "#fff2f2"]) {
    await retryButton.evaluate((button, color) => button.style.background = color, fill);
    await check("artifact-recovery", failedRead, "fail");
  }
  await retryButton.evaluate(button => button.style.background = "white");
  await check("artifact-recovery", failedRead, "pass");
  await retryButton.evaluate(button => {
    button.style.colorScheme = "dark";
    button.style.setProperty("--acorn-bg-field", "#1e1e21");
  });
  await check("artifact-recovery", failedRead, "fail");
  await retryButton.evaluate(button => button.style.background = "var(--acorn-bg-field)");
  await check("artifact-recovery", failedRead, "pass");
  await retryButton.evaluate(button => button.parentElement!.setAttribute("variant", "ghost"));
  await check("artifact-recovery", failedRead, "fail");
  await check("artifact-recovery", { ...failedRead, retryable: false }, "fail");
  await failedRead.artifact.locator("button").evaluate(el => el.remove());
  await check("artifact-recovery", failedRead, "fail");
  await check("artifact-recovery", { ...failedRead, retryable: false }, "pass");
  await check("artifact-recovery", { ...failedRead, artifact: find("missing") }, "unverified");

  await page.setContent('<article id="failed"><div data-document-reader data-state="unavailable"><acorn-inline-alert role="status" style="display:block">Attachment unavailable<acorn-button variant="secondary" size="sm"><button style="background:white">Try again</button></acorn-button></acorn-inline-alert></div></article>');
  await check("artifact-recovery", { ...failedRead, retryable: false }, "fail");
  await failedRead.artifact.locator("button").evaluate(el => el.remove());
  await check("artifact-recovery", { ...failedRead, retryable: false }, "pass");
  await check("artifact-recovery", failedRead, "fail");

  await page.setContent('<article id="failed"><acorn-inline-alert style="display:block" role="alert">Preview failed<acorn-button><button style="background:white">Try again</button></acorn-button></acorn-inline-alert></article>');
  await check("artifact-recovery", failedRead, "fail");
  await failedRead.artifact.locator("acorn-button").evaluate(el => {
    el.setAttribute("variant", "secondary");
    el.setAttribute("size", "sm");
  });
  await check("artifact-recovery", failedRead, "pass");

  const player = { artifact: find("audio"), shape: "audio-player" as const };
  await page.setContent('<article id="audio"><div role="status" aria-label="Loading audio" data-acorn-artifact-loading="audio-player"><acorn-skeleton aria-hidden="true" style="display:block;height:54px"></acorn-skeleton></div></article>');
  await check("audio-loading", player, "pass");
  await player.artifact.evaluate(el => el.insertAdjacentHTML("beforeend", "<audio controls></audio>"));
  await check("audio-loading", player, "fail");
  await player.artifact.evaluate(el => el.setAttribute("hidden", ""));
  await check("audio-loading", player, "unverified");

  const tableLoad = { artifact: find("tabular"), shape: "table" as const };
  await page.setContent('<article id="tabular" style="width:300px"><div role="status" aria-label="Loading table" data-acorn-artifact-loading="table"><acorn-skeleton aria-hidden="true" rows="5" columns="3" style="display:block;height:140px"></acorn-skeleton></div></article>');
  await check("tabular-loading", tableLoad, "pass");
  const grid = tableLoad.artifact.locator("acorn-skeleton");
  await grid.evaluate(el => el.setAttribute("columns", "8"));
  await check("tabular-loading", tableLoad, "fail");
  await grid.evaluate(el => el.setAttribute("columns", "1"));
  await check("tabular-loading", tableLoad, "fail");
  await tableLoad.artifact.evaluate(el => el.setAttribute("hidden", ""));
  await check("tabular-loading", tableLoad, "unverified");

  const plot = { artifact: find("plot"), shape: "chart" as const };
  await page.setContent('<article id="plot"><div role="status" aria-label="Loading chart" data-acorn-artifact-loading="chart"><acorn-skeleton aria-hidden="true" style="display:block;height:240px"></acorn-skeleton></div></article>');
  await check("visualization-loading", plot, "pass");
  await check("visualization-loading", { ...plot, shape: "kpi" }, "fail");
  await plot.artifact.locator("acorn-skeleton").evaluate(el => el.style.height = "12px");
  await check("visualization-loading", plot, "fail");
  await plot.artifact.evaluate(el => el.setAttribute("hidden", ""));
  await check("visualization-loading", plot, "unverified");

  const visual = { artifact: find("visual") };
  await page.setContent('<article id="visual"><div data-acorn-media-loading data-loading-kind="html" style="display:grid;place-items:center;height:240px"><span role="status">Creating canvas…</span></div></article>');
  await check("visual-generation", visual, "pass");
  await visual.artifact.evaluate(el => { el.appendChild(el.ownerDocument.createElement("acorn-skeleton")); });
  await check("visual-generation", visual, "fail");
  await visual.artifact.evaluate(el => el.lastElementChild!.remove());
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.addStyleTag({ content: "@keyframes drift{to{opacity:.5}} [data-acorn-media-loading]::before{content:'';position:absolute;animation:drift 2s infinite}" });
  await check("visual-generation", visual, "fail");
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await visual.artifact.evaluate(el => el.setAttribute("hidden",""));
  await check("visual-generation", visual, "unverified");

  const result = find("result");
  await page.setContent('<article id="result">No results</article>');
  await check("artifact-empty-state", { result, framed: false }, "fail");
  await page.setContent('<article id="result"><acorn-empty-state variant="panel"><span slot="graphic"><svg width="20" height="20"></svg></span></acorn-empty-state></article>');
  await result.locator("acorn-empty-state").evaluate(el => {
    el.attachShadow({mode:"open"}).innerHTML = '<div data-graphic style="width:20px;height:20px"><slot name="graphic"></slot></div><h3>No results</h3>';
  });
  await check("artifact-empty-state", { result, framed: false }, "pass");
  await result.locator("h3").evaluate(el => el.textContent = "Messages");
  await check("artifact-empty-state", { result, framed: false, label: "Messages" }, "fail");
  await result.locator("h3").evaluate(el => el.textContent = "No messages");
  await check("artifact-empty-state", { result, framed: false, label: "Messages" }, "pass");
  await check("artifact-empty-state", { result, framed: true }, "fail");
  for (const frame of ["data-acorn-table-reader", "data-acorn-workbook"]) {
    await result.evaluate((el, frame) => {
      el.setAttribute(frame, "");
      el.style.paddingBlock = "0";
      const state = el.querySelector("acorn-empty-state")!;
      state.removeAttribute("variant");
      state.setAttribute("style", "display:block");
      state.shadowRoot!.querySelector("h3")!.style.margin = "0";
    }, frame);
    await check("artifact-empty-state", { result, framed: true }, "fail");
    await result.evaluate(el => el.style.paddingBlock = "16px");
    await check("artifact-empty-state", { result, framed: true }, "pass");
    if (frame === "data-acorn-workbook") {
      await result.evaluate(el => el.insertAdjacentHTML("beforeend", '<div data-acorn-workbook-summary><button>Copy selection</button></div>'));
      await check("artifact-empty-state", { result, framed: true }, "fail");
      await result.evaluate(el => el.querySelector<HTMLElement>("[data-acorn-workbook-summary]")!.hidden = true);
      await check("artifact-empty-state", { result, framed: true }, "pass");
    }
    await result.evaluate((el, frame) => el.removeAttribute(frame), frame);
  }
  await result.evaluate(el => {
    el.querySelector("acorn-empty-state")!.setAttribute("variant", "panel");
  });
  await result.evaluate(el => el.style.transform = "translateX(100vw)");
  await check("artifact-empty-state", { result, framed: false }, "fail");
  await result.evaluate(el => el.style.removeProperty("transform"));
  await result.locator("svg").evaluate(el => el.setAttribute("width","32"));
  await check("artifact-empty-state", { result, framed: false }, "fail");
  await result.evaluate(el => el.setAttribute("hidden",""));
  await check("artifact-empty-state", { result, framed: false }, "unverified");

  const surface = page.locator("main");
  await page.setContent('<main>Recommendation<div id="result"></div><svg hidden data-icon="sparkles" style="display:none"></svg></main>');
  await check("no-sparkles", { surface }, "pass");
  await find("result").evaluate(el => {
    el.attachShadow({ mode: "open" }).innerHTML = '<svg viewBox="0 0 24 24"><path d="M16 18a2 2 0 0 1 2 2a2 2 0 0 1 2 -2a2 2 0 0 1 -2 -2a2 2 0 0 1 -2 2m0 -12a2 2 0 0 1 2 2a2 2 0 0 1 2 -2a2 2 0 0 1 -2 -2a2 2 0 0 1 -2 2m-7 12a6 6 0 0 1 6 -6a6 6 0 0 1 -6 -6a6 6 0 0 1 -6 6a6 6 0 0 1 6 6"/></svg>';
  });
  await check("no-sparkles", { surface }, "fail");
  await surface.locator("path").evaluate(el => el.setAttribute("d", "M3 12l6 6L21 6"));
  await check("no-sparkles", { surface }, "pass");
  await page.setContent('<main>Review <svg class="lucide lucide-sparkles"></svg></main>');
  await check("no-sparkles", { surface }, "fail");
  await check("no-sparkles", { surface: page.locator("aside") }, "unverified");

  const cards = page.locator("article");
  await page.setContent('<article style="border:1px solid silver;outline:2px solid blue">Focused</article><article hidden>Hidden</article>');
  await check("uniform-card-edges", { cards }, "pass");
  await check("uniform-card-edges", { cards: page.locator("[hidden]") }, "unverified");
  await check("uniform-card-edges", { cards: page.locator("aside") }, "unverified");
  for (const dir of ["ltr", "rtl"]) {
    await page.setContent(`<article>Plain</article><article dir="${dir}" style="border:1px solid silver;border-inline-start:3px solid blue">Trigger</article>`);
    await check("uniform-card-edges", { cards }, "fail");
  }

  for (const style of ["border-inline-start:3px solid blue", "border-right:2px solid red", "box-shadow:inset -3px 0 orange"]) {
    await page.setContent(`<article><button style="${style}">Design review</button></article>`);
    await check("uniform-card-edges", { cards }, "fail");
  }
  await page.setContent('<article><div id="host"></div></article>');
  await find("host").evaluate(el => {
    el.attachShadow({ mode: "open" }).innerHTML = '<style>button{position:relative}button::before{content:"";position:absolute;inset:0 auto 0 0;width:3px;background:blue}</style><button>Selected</button>';
  });
  await check("uniform-card-edges", { cards }, "fail");
  await page.setContent('<article><div style="border-left:1px solid silver">Grid</div><button style="box-shadow:inset 0 0 0 2px blue">Focused</button></article>');
  await check("uniform-card-edges", { cards }, "pass");

  await page.setContent('<style>[data-separator]{position:relative;width:1px;height:50px}[data-separator]::before{content:"";position:absolute;inset:0;width:1px;background:silver}</style><article><div data-pane="primary"></div><div data-separator></div><div data-pane="companion"></div></article>');
  await check("uniform-card-edges", { cards }, "pass");
  await cards.locator("[data-pane=primary]").evaluate(el => el.remove());
  await check("uniform-card-edges", { cards }, "fail");
  await page.setContent('<article><div data-acorn-artifact-card data-selected style="border:1px solid #2266fa">Email</div><div id="split"></div></article>');
  await check("uniform-card-edges", { cards }, "fail");
  await cards.locator("[data-selected]").evaluate(el => el.style.borderColor = "silver");
  await check("uniform-card-edges", { cards }, "pass");
  await find("split").evaluate(el => {
    el.attachShadow({mode:"open"}).innerHTML = '<div data-pane="companion" tabindex="-1" style="outline:2px solid rgb(0,95,204)">Thread</div>';
  });
  await check("uniform-card-edges", { cards }, "fail");
  await cards.locator("[data-pane]").evaluate(el => el.style.outline = "none");
  await check("uniform-card-edges", { cards }, "pass");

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
    await page.setContent(`<body style="margin:0"><section id="host" style="height:100vh;overflow:${broken ? "clip" : "auto"}">
      <button>First</button><div style="height:500px"></div><button>Last</button></section>`);
    await check("actions-reachable-short-host", { host: find("host"), controls: page.locator("button") }, verdict);
    assert.deepEqual(page.viewportSize(), { width: 1280, height: 720 });
    await page.setContent(`<body style="margin:0"><section id="host" style="height:100vh;overflow:${broken ? "clip" : "auto"}">
      <button>First</button><div style="height:20px"></div><button>Last</button></section>`);
    await check("actions-reachable-short-host", { host: find("host"), controls: page.locator("button") }, "unverified");
    await page.setContent(`<script>customElements.define("x-action", class extends HTMLElement {
        constructor() { super(); this.attachShadow({ mode: "open" }).innerHTML = "<button><slot></slot></button>"; } });</script>
      <body style="margin:0"><section id="host" style="height:100vh;overflow:${broken ? "clip" : "auto"}">
      <x-action><span>First</span></x-action><div style="height:500px"></div><x-action><span>Last</span></x-action></section>`);
    await check("actions-reachable-short-host", { host: find("host"), controls: page.locator("x-action button") }, verdict);
    await page.setContent(`<section id="host" style="height:190px">
      <button>First</button>
      <div style="position:relative;height:36px;overflow:auto">
        <label style="display:block;height:94px">
          <input type="radio" checked style="position:absolute;inset:0;width:1px;height:1px;clip-path:inset(50%);pointer-events:none">
          <span style="display:block">Website URL</span>
        </label>
        ${broken ? '<div style="position:absolute;inset:0"></div>' : ""}
      </div><button>Last</button></section>`);
    await check("actions-reachable-short-host", { host: find("host"), controls: page.locator("button, input") }, verdict);
    await page.setContent(`<button id="save" onclick="this.disabled=${!broken};fetch('https://fixture.invalid/save').catch(()=>{})">Save</button>`);
    await check("pending-action-blocks-repeat", { control: find("save"), name: "Save", request: "**/save" }, verdict);
    await page.setContent(`<style>button:focus-visible {outline:${broken ? "none" : "2px solid blue"}}</style><button>Test</button>`);
    await check("focus-indicator-visible", { control: page.locator("button") }, verdict);
    await page.setContent('<style>button:focus-visible {outline:none;background:blue}</style><button>Custom focus</button>');
    await check("focus-indicator-visible", { control: page.locator("button") }, "unverified");
  }
  for (const treatment of ["outline:2px solid #2064ff", "outline:2px solid #555", "box-shadow:inset 0 -2px #555", "text-decoration:underline", ""]) {
    await page.setContent(`<style>button:focus-visible {outline:none;background:#eee;${treatment}}</style><acorn-popover><button>Recipients</button></acorn-popover>`);
    await check("focus-indicator-visible", { control: page.locator("button") }, treatment ? "fail" : "pass");
  }
  for (const highlight of [true, false]) {
    await page.setContent(`<style>button {background:transparent} button:focus-visible {outline:none;${highlight ? "background:#eee" : ""}}
      button:focus-visible svg {stroke-width:3}</style><div data-acorn-email-thread><button data-acorn-popover-trigger>
      To Maya <svg width="16" height="16" stroke="black" fill="none"><path d="M2 5L8 11L14 5"/></svg></button></div>`);
    await check("focus-indicator-visible", { control: page.locator("button") }, highlight ? "fail" : "pass");
  }
  console.log("Design probes verified in Chromium.");
} finally {
  await browser.close();
}
