import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
// @ts-expect-error The plugin script is dependency-free JavaScript without declarations.
import { parseRepositoryUrl, projectLinkProblem } from "../plugins/bugspray/scripts/describe-ui-change.mjs";
import { UI_REVIEW_PROJECT_LINK_PATH, uiReviewProjectLinkSchema, uiReviewProjectLinkSnippet } from "../apps/shared/design-rule-sets.js";
import { selectUiRulesInputSchema } from "../apps/shared/ui-review.js";

// describe-ui-change.mjs: the project link and origin repository it prints next to `change`, and the errors that
// tell an agent exactly how to create the project link.
const script = path.resolve(import.meta.dirname, "../plugins/bugspray/scripts/describe-ui-change.mjs");
const vue = (body: string) => `<script setup lang="ts">\nimport { AcornButton } from '@esconsulting-io/acorn-ui-vue'\n</script>\n<template>\n  ${body}\n</template>\n`;
const directories: string[] = [];

/** A scratch repository on main with `files` committed, then src/views/Webhooks.vue edited in the working tree. */
function repository({ files = {}, origin }: { files?: Record<string, string>; origin?: string }) {
  const directory = mkdtempSync(path.join(tmpdir(), "bugspray-project-link-"));
  directories.push(directory);
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Bugspray", "-c", "user.email=self-check@bugspray.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: directory, encoding: "utf8" });
  git("init", "--quiet", "--initial-branch=main");
  for (const [file, content] of Object.entries({ "src/views/Webhooks.vue": vue("<h1>Webhooks</h1>"), ...files })) {
    mkdirSync(path.dirname(path.join(directory, file)), { recursive: true });
    writeFileSync(path.join(directory, file), content);
  }
  git("add", ".");
  git("commit", "--quiet", "-m", "base");
  if (origin) git("remote", "add", "origin", origin);
  writeFileSync(path.join(directory, "src/views/Webhooks.vue"), vue("<h1>Webhooks</h1><AcornTable />"));
  return directory;
}

/** Runs the CLI with the process cwd (no --cwd), as the skill does. */
function run(cwd: string) {
  const result = spawnSync(process.execPath, [script, "--base", "main"], { cwd, encoding: "utf8" });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

const link = (value: unknown) => ({ [UI_REVIEW_PROJECT_LINK_PATH]: typeof value === "string" ? value : JSON.stringify(value) });

try {
  // Found from a subdirectory: the git toplevel decides, not the cwd. Project and origin repository sit next to change.
  const linked = repository({ files: link(JSON.parse(uiReviewProjectLinkSnippet("web-app"))), origin: "git@github.com:esconsulting-io/syncly-next.git" });
  const ok = run(path.join(linked, "src/views"));
  assert.equal(ok.status, 0, ok.stderr);
  const output = JSON.parse(ok.stdout);
  assert.deepEqual(output, {
    project: "web-app",
    repository: "esconsulting-io/syncly-next",
    change: { changedFiles: ["src/views/Webhooks.vue"], components: ["Button", "Table"], surfaces: ["table"], detections: [
      { kind: "component", name: "Button", file: "src/views/Webhooks.vue", line: 2, match: "import { AcornButton }" },
      { kind: "component", name: "Table", file: "src/views/Webhooks.vue", line: 5, match: "<AcornTable>" },
      { kind: "surface", name: "table", via: "Table", file: "src/views/Webhooks.vue", line: 5, match: "<AcornTable>" }
    ] }
  });
  assert.deepEqual(Object.keys(output), ["project", "repository", "change"]);
  selectUiRulesInputSchema.parse(output);

  // No origin: repository is omitted with a note, and the output still parses.
  const unlinkedOrigin = run(repository({ files: link({ version: 1, project: "web-app" }) }));
  assert.equal(unlinkedOrigin.status, 0, unlinkedOrigin.stderr);
  assert.equal(JSON.parse(unlinkedOrigin.stdout).repository, undefined);
  assert.match(unlinkedOrigin.stderr, /no origin remote; omitting repository/);
  selectUiRulesInputSchema.parse(JSON.parse(unlinkedOrigin.stdout));

  // An unparseable origin with credentials: omitted, and the credentials never reach stderr.
  const secret = run(repository({ files: link({ version: 1, project: "web-app" }), origin: "https://user:s3cret@gitlab.example.com/group/sub/app.git" }));
  assert.equal(secret.status, 0, secret.stderr);
  assert.equal(JSON.parse(secret.stdout).repository, undefined);
  assert.match(secret.stderr, /origin https:\/\/gitlab\.example\.com\/group\/sub\/app\.git is not a GitHub owner\/name URL/);
  assert.ok(!`${secret.stderr}${secret.stdout}`.includes("s3cret") && !secret.stderr.includes("user:"), "Credentials are never printed");

  // Missing project link: non-zero, nothing on stdout, and the file to write plus where to find the key.
  const missing = run(repository({ origin: "git@github.com:o/n.git" }));
  assert.notEqual(missing.status, 0);
  assert.equal(missing.stdout, "");
  assert.match(missing.stderr, /No project link: .*\.bugspray\/ui-review\.json does not exist/);
  assert.ok(missing.stderr.includes(`{\n  "version": 1,\n  "project": "<project key>"\n}`), missing.stderr);
  assert.match(missing.stderr, /Call list_ui_review_projects on the Bugspray MCP server to find the project key \(or create the project in Bugspray Settings → UI review\), commit the file, and rerun this script\./);

  // Each invalid project link names its specific problem, then the same instructions.
  const invalid: Array<[string, unknown, RegExp]> = [
    ["bad JSON", "{ \"version\": 1, project: web }", /\.bugspray\/ui-review\.json is not valid JSON/],
    ["rules key", { version: 1, project: "web-app", rules: [] }, /unexpected key "rules"\. The project link holds only "version" and "project"; rules live in Bugspray Settings, not the repository\./],
    ["version 2", { version: 2, project: "web-app" }, /has "version": 2\. Set "version": 1\./],
    ["invalid key", { version: 1, project: "Web App" }, /invalid project key "Web App"\. A project key is 1-80 characters: a lowercase letter or digit, then lowercase letters, digits, dots, underscores or hyphens/]
  ];
  for (const [name, value, problem] of invalid) {
    const result = run(repository({ files: link(value) }));
    assert.notEqual(result.status, 0, name);
    assert.equal(result.stdout, "", name);
    assert.match(result.stderr, problem, `${name}: ${result.stderr}`);
    assert.match(result.stderr, /"project": "<project key>"/, name);
    assert.match(result.stderr, /list_ui_review_projects/, name);
  }

  // Remote URL parsing, including credential stripping; anything else is undefined.
  const urls: Array<[string, string | undefined]> = [
    ["git@github.com:o/n.git", "o/n"],
    ["git@github.com:esconsulting-io/syncly-next", "esconsulting-io/syncly-next"],
    ["https://github.com/o/n", "o/n"],
    ["https://github.com/o/n.git", "o/n"],
    ["https://github.com/o/n/", "o/n"],
    ["https://user:token@github.com/o/n", "o/n"],
    ["https://x-access-token:ghs_abc@github.com/o/n.git\n", "o/n"],
    ["ssh://git@github.com/o/n.git", "o/n"],
    ["ssh://git@github.com:22/o/n.git", "o/n"],
    ["https://GitHub.com/O.rg/N_ame.js.git", "O.rg/N_ame.js"],
    ["https://gitlab.com/o/n.git", undefined],
    ["https://github.com/o", undefined],
    ["https://github.com/o/n/tree/main", undefined],
    ["file:///tmp/o/n.git", undefined],
    ["/tmp/o/n.git", undefined],
    ["", undefined]
  ];
  for (const [url, expected] of urls) {
    assert.equal(parseRepositoryUrl(url), expected, url);
    if (expected) selectUiRulesInputSchema.shape.repository.parse(expected);
  }

  // Parity: the dependency-free validator accepts exactly what uiReviewProjectLinkSchema accepts.
  const links: unknown[] = [
    { version: 1, project: "web-app" }, { project: "a", version: 1 }, { version: 1, project: "a.b_c-9" }, { version: 1, project: "a".repeat(80) },
    null, [], "x", 1, true, {}, { version: 1 }, { project: "web-app" }, { version: "1", project: "web-app" }, { version: 2, project: "web-app" },
    { version: 1, project: 5 }, { version: 1, project: "" }, { version: 1, project: "a".repeat(81) }, { version: 1, project: "Web App" },
    { version: 1, project: "-web" }, { version: 1, project: "web/app" }, { version: 1, project: "web-app", rules: [] }, { version: 1, project: "web-app", extra: undefined }
  ];
  for (const value of links) {
    assert.equal(projectLinkProblem(value) === undefined, uiReviewProjectLinkSchema.safeParse(value).success, JSON.stringify(value) ?? String(value));
  }
  assert.match(projectLinkProblem({ version: 2, project: "Web App", rules: [] }), /unexpected key "rules"/, "Unexpected keys are reported first");

  console.log("describe-ui-change self-check passed");
} finally {
  for (const directory of directories) rmSync(directory, { recursive: true, force: true });
}
