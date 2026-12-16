import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../plugins/bugspray/skills/build-with-blueprints/scripts/select-components.mjs", import.meta.url));
const name = "@esconsulting-io/acorn-ui-vue";
const example = "examples/Records.vue";
const composition = {
  id: "collection-detail", workspace: "Workspace", layout: "Split",
  regions: {
    primary: { role: "collection", structure: ["List"], choices: ["Table"] },
    companion: { role: "record-detail", structure: ["Panel"], choices: ["Item", "Tabs"] }
  },
  components: {
    Table: { tasks: ["compare"], subject: "rows" },
    Item: { tasks: ["compare", "inspect"], subject: "records", visibility: "independent", example, alternatives: ["Tabs"] },
    Tabs: { tasks: ["switch"], subject: "views", visibility: "exclusive", alternatives: ["Item"] }
  }
};

function consumer(t) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "component-lookup-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, "apps", "new page");
  const pkg = join(root, "node_modules", name);
  mkdirSync(cwd, { recursive: true });
  function install({ legacy = false, schemaVersion = 1, packageVersion = "1.0.0", catalog = composition, recordDecisions, recordTree } = {}) {
    mkdirSync(join(pkg, "examples"), { recursive: true });
    const exports = { "./package.json": "./package.json" };
    if (!legacy) {
      exports["./catalog.json"] = "./catalog.json";
      const compositions = [catalog].flat();
      for (const { example: path } of compositions.flatMap(entry => Object.values(entry.components))) {
        if (!path) continue;
        exports["./" + path] = "./" + path;
        writeFileSync(join(pkg, path), "<template />");
      }
      writeFileSync(join(pkg, "catalog.json"), JSON.stringify({
        schemaVersion, packageName: name, packageVersion, recordTree, recordDecisions, compositions
      }));
    }
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ name, version: "1.0.0", exports }));
  }
  const run = (...args) => spawnSync(process.execPath, [script, ...args], { cwd, encoding: "utf8" });
  function select(...args) {
    const result = run(...args);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  }
  return { install, run, select, pkg };
}

test("a whole task returns the installed tree once, keeping all layouts and examples without duplicating older advice", t => {
  const { install, select, pkg } = consumer(t);
  const directory = structuredClone(composition);
  directory.regions.companion.examples = ["Item"];
  directory.regions.primary.proposal = { base: { List: "Browse" } };
  const page = {
    id: "item-detail", workspace: "Workspace",
    regions: { page: { role: "item-detail", structure: ["Page"], examples: ["Page"] } },
    components: { Page: { example: "examples/Page.vue" } }
  };
  const recordTree = {
    entry: { "collection-detail": { companion: { next: "views" } }, "item-detail": { page: { next: "views" } } },
    views: { details: { next: "facts" }, other: "Related set" },
    facts: { reference: "Resource", scalar: "Text" }
  };
  install({ catalog: [directory, page], recordTree, recordDecisions: { owners: "previous" } });
  for (const task of ["Compare records", "Resolve a request"]) {
    const result = select("--task", task);
    assert.equal(result.task, task);
    assert.deepEqual(result.tree, recordTree);
    assert.equal("decisions" in result, false);
    const { primary, companion } = result.layouts["collection-detail"].regions;
    assert.equal("proposal" in primary, false);
    assert.deepEqual(companion.examples, [join(pkg, example)]);
    assert.deepEqual(result.layouts["item-detail"].regions.page.examples, [join(pkg, "examples/Page.vue")]);
  }
  const scoped = select("--collection", "Browse");
  assert.equal("tree" in scoped, false);
  assert.deepEqual(scoped.proposal.primary, directory.regions.primary.proposal);
});

test("one task exposes both placements, all three decisions and every regional example before layout selection", t => {
  const { install, select, pkg } = consumer(t);
  const split = structuredClone(composition);
  split.components.List = { example: "examples/List.vue" };
  split.regions.primary.examples = ["List"];
  split.regions.companion.examples = ["Item"];
  const page = {
    id: "item-detail", workspace: "Workspace",
    regions: { page: { role: "item-detail", structure: ["Page"], examples: ["Page"] } },
    components: { Page: { example: "examples/Page.vue" } }
  };
  const recordDecisions = {
    placement: { question: "Where did the user start?" },
    views: { tabs: "Independent work", sections: "Read together" },
    owners: { facts: "Section > Facts" }
  };
  install({ catalog: [page, split], recordDecisions });
  for (const task of ["Inspect one", "Compare two", "Follow the next step"]) {
    const result = select("--task", task);
    assert.equal(result.task, task);
    assert.deepEqual(result.decisions, recordDecisions);
    assert.equal(result.layout, undefined);
    assert.equal(result.layouts["collection-detail"].layout, "Split");
    const { primary, companion } = result.layouts["collection-detail"].regions;
    assert.deepEqual(primary.examples, [join(pkg, "examples/List.vue")]);
    assert.deepEqual(companion.examples, [join(pkg, example)]);
    assert.deepEqual(result.layouts["item-detail"].regions.page.examples, [join(pkg, "examples/Page.vue")]);
  }
});

test("a whole task keeps older proposals in one response and cannot be combined with a preselected region", t => {
  const { install, run, select } = consumer(t);
  const catalog = structuredClone(composition);
  catalog.regions.primary.proposal = { base: { List: "Keep the directory" } };
  install({ catalog });
  const result = select("--task", "Read a record");
  assert.equal(result.decisions, undefined);
  assert.deepEqual(Object.keys(result.layouts), ["collection-detail"]);
  assert.deepEqual(result.layouts["collection-detail"].regions.primary.proposal, catalog.regions.primary.proposal);
  for (const flag of ["--collection", "--record-detail", "--item-detail"]) {
    assert.match(run("--task", "Read", flag, "Browse").stderr, /--task alone/);
  }
  assert.match(run("--task", " ").stderr, /Supply/);
  install({ legacy: true });
  assert.equal(select("--task", "Browse").status, "unavailable");
});

test("a new page resolves the consuming workspace catalog and keeps the same verb scoped to each pane", t => {
  const { install, select, pkg } = consumer(t);
  install();
  const { workspace, layout, regions } = select("--collection", "Compare records", "--record-detail", "Compare affected products.");
  assert.equal(workspace, "Workspace");
  assert.equal(layout, "Split");
  assert.deepEqual(regions.primary.matches.map(choice => choice.name), ["Table"]);
  assert.deepEqual(regions.companion.matches.map(choice => choice.name), ["Item"]);
  assert.equal(regions.companion.matches[0].example, join(pkg, example));
  assert.equal(regions.companion.matches[0].visibility, "independent");
  assert.deepEqual(regions.companion.alternatives.map(choice => choice.name), ["Tabs"]);
  for (const task of ["A manager compares deliveries", "Inspecting related records"]) {
    assert.deepEqual(select("--record-detail", task).regions.companion.matches.map(entry => entry.name), ["Item"]);
  }
});

test("one record page returns its nested views and complete example even without task matches", t => {
  const { install, select, pkg } = consumer(t);
  const proposal = {
    base: { Content: "Show one record" },
    whenNeeded: { Tabs: "Switch tasks" },
    views: { details: { Section: "Facts" }, related: { List: "Browse" } }
  };
  const page = {
    id: "item-detail", workspace: "Workspace",
    regions: { page: { role: "item-detail", structure: ["Content"], proposal, examples: ["Content"], choices: ["Tabs"] } },
    components: {
      Content: { subject: "the page", example: "examples/Page.vue" },
      Tabs: { tasks: ["switch"], subject: "tasks" }
    }
  };
  install({ catalog: [composition, page] });
  const result = select("--item-detail", "Review one record");
  assert.equal(result.workspace, "Workspace");
  assert.equal(result.layout, undefined);
  assert.deepEqual(result.proposal, { page: proposal });
  assert.deepEqual(Object.keys(result.regions), ["page"]);
  assert.deepEqual(result.regions.page.matches, []);
  assert.equal(result.regions.page.examples[0].example, join(pkg, "examples/Page.vue"));
  assert.equal(select("--item-detail", "Switch tasks").regions.page.matches[0].name, "Tabs");
  assert.deepEqual(Object.keys(select("--record-detail", "Inspect").regions), ["companion"]);
});

test("a missing page proposal never falls back to a panel and mixed page and pane flags fail", t => {
  const { install, run, select } = consumer(t);
  install();
  const missing = select("--item-detail", "Inspect");
  assert.equal(missing.status, "unavailable");
  assert.match(missing.reason, /item-detail/);
  assert.match(run("--item-detail", " ").stderr, /Supply/);
  for (const flag of ["--record-detail", "--collection"]) {
    const result = run("--item-detail", "Read", flag, "Inspect");
    assert.equal(result.status, 1);
    assert.match(result.stderr, /--item-detail alone/);
  }
});

test("the installed proposal precedes matches and stays scoped even with no keywords", t => {
  const { install, select } = consumer(t);
  install();
  assert.equal(select("--record-detail", "Inspect").proposal, undefined);
  const catalog = structuredClone(composition);
  const primary = { base: { List: "Browse the records" }, whenNeeded: { Table: "Compare columns" } };
  const companion = {
    base: { Panel: "Inspect the selection" },
    whenNeeded: { Item: "Show an associated object" },
    comparison: { use: "Item", when: "Keep details visible", alternatives: { Tabs: "Switch views" } }
  };
  catalog.regions.primary.proposal = primary;
  catalog.regions.companion.proposal = companion;
  install({ catalog });
  const both = select("--collection", "Compare records", "--record-detail", "Compare records");
  assert.deepEqual(both.proposal, { primary, companion });
  assert.ok(Object.keys(both).indexOf("proposal") < Object.keys(both).indexOf("regions"));
  assert.deepEqual(both.regions.primary.matches.map(x => x.name), ["Table"]);
  assert.deepEqual(both.regions.companion.matches.map(x => x.name), ["Item"]);
  const detail = select("--record-detail", "Read a summary");
  assert.equal(detail.layout, undefined);
  assert.deepEqual(detail.proposal, { companion });
  assert.deepEqual(detail.regions.companion.matches, []);
  assert.deepEqual(select("--collection", "Read").proposal, { primary });
});

test("regional examples survive missing vocabulary without manufacturing task matches", t => {
  const { install, select, run, pkg } = consumer(t);
  const catalog = structuredClone(composition);
  catalog.components.List = { subject: "records", example: "examples/Browse.vue" };
  catalog.components.Facts = { tasks: ["facts"], subject: "labeled values", example: "examples/Details.vue" };
  catalog.regions.primary.examples = ["List"];
  catalog.regions.companion.choices.push("Facts");
  catalog.regions.companion.examples = ["Facts", "Item"];
  install({ catalog });
  const { primary, companion } = select("--collection", "Browse", "--record-detail", "Compare shipments").regions;
  assert.deepEqual(primary.matches, []);
  assert.deepEqual(primary.examples.map(e => e.example), [join(pkg, "examples/Browse.vue")]);
  assert.deepEqual(companion.examples, [
    { name: "Facts", subject: "labeled values", example: join(pkg, "examples/Details.vue") },
    { name: "Item", subject: "records", example: join(pkg, example) }
  ]);
  assert.deepEqual(companion.matches.map(e => e.name), ["Item"]);
  assert.equal(companion.matches[0].example, undefined);
  const scoped = select("--record-detail", "Show facts").regions;
  assert.equal(scoped.primary, undefined);
  assert.deepEqual(scoped.companion.matches.map(e => e.name), ["Facts"]);
  assert.deepEqual(scoped.companion.examples, companion.examples);
  catalog.regions.primary.examples = ["Table"];
  install({ catalog });
  assert.match(run("--collection", "Browse").stderr, /Missing regional example for Table/);
  assert.deepEqual(select("--record-detail", "Compare").regions.companion.examples, companion.examples);
});

test("peer views keep Tabs and a scoped request does not introduce a page layout", t => {
  const { install, select } = consumer(t);
  install();
  const { layout, regions } = select("--record-detail", "Switch between Overview and Subjects");
  assert.equal(layout, undefined);
  assert.equal(regions.primary, undefined);
  assert.deepEqual(regions.companion.matches.map(choice => choice.name), ["Tabs"]);
  assert.deepEqual(select("--record-detail", "Export history").regions.companion.matches, []);
  assert.deepEqual(select("--record-detail", "Inspect records and switch views").regions.companion.alternatives, []);
});

test("unavailable packages are distinct from broken inputs and stale catalogs", t => {
  const { install, select, run } = consumer(t);
  const args = ["--record-detail", "inspect"];
  assert.equal(select(...args).status, "unavailable");
  install({ legacy: true });
  assert.match(select(...args).reason, /no component catalog/);
  assert.match(run("--record-detail", " ").stderr, /Supply/);
  for (const options of [{ packageVersion: "2.0.0" }, { schemaVersion: 2 }]) {
    install(options);
    const result = run(...args);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /mismatched component catalog/);
  }
});
