// Checks that the Bugspray plugin installs cleanly in Claude Code and Codex:
// both manifests agree, both marketplaces point at the plugin, every skill is named
// after its directory, and every relative link in a skill resolves inside the plugin.
//   tsx scripts/plugin-package-self-check.ts
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pluginDir = path.join(root, "plugins/bugspray");
const readJson = (file: string) => JSON.parse(readFileSync(path.join(root, file), "utf8"));

const claude = readJson("plugins/bugspray/.claude-plugin/plugin.json");
const codex = readJson("plugins/bugspray/.codex-plugin/plugin.json");
assert.equal(claude.name, "bugspray");
assert.equal(codex.name, "bugspray");
assert.equal(claude.version, undefined, "Claude Code tracks the plugin by commit; a fixed version would pin users to a stale copy");
assert.match(codex.version, /^\d+\.\d+\.\d+$/, "Codex plugin version is plain semver; bump it when the skills change");

const claudeMarket = readJson(".claude-plugin/marketplace.json");
const codexMarket = readJson(".agents/plugins/marketplace.json");
assert.equal(claudeMarket.name, "bugspray");
assert.equal(codexMarket.name, "bugspray");
const claudeEntry = claudeMarket.plugins.find((plugin: { name: string }) => plugin.name === "bugspray");
const codexEntry = codexMarket.plugins.find((plugin: { name: string }) => plugin.name === "bugspray");
assert.equal(path.resolve(root, claudeEntry.source), pluginDir);
assert.equal(path.resolve(root, codexEntry.source.path), pluginDir);

const mcp = readJson("plugins/bugspray/.mcp.json");
assert.equal(mcp.mcpServers.bugspray.url, "https://mcp.bugspray.io/mcp");

const skillsDir = path.join(pluginDir, "skills");
const markdownFiles: string[] = [];
const walk = (dir: string) => {
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) walk(full);
    else if (entry.endsWith(".md")) markdownFiles.push(full);
  }
};
walk(skillsDir);

for (const skill of readdirSync(skillsDir)) {
  const file = path.join(skillsDir, skill, "SKILL.md");
  assert.ok(existsSync(file), `${skill} has a SKILL.md`);
  const name = /^---\n(?:.*\n)*?name:\s*(.+)\n/.exec(readFileSync(file, "utf8"))?.[1]?.trim();
  assert.equal(name, skill, `skills/${skill}/SKILL.md is named ${skill}`);
}

const broken: string[] = [];
for (const file of markdownFiles) {
  const text = readFileSync(file, "utf8");
  for (const [, target] of text.matchAll(/\]\(([^)\s]+)\)/g)) {
    if (/^[a-z]+:/i.test(target) || target.startsWith("#")) continue;
    const resolved = path.resolve(path.dirname(file), decodeURIComponent(target.split("#")[0]));
    if (!resolved.startsWith(pluginDir + path.sep)) broken.push(`${path.relative(root, file)} -> ${target} (leaves the plugin)`);
    else if (!existsSync(resolved)) broken.push(`${path.relative(root, file)} -> ${target} (missing)`);
  }
}
assert.deepEqual(broken, [], `skill links must resolve inside the plugin:\n${broken.join("\n")}`);

// The review skill's helpers are also published as an npm package, so a repository's tests import them at a pinned
// version instead of copying the skill. It ships the plugin's own files and carries the plugin's version.
const reviewDir = "plugins/bugspray/skills/review-ui-before-push";
const reviewPackage = readJson(`${reviewDir}/package.json`);
assert.equal(reviewPackage.name, "@esconsulting-io/bugspray-ui-review");
assert.equal(reviewPackage.version, codex.version, "the review helpers package carries the Codex plugin version; bump both together");
assert.equal(reviewPackage.publishConfig?.registry, "https://npm.pkg.github.com");
const exportTargets = Object.values(reviewPackage.exports as Record<string, string | Record<string, string>>)
  .flatMap((target) => typeof target === "string" ? [target] : Object.values(target))
  .map((target) => target.replace(/^\.\//, ""));
for (const file of [...exportTargets, ...reviewPackage.files]) {
  assert.ok(existsSync(path.join(root, reviewDir, file)), `${reviewDir}/${file} exists`);
}
for (const target of exportTargets) {
  assert.ok(reviewPackage.files.includes(target), `the review helpers package ships ${target}, which it exports`);
}

console.log(`plugin package ok: Codex version ${codex.version}, ${readdirSync(skillsDir).length} skills, ${markdownFiles.length} markdown files checked, ${reviewPackage.name} ${reviewPackage.version}`);
