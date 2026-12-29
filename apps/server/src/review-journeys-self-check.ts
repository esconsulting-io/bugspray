import assert from "node:assert/strict";
import { chromium } from "@playwright/test";
import { submitBlueprintCheckSchema } from "../../shared/blueprints.js";
import { evaluateBlueprintCheck } from "./blueprint-check.js";
import { createUiReviewCapture, createUiReviewProbes, type ProbeTargets } from "../../../plugins/bugspray/skills/review-ui-before-push/probes/bugspray-probes.mjs";

const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  page.setDefaultTimeout(1200);
  const find = (id: string) => page.locator("#" + id);
  let count = 0;
  async function check<P extends keyof ProbeTargets>(probe: P, targets: ProbeTargets[P], expected: "pass" | "fail" | "unverified") {
    const capture = createUiReviewCapture(page, "Test", "detail");
    await createUiReviewProbes(capture, 55).run(probe, targets);
    const observations = (await capture.evidence()).observations.map(o => ({
      pointId: "point", probe: { ...o.probe, id: o.id, facts: o.probe?.facts ?? {} }, before: o.before, after: o.after
    }));
    const evidence = submitBlueprintCheckSchema.parse({
      blueprintId: "bp_starter-list-with-side-panel", screen: { route: "/test" }, observations,
      screenshots: [{ id: "desktop", label: "Desktop", viewport: { width: 1440, height: 900 }, contentType: "image/png", base64: "iVBORw0KGgo=" }]
    });
    const grade = () => evaluateBlueprintCheck({
      content: { name: "Test", kind: "list", useWhen: "Test", examples: [], alternatives: [],
        checklist: [{ id: "point", text: "Check the journey.", method: "interaction", required: true, probe }] },
      evidence, minConfidence: 0.7
    }, async () => { throw new Error("Unexpected model call."); });
    const [result] = await grade();
    assert.equal(result.outcome, expected, JSON.stringify({ probe, observations, result }));
    if (expected === "pass") {
      evidence.observations!.pop();
      assert.equal((await grade())[0].outcome, "unverified");
    }
    count++;
  }
  const base = "https://fixture.test";
  await page.setContent(`<section id="collection"><input id="search"><button id="filters">Filters</button>
    <div id="list">Records</div></section><button id="add">Add elsewhere</button>`);
  const controls = { collection: find("collection"), list: find("list"),
    search: { supported: true, control: find("search") }, filters: { supported: true, control: find("filters") },
    add: { supported: false, control: find("add") } };
  const probe = "list-controls-together";
  await check(probe, controls, "pass");
  const editable = { ...controls, add: { supported: true, control: find("add") } };
  await check(probe, editable, "fail");
  await check(probe, { ...controls, add: undefined } as unknown as typeof controls, "unverified");
  await check(probe, { ...controls, filters: controls.search }, "unverified");
  await find("filters").evaluate(el => el.insertAdjacentElement("afterend", document.querySelector("#add")!));
  await check(probe, controls, "unverified");
  await check(probe, editable, "pass");
  await find("add").evaluate(el => el.setAttribute("style", "display:block;margin-top:8px"));
  await check(probe, editable, "pass");
  await find("add").evaluate(el => el.setAttribute("style", "display:block;margin-top:200px"));
  await check(probe, editable, "fail");
  await find("collection").evaluate(el => { el.appendChild(document.querySelector("#add")!); });
  await check(probe, editable, "fail");
  const url = (path: string) => base + "/" + path;
  let html = "";
  await page.route(base + "/**", route => route.fulfill({ contentType: "text/html", body: html }));
  for (const broken of [false, true]) {
    const expected = broken ? "fail" : "pass";
    html = `<h1 id="object">Object</h1><a id="parent" href="/list">List</a>
      <a id="one" href="/one">One</a><a id="two" href="/two">Two</a><script>
      const id=location.pathname.slice(1);
      if (id !== 'list' && !(id === 'two' && ${broken})) document.getElementById(id).setAttribute('aria-current','page');
      document.body.insertAdjacentHTML('beforeend','<h2 id="heading-'+id+'">'+id+'</h2>');
      </script>`;
    const dest = (id: string) => ({ link: find(id), heading: find("heading-" + id), url: url(id) });
    await check("section-link-and-history", { first: dest("one"), second: dest("two"),
      parent: { ...dest("list"), link: find("parent") }, object: find("object") }, expected);

    await page.setContent(`<div id="object">A</div><button id="away" onclick="editor.hidden=true;other.hidden=false">Next</button>
      <button id="back" onclick="editor.hidden=false;other.hidden=true;${broken ? "field.value=''" : ""}">Back</button>
      <div id="editor"><input id="field"></div><div hidden id="other">Next</div>`);
    const section = (link: string, heading: string) => ({ link: find(link), heading: find(heading) });
    await check("retain-drafts-when-switching", { field: find("field"), draft: "Draft", object: find("object"),
      away: section("away", "other"), back: section("back", "editor") }, expected);

    await page.setContent(`<main id="directory"><input id="query" value="A"><button id="launch" onclick="detail.hidden=false;directory.hidden=true">A</button></main>
      <div id="detail" hidden><button id="back" onclick="directory.hidden=false;detail.hidden=true;${broken ? "query.value='B'" : ""}">Back</button></div>`);
    await check("restore-directory-context", { launcher: find("launch"), object: find("detail"), back: find("back"),
      signals: [find("query"), find("launch")], scroller: find("directory") }, expected);

    await page.setContent(`<button id="launch" onclick="pane.hidden=false;entry.focus()">Preview</button>
      <div id="selected">A</div><input id="draft" value="Unsaved"><aside id="pane" hidden><input id="entry">
      <button id="dismiss" onclick="pane.hidden=true;launch.focus();${broken ? "draft.value=''" : ""}">Close</button></aside>`);
    await check("preview-returns-context", { launcher: find("launch"), pane: find("pane"), entry: find("entry"),
      close: find("dismiss"), selection: find("selected"), draft: find("draft") }, expected);

    await page.setContent(`<input id="query" value="one" oninput="notice.hidden=false">
      <button id="run" onclick="first.hidden=query.value!=='one';second.hidden=!first.hidden;${broken ? "" : "notice.hidden=true"}">Run</button>
      <main id="region"><div id="first" hidden>1</div><div id="second" hidden>2</div><div id="notice" hidden>Earlier inputs</div></main>`);
    await check("preview-stale-output", { input: find("query"), changed: "two", run: find("run"), previous: find("first"),
      next: find("second"), region: find("region"), notice: find("notice") }, expected);

    await page.setContent(`<button aria-expanded="false" id="toggle" onclick="settings.hidden=!settings.hidden;this.setAttribute('aria-expanded',!settings.hidden);${broken ? "pos.textContent='9'" : ""}">Settings</button>
      <div hidden id="settings">Settings</div><span id="object">A</span><span id="pos">4</span><span id="prefs">Days</span><span id="running">Playing</span>`);
    await check("preserve-work", { toggle: find("toggle"), settings: find("settings"),
      signals: { object: find("object"), position: find("pos"), preferences: find("prefs"), running: find("running") } }, expected);

    await page.setContent(`<h1 id="object">A</h1><main id="primary"><input id="pos" value="3"><button id="openBtn" onclick="evidence.hidden=false">Open</button></main>
      <aside hidden id="evidence"><button id="back" onclick="evidence.hidden=true;${broken ? "" : "openBtn.focus()"}">Back</button></aside>`);
    await check("companion-context", { open: find("openBtn"), primary: find("primary"), companion: find("evidence"),
      back: find("back"), object: find("object"), signals: [find("pos")] }, expected);
  }
  for (const broken of [false, true]) {
    const outcome = broken ? "fail" : "pass";
    await page.setContent(`<button id="toggle" onclick="prefs.hidden=!prefs.hidden;${broken ? "play.hidden=true" : ""}">Options</button>
      <span id="pos">3</span><button id="play">Play</button><div hidden id="prefs">Speed</div>`);
    await check("secondary-settings", { toggle: find("toggle"), primary: [find("play")], settings: find("prefs"), position: find("pos") }, outcome);
    await page.setContent(`<table><tr tabindex="0" onclick="${broken ? "" : "detail.hidden=false"}"><td id="cell">Record</td></tr></table>
      <h1 id="detail" hidden>Record</h1>`);
    await check("pointer-opens-record", { cell: find("cell"), destination: find("detail") }, outcome);
    await page.setContent(`<span id="item">A</span><button id="remove" onclick="confirmBox.hidden=false">Remove</button>
      <aside id="confirmBox" hidden><button id="cancel" onclick="confirmBox.hidden=true;${broken ? "item.remove()" : ""}">Cancel</button></aside>`);
    await check("cancel-deletion", { trigger: find("remove"), record: find("item"), dialog: find("confirmBox"), cancel: find("cancel") }, outcome);
    await page.setContent(`<main id="region"><input id="title" value="A">
      <button id="submit" onclick="fetch('/write',{method:'POST'}).then(r=>{if(!r.ok) notice.hidden=false})">Save</button>
      <div id="notice" hidden>Could not confirm <button id="verify" onclick="${broken ? "fetch('/write',{method:'POST'});" : ""}fetch('/lookup').then(()=>result.hidden=false)">Check</button></div>
      <span id="result" hidden>Saved A</span></main>`);
    await check("submission-recovery", { submit: find("submit"), write: "**/write", read: "**/lookup", response: { id: "A" },
      region: find("region"), notice: find("notice"), check: find("verify"), result: find("result"), signals: [find("title")] }, outcome);
    await page.setContent(`<button aria-expanded="false" id="toggle" onclick="settings.hidden=!settings.hidden;this.setAttribute('aria-expanded',!settings.hidden);${broken ? "" : "pos.innerText=Number(pos.innerText)+1"}">Settings</button>
      <div hidden id="settings">Settings</div><span id="object">A</span><span id="pos">4</span><span id="prefs">Days</span><span id="running">Playing</span>`);
    await check("preserve-work", { toggle: find("toggle"), settings: find("settings"), advancing: true,
      signals: { object: find("object"), position: find("pos"), preferences: find("prefs"), running: find("running") } }, outcome);
  }
  for (const mode of ["save", "no-save", "early", "lost", "wrong-history", "undeclared"]) {
    html = `<main id="editor"><input id="field" value="Original"><button id="parent" onclick="ask('list')">List</button></main>
      <aside id="confirmBox" hidden><button id="keep" onclick="confirmBox.hidden=true;${mode === "lost" ? "field.value=''" : ""}">Keep editing</button>
      <button id="discard" onclick="leave()">Discard</button>
      ${mode === "no-save" ? "" : '<button id="save" onclick="commit()">Save</button>'}</aside>
      <div id="destination" hidden><button id="reopen" onclick="reopenEditor()">Open</button></div>
      <script>
        let pending, stored="Original";
        function ask(to) { pending=to; confirmBox.hidden=false; }
        function leave() {
          editor.hidden=true;confirmBox.hidden=true;destination.hidden=false;
          history.pushState({},'', '/'+pending);
        }
        async function commit() {
          const request=fetch('/save',{method:'POST'});
          if (${mode === "early"}) leave();
          stored=(await (await request).json()).value;
          if (!editor.hidden) leave();
        }
        function reopenEditor() {
          field.value=stored;editor.hidden=false;destination.hidden=true;
          history.pushState({},'', '/edit');
        }
        history.replaceState({},'', '/previous');
        history.pushState({},'', '/edit');
        onpopstate=()=>{ history.pushState({},'', '/edit');ask('${mode === "wrong-history" ? "list" : "previous"}'); };
      </script>`;
    await check("guard-departure-with-unsaved-work", {
      reset: async () => { await page.goto(url("edit")); },
      field: find("field"), draft: "Draft", parent: { link: find("parent"), url: url("list"), heading: find("destination") },
      history: { url: url("previous"), heading: find("destination") },
      guard: { dialog: find("confirmBox"), keep: find("keep"), discard: find("discard") },
      save: ["no-save", "undeclared"].includes(mode) ? null : { button: find("save"), request: url("save"), response: { value: "Draft" } },
      reopen: find("reopen")
    }, mode === "undeclared" ? "unverified" : ["save", "no-save"].includes(mode) ? "pass" : "fail");
  }
  const reset = async () => { await page.goto(url("preview")); };
  for (const broken of [false, true]) {
    const expected = broken ? "fail" : "pass";
    html = `<aside id="old">Original facts</aside><button id="navigate" onclick="changeObject()">Switch</button>
      <div id="busy" hidden>Loading</div><div id="err" hidden>Error</div><script>
      async function changeObject() {
        old.hidden=${!broken};busy.hidden=false;await fetch('/facts');busy.hidden=true;err.hidden=false;
      }</script>`;
    await reset();
    await check("facts-match-object", { previous: find("old"), switchObject: find("navigate"), loading: find("busy"),
      error: find("err"), request: url("facts") }, expected);

    html = `<button id="launch" onclick="pane.hidden=false;start('load')">Preview</button>
      <aside hidden id="pane"><button id="run" onclick="start('execute')">Run</button>
        <div id="busy" hidden>Progress</div><div id="err" hidden>Failed</div><button id="retry" hidden>Retry</button>
        <div id="empty" hidden>Empty</div></aside><script>
        async function start(kind) {
          busy.hidden=false;empty.hidden=err.hidden=retry.hidden=true;
          const r=await fetch('/'+kind);busy.hidden=true;
          if(r.ok) empty.hidden=false;
          else { retry.hidden=err.hidden=false;retry.textContent='Retry '+kind;
            retry.onclick=()=>start(${broken ? "'wrong'" : "kind"}); }
        }</script>`;
    const operation = (kind: string) => ({ request: url(kind), progress: find("busy"), error: find("err"), retry: find("retry"),
      name: "Retry " + kind, empty: find("empty"), response: [] });
    await check("preview-recovery", { reset, open: find("launch"), pane: find("pane"), run: find("run"),
      load: operation("load"), execute: operation("execute") }, expected);
  }
  for (const mode of ["good", "leak", "hidden-leak", "mutation", "missing", "confirmation", "premature"]) {
    const shared = ["confirmation", "premature"].includes(mode);
    html = `<button id="launch" onclick="pane.hidden=false">Preview</button>
      <span id="version">v1</span><aside id="pane" hidden>
      <button id="run" onclick="trial()">Run</button>
      <button id="switchBtn" onclick="second.hidden=false">Switch</button>
      <button id="dismiss" onclick="pane.hidden=true;${mode === "mutation" ? "version.textContent='v2'" : ""}">Close</button>
      <div id="late" hidden>Delayed output</div>
      ${shared ? '<button id="publish" onclick="publishNow()">Publish</button>' : ""}</aside>
      <span hidden id="second">B</span><div id="confirmBox" hidden><button id="cancel" onclick="confirmBox.hidden=true">Cancel</button></div>
      <script>
        function publishNow() { confirmBox.hidden=false; if (${mode === "premature"}) fetch('/publish',{method:'POST'}); }
        async function trial() {
          await fetch('/trial');
          if (${mode === "leak"} || ((${mode === "hidden-leak"} || !pane.hidden) && second.hidden)) late.hidden=false;
        }</script>`;
    await check("preview-isolation", { reset, open: find("launch"), pane: find("pane"), close: find("dismiss"),
      run: find("run"), resource: [find("version")], switchObject: find("switchBtn"), second: find("second"),
      late: find(mode === "missing" ? "absent" : "late"), request: url("trial"), response: { output: "result" },
      controls: find("publish"), shared: shared ? { command: find("publish"), name: "Publish", request: url("publish"),
        confirmation: { dialog: find("confirmBox"), cancel: find("cancel") } } : null
    }, mode === "missing" ? "unverified" : mode === "good" || mode === "confirmation" ? "pass" : "fail");
  }
  for (const broken of [false, true]) {
    const expected = broken ? "fail" : "pass";
    const validation = async () => page.setContent(`<button id="submit" onclick="field.hidden=false;${broken
      ? "field.focus(); correction.hidden=false" : "correction.hidden=false; field.focus()"}">Save</button>
      <input hidden id="field"><span hidden id="correction">Enter a name</span>`);
    const validationTargets = { submit: find("submit"), field: find("field"), error: find("correction") };
    await validation();
    await check("invalid-field-revealed", validationTargets, "pass");
    await validation();
    await check("validation-order", validationTargets, expected);

    await check("dismissal-focus-paths", {
      reset: async path => {
        await page.setContent(`<h1 tabindex="-1" id="heading">Records</h1><button id="outside">Search</button>
          <div id="surface"><button id="inner">Open</button></div>
          <script>onkeydown=e=>{if(e.key==='Escape'){surface.hidden=true;
          if ('${path}'==='fallback'||${broken}) heading.focus();}}</script>`);
        await find("inner").focus();
      }, heading: find("heading"), outside: find("outside"), surface: find("surface")
    }, expected);
    await page.setContent(`<main id="work"><div id="comparison" style="overflow:auto"><div style="width:900px">Table</div></div>
      <aside style="width:100px;overflow:auto"><div id="value" style="overflow-wrap:anywhere">averylongdomainname.example.test</div>
      <div style="width:${broken ? 500 : 50}px">Other</div></aside></main>`);
    const workspace = find("work");
    await check("no-horizontal-overflow", { workspace, width: 390 }, "pass");
    await check("regional-overflow", { workspace, allowed: [find("comparison")], wrap: [find("value")], width: 390 }, expected);

    await page.setContent(`<button id="cell" onclick="effect.hidden=false;other.hidden=${!broken}">Star</button>
      <span id="effect" hidden>Starred</span><main id="other" hidden>Unexpected record</main>`);
    await check("independent-cell-effect", { control: find("cell"), effect: find("effect"), destinations: page.locator("main") }, expected);

    const draftReset = async () => {
      await page.setContent(`<main id="editor"><input id="field" value="Before"><button id="dismiss" onclick="decision.hidden=false">Close</button></main>
        <div hidden id="decision"><button id="keep" onclick="decision.hidden=true;${broken ? "field.value=''" : ""}">Keep</button>
        <button id="discard" onclick="decision.hidden=true;editor.hidden=true;field.value='Before'">Discard</button></div>
        <button id="reopen" onclick="editor.hidden=false">Reopen</button>
        <script>onkeydown=e=>{if(e.key==='Escape')decision.hidden=false}</script>`);
      await find("field").focus();
    };
    await check("dismissal-guards-draft", { reset: draftReset, field: find("field"), close: find("dismiss"), confirmation: find("decision") }, "pass");
    await check("draft-exit-decisions", { reset: draftReset, field: find("field"), draft: "Edited", exits: ["Escape", find("dismiss")],
      guard: { dialog: find("decision"), keep: find("keep"), discard: find("discard") }, reopen: find("reopen") }, expected);

    html = `<h1 id="heading">Report</h1><button id="tab">Next</button><main id="region"><div id="err" hidden>Failure
      <button id="retry" onclick="read('${broken ? "other" : "records"}')">Retry</button></div><p id="empty" hidden>No results</p></main>
      <script>async function read(key){const r=await fetch('/'+key).catch(()=>null);err.hidden=!!r?.ok;empty.hidden=!err.hidden}read('records')</script>`;
    await check("scoped-read-retry", { load: reset, request: url("records"), region: find("region"), errors: find("err"),
      retry: find("retry"), empty: find("empty"), response: [], retained: [find("heading")], navigation: [find("tab")],
      unrelated: [url("other")] }, expected);

    const filtered = () => page.setContent(`<input id="query" value="a"><button id="remove" onclick="this.hidden=true;none.hidden=true;list.innerHTML=tpl.innerHTML">Remove</button>
      <span id="none">None</span><div id="list"></div><template id="tpl"><span id="a" data-id="a">Alpha</span>
      <span data-id="${broken ? "c" : "b"}">Beta</span></template>`);
    const filter = { remove: find("remove"), search: find("query") };
    await filtered();
    await check("remove-last-filter", { ...filter, record: find("a"), noMatches: find("none") }, "pass");
    await filtered();
    await check("restored-result-set", { ...filter, records: page.locator("#list span"), attribute: "data-id", expected: ["a", "b"] }, expected);

    const decision = () => page.setContent(`<button id="trigger" onclick="dialogBox.hidden=false">Reject</button>
      <h1 id="target">Claim 21</h1><input id="draft" value="Original">
      <div id="dialogBox" hidden><h2 id="title">Reject claim 21</h2><p id="body">The claim will close.</p>
      <footer id="footer"><button>Reject claim</button><button id="decline" onclick="dialogBox.hidden=true;${broken ? "draft.value=''" : ""}">${broken ? "Cancel" : "Keep claim"}</button></footer></div>
      <div id="row"><button id="drop" onclick="row.hidden=true">Remove</button></div>`);
    const trigger = find("trigger"), dialog = find("dialogBox");
    await decision();
    await check("destructive-opens-confirmation", { trigger, confirmation: dialog, targetRecord: find("target") }, "pass");
    await decision();
    await check("confirmation-decline", { trigger, dialog, decline: find("decline"), signals: [find("target"), find("draft")],
      reversible: { row: find("row"), remove: find("drop"), confirmation: dialog } }, expected);
    await decision();
    await check("confirmation-content", { trigger, dialog, heading: find("title"), consequence: find("body"),
      footer: find("footer"), confirm: "Reject claim", safe: "Keep claim" }, expected);

    const dialogReset = () => page.setContent(`<section id="box"><header id="header"><button id="dismiss" aria-label="Close"
      onclick="box.hidden=true"><svg width="15" height="15" id="icon"></svg></button></header>
      <footer id="footer"><button id="commit">Save</button></footer></section>
      <script>onkeydown=e=>{if(e.key==='Escape')box.hidden=${!broken}}</script>`);
    await check("dialog-controls", { reset: dialogReset, dialog: find("box"), header: find("header"), close: find("dismiss"),
      name: "Close", icon: find("icon"), footer: find("footer"), commit: find("commit") }, expected);

    await page.setContent(`<input id="query" value="foo"><div id="scroller" style="height:50px;overflow:auto">
      <div id="row" style="height:200px">Claim 21<span id="rowState" hidden>Approved</span></div></div>
      <aside id="panel">Claim 21<span id="panelState" hidden>Approved</span></aside><div id="box">
      <button id="commit" onclick="box.hidden=true;panelState.hidden=false;rowState.hidden=${broken}">Save</button></div>
      <script>scroller.scrollTop=10</script>`);
    await check("panel-commit-result", { dialog: find("box"), commit: find("commit"), panel: find("panel"),
      row: find("row"), rowState: find("rowState"), panelState: find("panelState"), search: find("query"), scroller: find("scroller") }, expected);
    await validation();
    await check("invalid-field-focus-order", { primary: validationTargets, reset: validation, supplement: validationTargets }, expected);
    await filtered();
    await check("complete-filter-reset", {
      primary: { ...filter, record: find("a"), noMatches: find("none") }, reset: filtered,
      supplement: { ...filter, records: page.locator("#list span"), attribute: "data-id", expected: ["a", "b"] }
    }, expected);
    await decision();
    await check("named-confirmation", { primary: { trigger, confirmation: dialog, targetRecord: find("target") },
      reset: decision, supplement: { trigger, dialog, heading: find("title"), consequence: find("body"),
        footer: find("footer"), confirm: "Reject claim", safe: "Keep claim" } }, expected);
  }
  console.log(count + " browser journeys verified through blueprint grading.");
} finally {
  await browser.close();
}
