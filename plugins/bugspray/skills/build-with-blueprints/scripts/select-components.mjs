import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { parseArgs } from "node:util";

const packageName = "@esconsulting-io/acorn-ui-vue";
const local = createRequire(join(process.cwd(), "package.json"));
const readJson = file => JSON.parse(readFileSync(file, "utf8"));

function mentions(words, task) {
  const present = task + (task.endsWith("ch") ? "es" : "s");
  return words.has(task) || words.has(present) || words.has(task.replace(/e$/, "") + "ing");
}

function regionExamples(components, region) {
  return (region.examples ?? []).map(name => {
    const choice = components[name];
    if (!choice?.example) throw new Error(`Missing regional example for ${name}`);
    return { name, subject: choice.subject, example: local.resolve(`${packageName}/${choice.example}`) };
  });
}

function recordScreen(catalog, task) {
  const tree = catalog.recordTree;
  const decisions = tree ? undefined : catalog.recordDecisions;
  const layouts = {};
  for (const { id, workspace, layout, regions, components } of catalog.compositions) {
    if (id !== "collection-detail" && id !== "item-detail") continue;
    const parts = {};
    for (const [key, region] of Object.entries(regions)) {
      parts[key] = {
        structure: region.structure,
        examples: regionExamples(components, region).map(entry => entry.example),
        ...(!tree && !decisions && region.proposal ? { proposal: region.proposal } : {})
      };
    }
    layouts[id] = { workspace, layout, regions: parts };
  }
  if (!Object.keys(layouts).length) return { status: "unavailable", reason: "No record layouts in this catalog." };
  return { status: "available", packageName, packageVersion: catalog.packageVersion, task, tree, decisions, layouts };
}

function selectRegion(composition, region, task) {
  const words = new Set(task.toLowerCase().match(/[a-z]+/g));
  const components = composition.components;
  const examples = regionExamples(components, region);
  const matches = [];
  const alternatives = new Set();
  for (const name of region.choices) {
    const choice = components[name];
    if (!choice?.tasks?.length) throw new Error(`Missing task vocabulary for ${name}`);
    const matched = choice.tasks.filter(word => mentions(words, word));
    if (!matched.length) continue;
    const { tasks, alternatives: nearby = [], example, ...details } = choice;
    for (const other of nearby) alternatives.add(other);
    const match = { name, matched, ...details };
    if (example && !region.examples?.includes(name)) match.example = local.resolve(`${packageName}/${example}`);
    matches.push(match);
  }
  for (const match of matches) alternatives.delete(match.name);
  return {
    role: region.role, task, structure: region.structure, examples, matches,
    alternatives: [...alternatives].map(name => {
      const { subject, visibility, placement } = components[name];
      return { name, subject, visibility, placement };
    })
  };
}

function selectComponents() {
  const { values } = parseArgs({
    options: { task: { type: "string" }, collection: { type: "string" }, "record-detail": { type: "string" }, "item-detail": { type: "string" } }
  });
  if (!Object.keys(values).length || Object.values(values).some(task => !task.trim())) {
    throw new Error('Supply --task "brief" for a record screen, or a scoped --collection, --record-detail or --item-detail task.');
  }
  if (values.task && Object.keys(values).length !== 1) {
    throw new Error("Use --task alone to consider both layouts.");
  }
  const fullPage = Object.hasOwn(values, "item-detail");
  if (fullPage && Object.keys(values).length !== 1) {
    throw new Error("Use --item-detail alone. Its proposal includes any collections inside the record page.");
  }

  let manifest;
  try {
    manifest = readJson(local.resolve(`${packageName}/package.json`));
  } catch (error) {
    if (error.code === "MODULE_NOT_FOUND") return { status: "unavailable", reason: `${packageName} is not installed here.` };
    throw error;
  }
  if (!manifest.exports?.["./catalog.json"]) {
    return { status: "unavailable", reason: `${packageName}@${manifest.version} has no component catalog.` };
  }
  const catalog = readJson(local.resolve(`${packageName}/catalog.json`));
  if (catalog.schemaVersion !== 1 || catalog.packageName !== packageName || catalog.packageVersion !== manifest.version) {
    throw new Error(`Unsupported or mismatched component catalog for ${packageName}@${manifest.version}`);
  }
  if (values.task) return recordScreen(catalog, values.task);
  const id = fullPage ? "item-detail" : "collection-detail";
  const composition = catalog.compositions.find(entry => entry.id === id);
  if (!composition) return { status: "unavailable", reason: `No ${id} composition in this catalog.` };
  const proposal = {};
  const regions = {};
  for (const [pane, region] of Object.entries(composition.regions)) {
    if (!Object.hasOwn(values, region.role)) continue;
    if (region.proposal) proposal[pane] = region.proposal;
    regions[pane] = selectRegion(composition, region, values[region.role]);
  }
  if (Object.keys(regions).length !== Object.keys(values).length) throw new Error(`Missing requested region in ${id} catalog.`);
  const wholePage = fullPage || Object.keys(regions).length > 1;
  return {
    status: "available", packageName, packageVersion: manifest.version,
    ...(wholePage ? { workspace: composition.workspace, layout: composition.layout } : {}),
    ...(Object.keys(proposal).length ? { proposal } : {}),
    regions
  };
}

try {
  console.log(JSON.stringify(selectComponents(), null, 2));
} catch (error) {
  console.error(`Component selection failed. ${error.message}`);
  process.exitCode = 1;
}
