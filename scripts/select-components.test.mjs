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
  function install({ legacy = false, schemaVersion = 1, packageVersion = "1.0.0" } = {}) {
    mkdirSync(join(pkg, "examples"), { recursive: true });
    const exports = { "./package.json": "./package.json" };
    if (!legacy) {
      exports["./catalog.json"] = "./catalog.json";
      exports["./" + example] = "./" + example;
      writeFileSync(join(pkg, example), "<template />");
      writeFileSync(join(pkg, "catalog.json"), JSON.stringify({
        schemaVersion, packageName: name, packageVersion, compositions: [composition]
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
