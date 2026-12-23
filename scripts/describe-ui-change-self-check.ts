// describe-ui-change.mjs: the project link and origin repository it prints next to `change` (and the errors that
// tell an agent exactly how to create the project link), project detection settings, the Acorn fallback (pinned to
// the pre-settings golden output), lint package versions, apps at the repository root and in a subdirectory with
// their own `.bugspray/`, and that its output selects the right rules.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { UI_REVIEW_PROJECT_LINK_PATH, uiReviewProjectLinkSchema, uiReviewProjectLinkSnippet } from "../apps/shared/design-rule-sets.js";
import { designRuleManifestSchema, ruleSelectionChangeSchema, type DesignRule, type RuleSelectionChange } from "../apps/shared/design-rules.js";
import { ACORN_DETECTION as SHARED_ACORN_DETECTION, ACORN_LINT_PACKAGE, resolveUiChangeDetection, type UiChangeDetectionResponse } from "../apps/shared/ui-change-detection.js";
import { selectUiRulesInputSchema } from "../apps/shared/ui-review.js";
import { DEFAULT_SIGNIFICANT_COMPONENTS, MAX_APP_MAP_REGIONS } from "../apps/shared/app-map.js";
import { selectDesignRules, type LoadedManifest } from "../apps/server/src/design-rule-selection.js";
// @ts-expect-error The plugin script is dependency-free JavaScript without declarations.
import { DEFAULT_SIGNIFICANT_COMPONENTS as SCRIPT_SIGNIFICANT, MAX_APP_MAP_REGIONS as SCRIPT_MAX_REGIONS, appMapProblem, ACORN_DETECTION, ACORN_LINT_PACKAGE as SCRIPT_LINT_PACKAGE, acornAliases, componentsIn, defaultWarning, installedVersion, minimumOf, parseRepositoryUrl, projectLinkProblem, projectRoot, readProjectLink, resolveDetection, SURFACES } from "../plugins/bugspray/skills/review-ui-before-push/scripts/describe-ui-change.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const script = path.join(root, "plugins/bugspray/skills/review-ui-before-push/scripts/describe-ui-change.mjs");
const golden = JSON.parse(readFileSync(path.join(root, "scripts/fixtures/describe-ui-change-acorn.json"), "utf8")) as {
  base: Record<string, string>; head: Record<string, string>;
  expected: { change: Record<string, unknown>; perFile: Record<string, string[]> };
};
const directories: string[] = [];
const linkFiles = (value: unknown) => ({ [UI_REVIEW_PROJECT_LINK_PATH]: typeof value === "string" ? value : JSON.stringify(value) });
const scratch = () => { const directory = mkdtempSync(path.join(tmpdir(), "describe-ui-change-")); directories.push(directory); return directory; };
const write = (directory: string, files: Record<string, string>) => {
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(directory, file)), { recursive: true });
    writeFileSync(path.join(directory, file), text);
  }
};
/** A repository linked to `project` with a GitHub origin, `base` committed and `head` written on top, uncommitted. */
const repo = (base: Record<string, string>, head: Record<string, string>, project = "web") => {
  const directory = scratch();
  base = { ...linkFiles({ version: 1, project }), ...base };
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=x", "-c", "user.email=x@x", "-c", "commit.gpgsign=false", ...args], { cwd: directory, stdio: "ignore" });
  git("init", "-q");
  write(directory, base);
  git("add", "-A");
  git("commit", "-qm", "base");
  git("remote", "add", "origin", `git@github.com:example/${project}.git`);
  write(directory, head);
  return directory;
};
const describe = (cwd: string, detection?: unknown, extra: string[] = []) => {
  const args = [script, "--base", "HEAD", "--cwd", cwd, ...extra];
  if (detection !== undefined) {
    const file = path.join(scratch(), "detection.json");
    writeFileSync(file, JSON.stringify(detection));
    args.push("--detection", file);
  }
  const result = spawnSync(process.execPath, args, { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout) as { project: string; repository: string; change: RuleSelectionChange };
  const change = output.change;
  assert.deepEqual(Object.keys(output), ["project", "repository", "change"]);
  // e. Every output is a valid select_ui_rules change, and with the linked project a valid select_ui_rules input.
  assert.deepEqual(ruleSelectionChangeSchema.parse(change), change);
  selectUiRulesInputSchema.parse(output);
  return { project: output.project, repository: output.repository, change, stderr: result.stderr };
};
const pick = (change: Record<string, unknown>) => ({ changedFiles: change.changedFiles, components: change.components, surfaces: change.surfaces, styleChanged: change.styleChanged });
const manifest = (rules: unknown[]): LoadedManifest => ({ repository: null, path: null, provenance: "submitted", manifest: designRuleManifestSchema.parse({ version: 1, owner: "fixture", rules }) });
const rule = (id: string, appliesTo: DesignRule["appliesTo"], extra: Record<string, unknown> = { enforcement: "agent", agent: { check: "Inspect it." } }) =>
  ({ id, summary: id, source: "rules.md", priority: "P2", appliesTo, ...extra });
const selectedIds = (manifests: LoadedManifest[], change: RuleSelectionChange) => {
  const selection = selectDesignRules(manifests, change);
  return (["lint", "probe", "judge", "agent"] as const).flatMap(tier => selection[tier].map(item => item.id)).sort();
};

// The project link and the origin repository.
const vue = (body: string) => `<script setup lang="ts">\nimport { AcornButton } from '@esconsulting-io/acorn-ui-vue'\n</script>\n<template>\n  ${body}\n</template>\n`;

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

try {
  // Found from a subdirectory without its own project link: the git toplevel decides, not the cwd. Project and origin repository sit next to change.
  // Without --detection the Acorn fallback warning names the linked project and the get_ui_change_detection call to make.
  const linked = repository({ files: linkFiles(JSON.parse(uiReviewProjectLinkSnippet("web-app"))), origin: "git@github.com:esconsulting-io/syncly-next.git" });
  const ok = run(path.join(linked, "src/views"));
  assert.equal(ok.status, 0, ok.stderr);
  const output = JSON.parse(ok.stdout);
  assert.deepEqual(output, {
    project: "web-app",
    repository: "esconsulting-io/syncly-next",
    change: {
      // Only the edited line counts: the unchanged AcornButton import is not part of this change.
      changedFiles: ["src/views/Webhooks.vue"], components: ["Table"], surfaces: ["table"],
      detections: [
        { kind: "component", name: "Table", file: "src/views/Webhooks.vue", line: 5, match: "<AcornTable>" },
        { kind: "surface", name: "table", via: "Table", file: "src/views/Webhooks.vue", line: 5, match: "<AcornTable>" }
      ],
      lintPackages: [{ name: ACORN_LINT_PACKAGE, version: null, source: "missing" }],
      detectionSource: { source: "default", preset: "acorn", warning: defaultWarning("web-app", { passed: false }), scope: "changed_lines" }
    }
  });
  assert.match(output.change.detectionSource.warning, /^No UI change detection settings were passed for project web-app, .* Call get_ui_change_detection with project "web-app" and pass its response with --detection;/);
  assert.ok(ok.stderr.includes(output.change.detectionSource.warning), ok.stderr);
  assert.deepEqual(Object.keys(output), ["project", "repository", "change"]);
  selectUiRulesInputSchema.parse(output);

  // No origin: repository is omitted with a note, and the output still parses.
  const unlinkedOrigin = run(repository({ files: linkFiles({ version: 1, project: "web-app" }) }));
  assert.equal(unlinkedOrigin.status, 0, unlinkedOrigin.stderr);
  assert.equal(JSON.parse(unlinkedOrigin.stdout).repository, undefined);
  assert.match(unlinkedOrigin.stderr, /no origin remote; omitting repository/);
  selectUiRulesInputSchema.parse(JSON.parse(unlinkedOrigin.stdout));

  // An unparseable origin with credentials: omitted, and the credentials never reach stderr.
  const secret = run(repository({ files: linkFiles({ version: 1, project: "web-app" }), origin: "https://user:s3cret@gitlab.example.com/group/sub/app.git" }));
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
    const result = run(repository({ files: linkFiles(value) }));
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


  // b. The script's preset is the shared one, and SURFACES stays the Acorn surface map.
  assert.deepEqual(ACORN_DETECTION, SHARED_ACORN_DETECTION);
  assert.equal(SCRIPT_LINT_PACKAGE, ACORN_LINT_PACKAGE);
  assert.deepEqual(SURFACES, SHARED_ACORN_DETECTION.surfaces);
  assert.deepEqual(resolveUiChangeDetection({ preset: "acorn" }), ACORN_DETECTION);

  // b. Acorn parity with the pre-settings script: per file, with no settings, with {preset: "acorn"}, and with the resolved preset.
  for (const [file, expected] of Object.entries(golden.expected.perFile)) {
    assert.deepEqual([...componentsIn(golden.head[file]) as Set<string>].sort(), expected, file);
    assert.deepEqual([...componentsIn(golden.head[file], ACORN_DETECTION) as Set<string>].sort(), expected, file);
  }
  const acornRepo = repo(golden.base, golden.head);
  const fallback = describe(acornRepo);
  assert.deepEqual(pick(fallback.change), golden.expected.change);
  for (const settings of [{ preset: "acorn" }, ACORN_DETECTION, { project: "web", configured: true, detection: ACORN_DETECTION, lintPackages: [], notices: [] }]) {
    const { change, stderr } = describe(acornRepo, settings);
    assert.deepEqual(pick(change), golden.expected.change);
    assert.deepEqual(change.detectionSource, { source: "project", preset: "acorn", scope: "changed_lines" });
    assert.equal(stderr, "");
  }

  // c. Missing settings never pass silently: a warning in the JSON and on stderr, for no flag and for detection: null.
  assert.equal(fallback.change.detectionSource?.source, "default");
  assert.equal(fallback.change.detectionSource?.preset, "acorn");
  assert.equal(fallback.change.detectionSource?.warning, defaultWarning("web", { passed: false }));
  assert.match(fallback.change.detectionSource?.warning ?? "", /were passed for project web, .*Call get_ui_change_detection with project "web"/);
  assert(fallback.stderr.includes(fallback.change.detectionSource!.warning!));
  // Called as a library without a linked project, the warning cannot name one.
  assert.match(resolveDetection(undefined).meta.warning, /^No UI change detection settings for this project, /);
  // The longest project key still fits detectionSource.warning (500 characters) in either form.
  for (const passed of [false, true]) ruleSelectionChangeSchema.parse({ changedFiles: ["a.vue"], detectionSource: { source: "default", preset: "acorn", warning: defaultWarning("a".repeat(80), { passed }) } });
  // Without settings the preset's lint package is reported (missing here); no lockfile, no package manager.
  assert.deepEqual(fallback.change.lintPackages, [{ name: ACORN_LINT_PACKAGE, version: null, source: "missing" }]);
  assert.equal(fallback.change.packageManager, undefined);
  const unconfigured: UiChangeDetectionResponse = { project: "web", configured: false, detection: null, lintPackages: [], notices: ["Project web has no change detection settings."] };
  const nullDetection = describe(acornRepo, unconfigured);
  assert.deepEqual(pick(nullDetection.change), golden.expected.change);
  assert.equal(nullDetection.change.detectionSource?.source, "default");
  assert.equal(nullDetection.change.detectionSource?.warning, defaultWarning("web"));
  assert.match(nullDetection.change.detectionSource?.warning ?? "", /for project web, .*Configure component sources and surfaces in Bugspray Settings/);
  assert(nullDetection.stderr.includes(nullDetection.change.detectionSource!.warning!));
  assert(nullDetection.stderr.includes("Project web has no change detection settings."));
  assert.equal(nullDetection.change.lintPackages, undefined, "the response's (empty) lintPackages wins");

  // a. A non-Acorn design system: tag prefix, kebab tags, unprefixed named imports, subpath imports, custom surfaces.
  const acme = {
    preset: null,
    componentSources: [{ packages: ["@acme/ui"], tagPrefix: "Acme", namePrefix: null }],
    surfaces: { grid: ["Grid"], modal: ["Modal"], wizard: ["WizardStep"], "date-picker": ["DatePicker"], table: ["Table"] }
  };
  const acmeRepo = repo({ "package.json": JSON.stringify({ name: "acme-app", packageManager: "pnpm@9.12.0" }) }, {
    "src/Orders.tsx": [
      `import { Grid, Modal, type GridColumn, useTheme } from "@acme/ui";`,
      `import type { ModalProps } from "@acme/ui";`,
      `import { WizardStep as Step } from "@acme/ui/wizard";`,
      `import { Table } from "@acme/ui-legacy";`,
      `import { AcornDataTable } from "@esconsulting-io/acorn-ui-vue";`,
      `export const Orders = () => <AcmeGrid><acme-date-picker value="now"></acme-date-picker><AcornTable /></AcmeGrid>;`
    ].join("\n"),
    "pnpm-lock.yaml": "lockfileVersion: '9.0'\n\npackages:\n\n  '@acme/ui-lint@1.2.0':\n    resolution: {integrity: sha512-x}\n\nsnapshots:\n\n  '@acme/ui-lint@1.2.0(eslint@9.0.0)': {}\n  typescript-eslint@8.0.0: {}\n"
  }, "acme");
  const response: UiChangeDetectionResponse = { project: "acme", configured: true, detection: acme, lintPackages: ["@acme/ui-lint", "@acme/missing-lint"], notices: [] };
  const custom = describe(acmeRepo, response);
  assert.equal(custom.project, "acme");
  assert.deepEqual(custom.change.components, ["DatePicker", "Grid", "Modal", "WizardStep"]);
  assert.deepEqual(custom.change.surfaces, ["grid", "modal", "wizard", "date-picker"]);
  assert.deepEqual(custom.change.detectionSource, { source: "project", preset: null, scope: "changed_lines" });
  assert.equal(custom.stderr, "");
  // Detections cite the custom source's own tags and imports, and each surface points at its implying component.
  assert.deepEqual(custom.change.detections, [
    { kind: "component", name: "DatePicker", file: "src/Orders.tsx", line: 6, match: "<acme-date-picker>" },
    { kind: "component", name: "Grid", file: "src/Orders.tsx", line: 1, match: "import { Grid }" },
    { kind: "component", name: "Grid", file: "src/Orders.tsx", line: 6, match: "<AcmeGrid>" },
    { kind: "component", name: "Modal", file: "src/Orders.tsx", line: 1, match: "import { Modal }" },
    { kind: "component", name: "WizardStep", file: "src/Orders.tsx", line: 3, match: "import { WizardStep as Step }" },
    { kind: "surface", name: "grid", via: "Grid", file: "src/Orders.tsx", line: 1, match: "import { Grid }" },
    { kind: "surface", name: "modal", via: "Modal", file: "src/Orders.tsx", line: 1, match: "import { Modal }" },
    { kind: "surface", name: "wizard", via: "WizardStep", file: "src/Orders.tsx", line: 3, match: "import { WizardStep as Step }" },
    { kind: "surface", name: "date-picker", via: "DatePicker", file: "src/Orders.tsx", line: 6, match: "<acme-date-picker>" }
  ]);
  // The bare detection object describes the same components; it names no lint packages.
  const bare = describe(acmeRepo, acme);
  assert.deepEqual(pick(bare.change), pick(custom.change));
  assert.equal(bare.change.lintPackages, undefined);
  // Example tags in comments are not usages: script comments, HTML comments, and a skill's own documented examples.
  const commented = repo({}, {
    "src/Notes.vue": "<template>\n  <!-- <AcornDialog> was here -->\n  <p>Don't // stop</p>\n  <AcornSwitch />\n</template>\n<script setup lang=\"ts\">\n// import { AcornTable } from \"@esconsulting-io/acorn-ui-vue\";\nconst label = \"<AcornPanel> in a string\";\n</script>\n",
    ".agents/skills/review/scripts/describe.mjs": "// Matches `<AcornButton>` and `<acorn-confirmation-dialog>`.\n/* import { AcornDrawer } from \"@esconsulting-io/acorn-ui-vue\" */\nexport const x = 1;\n"
  });
  const commentedChange = describe(commented).change;
  assert.deepEqual(commentedChange.components, ["Panel", "Switch"]);
  assert.deepEqual(commentedChange.surfaces, ["settings"]);
  // Only components on changed lines count, plus the elements enclosing them. Siblings elsewhere in the file and
  // unchanged imports do not; a pure deletion counts the element it was deleted from.
  const page = (dialogText: string, extra = "") => `<script setup lang="ts">\nimport { AcornButton, AcornTable } from "@esconsulting-io/acorn-ui-vue";\n</script>\n<template>\n  <AcornTable :rows="rows" />\n  <AcornConfirmationDialog title="Delete">\n    <p>${dialogText}</p>\n${extra}  </AcornConfirmationDialog>\n  <AcornButton>Save</AcornButton>\n</template>\n`;
  const scoped = describe(repo({ "src/Page.vue": page("Delete it?") }, { "src/Page.vue": page("Delete this webhook?") })).change;
  assert.deepEqual(scoped.components, ["ConfirmationDialog"]);
  assert.deepEqual(scoped.surfaces, ["dialog"]);
  assert.deepEqual(scoped.detections?.filter(item => item.kind === "component"), [{ kind: "component", name: "ConfirmationDialog", file: "src/Page.vue", line: 6, match: "<AcornConfirmationDialog>" }]);
  const deleted = describe(repo({ "src/Page.vue": page("Delete it?", "    <p>Gone</p>\n") }, { "src/Page.vue": page("Delete it?") })).change;
  assert.deepEqual(deleted.components, ["ConfirmationDialog"]);
  // A new (untracked) file is changed throughout.
  assert.deepEqual(describe(repo({}, { "src/Page.vue": page("Delete it?") })).change.components, ["Button", "ConfirmationDialog", "Table"]);
  // A namePrefix drops imports without it.
  assert.deepEqual([...componentsIn(`import { AcmeGrid, Modal } from "@acme/ui";`, { ...acme, componentSources: [{ packages: ["@acme/*"], tagPrefix: null, namePrefix: "Acme" }] }) as Set<string>], ["Grid"]);

  const acmeRules = manifest([
    rule("acme/grid-rows-open-records", { components: ["Grid"] }),
    rule("acme/modal-traps-focus", { surfaces: ["modal"] }),
    rule("acme/wizard-keeps-progress", { surfaces: ["wizard"] }),
    rule("acorn/table-rows-open-records", { surfaces: ["table"] }),
    rule("acorn/dialog-confirms", { components: ["ConfirmationDialog"], surfaces: ["dialog"] }),
    rule("acme/grid-lint", { components: ["Grid"] }, { enforcement: "lint", lint: { tool: "eslint", rule: "acme/grid-headers", introducedIn: { package: "@acme/ui-lint", version: "1.3.0" } } }),
    rule("acme/modal-lint", { surfaces: ["modal"] }, { enforcement: "lint", lint: { tool: "eslint", rule: "acme/modal-title", introducedIn: { package: "@acme/missing-lint", version: "0.1.0" } } }),
    rule("acme/current-lint", { components: ["Grid"] }, { enforcement: "lint", lint: { tool: "eslint", rule: "acme/grid-keys", introducedIn: { package: "@acme/ui-lint", version: "1.2.0" } } })
  ]);
  assert.deepEqual(selectedIds([acmeRules], custom.change),
    ["acme/current-lint", "acme/grid-lint", "acme/grid-rows-open-records", "acme/modal-lint", "acme/modal-traps-focus", "acme/wizard-keeps-progress"]);
  // The same repository on the Acorn fallback sees only the stray Acorn usage, not the Acme screen.
  assert.deepEqual(describe(acmeRepo).change.components, ["DataTable", "Table"]);

  // d. Lint versions: the lockfile's older version, a missing package, and select_ui_rules marking both upgrade_required.
  assert.deepEqual(custom.change.lintPackages, [
    { name: "@acme/ui-lint", version: "1.2.0", source: "lockfile" },
    { name: "@acme/missing-lint", version: null, source: "missing" }
  ]);
  assert.equal(custom.change.packageManager, "pnpm");
  const lint = selectDesignRules([acmeRules], custom.change).lint;
  const byId = Object.fromEntries(lint.map(item => [item.id, item]));
  assert.equal(byId["acme/grid-lint"].status, "upgrade_required");
  assert.deepEqual((byId["acme/grid-lint"].instructions as { upgrade: unknown }).upgrade,
    { package: "@acme/ui-lint", installed: "1.2.0", required: "1.3.0", command: "pnpm add --save-dev @acme/ui-lint@^1.3.0" });
  assert.equal(byId["acme/modal-lint"].status, "upgrade_required");
  assert.equal((byId["acme/modal-lint"].instructions as { upgrade: { installed: unknown } }).upgrade.installed, null);
  assert.equal(byId["acme/current-lint"].status, undefined);
  // A range without a version (a workspace link) is unknown to Bugspray, not missing: never upgrade_required.
  const workspaceLinked = { ...custom.change, lintPackages: [{ name: "@acme/ui-lint", version: "workspace:*", source: "package.json" as const }] };
  assert.deepEqual(ruleSelectionChangeSchema.parse(workspaceLinked), workspaceLinked);
  assert.equal(selectDesignRules([acmeRules], workspaceLinked).lint.find(item => item.id === "acme/grid-lint")?.status, undefined);

  // Lockfile formats, node_modules and declared ranges, read without dependencies.
  const lockfiles: [Record<string, string>, unknown][] = [
    [{ "pnpm-lock.yaml": "packages:\n  /@acme/ui-lint/1.0.4:\n    resolution: {}\n  /@acme/ui-lint-extra/0.1.0:\n    resolution: {}\n" }, { version: "1.0.4", source: "lockfile" }],
    [{ "pnpm-lock.yaml": "packages:\n  /@acme/ui-lint@1.1.0:\n    resolution: {}\n  /@acme/ui-lint@1.0.9(eslint@9.0.0):\n    resolution: {}\n" }, { version: "1.0.9", source: "lockfile" }],
    [{ "package-lock.json": JSON.stringify({ lockfileVersion: 3, packages: { "": {}, "node_modules/@acme/ui-lint": { version: "2.0.0" }, "apps/web/node_modules/@acme/ui-lint": { version: "1.9.0" } } }) }, { version: "1.9.0", source: "lockfile" }],
    [{ "package-lock.json": JSON.stringify({ lockfileVersion: 1, dependencies: { "@acme/ui-lint": { version: "1.4.0" } } }) }, { version: "1.4.0", source: "lockfile" }],
    [{ "yarn.lock": `# yarn lockfile v1\n\n"@acme/ui-lint-extra@^3.0.0":\n  version "3.0.0"\n\n"@acme/ui-lint@^1.5.0", "@acme/ui-lint@^1.5.1":\n  version "1.5.2"\n  resolved "x"\n` }, { version: "1.5.2", source: "lockfile" }],
    [{ "yarn.lock": `__metadata:\n  version: 8\n\n"@acme/ui-lint@npm:^1.6.0":\n  version: 1.6.3\n  resolution: "@acme/ui-lint@npm:1.6.3"\n` }, { version: "1.6.3", source: "lockfile" }],
    [{ "bun.lock": `{\n  "lockfileVersion": 1,\n  "packages": {\n    "@acme/ui-lint": ["@acme/ui-lint@1.7.1", "", {}, "sha512-x"],\n  },\n}\n` }, { version: "1.7.1", source: "lockfile" }],
    [{ "node_modules/@acme/ui-lint/package.json": JSON.stringify({ version: "1.8.0" }) }, { version: "1.8.0", source: "node_modules" }],
    [{ "package.json": JSON.stringify({ workspaces: ["packages/*"], devDependencies: { "@acme/ui-lint": "^1.9" } }), "packages/web/package.json": JSON.stringify({ devDependencies: { "@acme/ui-lint": "~1.8.5 || ^2" } }) }, { version: "1.8.5", source: "package.json" }],
    [{ "package.json": "{}", "pnpm-workspace.yaml": "packages:\n  - 'apps/*'\nonlyBuiltDependencies:\n  - esbuild\n", "apps/web/package.json": JSON.stringify({ dependencies: { "@acme/ui-lint": ">=1.2.3 <2" } }) }, { version: "1.2.3", source: "package.json" }],
    [{ "package.json": JSON.stringify({ devDependencies: { "@acme/ui-lint": "workspace:*" } }) }, { version: "workspace:*", source: "package.json" }],
    [{ "package.json": JSON.stringify({ workspaces: { packages: ["packages/lint"] } }), "packages/lint/package.json": JSON.stringify({ name: "@acme/ui-lint", version: "1.3.1" }) }, { version: "1.3.1", source: "package.json" }],
    [{ "package.json": JSON.stringify({ devDependencies: { eslint: "^9" } }) }, { version: null, source: "missing" }]
  ];
  for (const [files, expected] of lockfiles) {
    const directory = scratch();
    write(directory, files);
    assert.deepEqual(installedVersion(directory, "@acme/ui-lint"), expected, Object.keys(files).join(", "));
  }
  assert.deepEqual(["^0.85.2", "1", "1.2.x", ">=2.0.0-beta.1", "latest", "*"].map(range => minimumOf(range)), ["0.85.2", "1.0.0", "1.2.0", "2.0.0-beta.1", null, null]);

  // Malformed settings fail with a descriptive error instead of falling back.
  const bad = spawnSync(process.execPath, [script, "--base", "HEAD", "--cwd", acornRepo, "--detection", "-"], { encoding: "utf8", input: JSON.stringify({ componentSources: [{ packages: [], tagPrefix: null, namePrefix: null }], surfaces: {} }) });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /componentSources\[0\] needs a package pattern or a tag prefix/);
  const stdin = spawnSync(process.execPath, [script, "--base", "HEAD", "--cwd", acmeRepo, "--detection", "-"], { encoding: "utf8", input: JSON.stringify(response) });
  assert.equal(stdin.status, 0, stdin.stderr);
  assert.deepEqual(JSON.parse(stdin.stdout).change, custom.change);

  // Settings read for a different project than the link still apply, with a note naming the linked project.
  const mismatched = describe(acornRepo, response);
  assert.deepEqual(mismatched.change.detectionSource, { source: "project", preset: null, scope: "changed_lines" });
  assert.match(mismatched.stderr, /--detection is get_ui_change_detection's response for project acme, but \.bugspray\/ui-review\.json links project web\. Call get_ui_change_detection with project "web"\./);

  assert.deepEqual(SCRIPT_SIGNIFICANT, [...DEFAULT_SIGNIFICANT_COMPONENTS], "The plugin's significant components mirror apps/shared/app-map.ts.");
  assert.equal(SCRIPT_MAX_REGIONS, MAX_APP_MAP_REGIONS, "The plugin's region limit mirrors apps/shared/app-map.ts.");
  const sizedMap = (count: number) => ({ version: 1, regions: Array.from({ length: count }, (_, i) => ({ id: `r${i}`, name: `Region ${i}`, kind: "page", view: "/", files: ["src/App.vue"] })) });
  assert.equal(appMapProblem(sizedMap(MAX_APP_MAP_REGIONS)), undefined, "a map at the region limit is valid");
  assert.match(appMapProblem(sizedMap(MAX_APP_MAP_REGIONS + 1)) ?? "", new RegExp(`must list 1 to ${MAX_APP_MAP_REGIONS} regions`));
  // The app map: targets per region mode, consumers reached through a shared definition, context gaps for
  // significant components in unmapped files, and an invalid map treated as absent with a note.
  const appMap = {
    version: 1,
    regions: [
      { id: "questions-collection", name: "Questions collection", kind: "collection", view: "/lab/evals?tab=sets", files: ["src/lab/QuestionSetDetail.vue"], facts: { columns: "question-turns" } },
      { id: "question-editor", name: "Question editor", kind: "drawer", view: "/lab/evals?tab=sets", parent: "questions-collection", files: ["src/lab/EvaluationSetEditor.vue"], declaredIn: "src/lib/routed-views.ts",
        modes: [{ id: "existing-question", name: "Existing question", facts: { saves: "itself" } }, { id: "set-draft", name: "Question-set draft", facts: { saves: "parent-draft" } }] },
      { id: "attempt-results", name: "Attempt results", kind: "report", view: "/lab/evals?tab=results", files: ["src/lab/Results.vue"], facts: { columns: "question-turns" } }
    ],
    shared: [{ id: "question-turns", name: "Question turns", kind: "column-set", files: ["src/lib/question-columns.ts"], consumers: ["questions-collection", "attempt-results"] }]
  };
  const drawer = (body: string) => `<script setup lang="ts">\nimport { AcornDrawer, AcornTable } from '@esconsulting-io/acorn-ui-vue'\n</script>\n<template>\n  ${body}\n</template>\n`;
  const mapBase = {
    ".bugspray/app-map.json": JSON.stringify(appMap),
    "src/lab/EvaluationSetEditor.vue": drawer("<AcornDrawer>old</AcornDrawer>"),
    "src/lab/question-columns-user.vue": drawer("<p>x</p>"),
    "src/lib/question-columns.ts": "export const columns = ['question'];\n",
    "src/cost/CostOverview.vue": drawer("<p>cost</p>")
  };
  const mapped = describe(repo(mapBase, {
    "src/lab/EvaluationSetEditor.vue": drawer("<AcornDrawer>new footer</AcornDrawer>"),
    "src/lib/question-columns.ts": "export const columns = ['question', 'expected'];\n",
    "src/cost/CostOverview.vue": drawer("<AcornTable />")
  }));
  assert.deepEqual(mapped.change.appMap, { path: ".bugspray/app-map.json", regions: 3 });
  assert.deepEqual(mapped.change.targets?.map(target => [target.region, target.mode?.id ?? null, target.facts, target.via?.shared ?? null]), [
    // Sorted by view, then region, then mode.
    ["attempt-results", null, { columns: "question-turns" }, "question-turns"],
    ["question-editor", "existing-question", { saves: "itself" }, null],
    ["question-editor", "set-draft", { saves: "parent-draft" }, null],
    ["questions-collection", null, { columns: "question-turns" }, "question-turns"]
  ]);
  assert.equal(mapped.change.targets?.find(target => target.region === "question-editor")?.declaredIn, "src/lib/routed-views.ts");
  // The Table on a changed line in an unmapped file is a gap; the Drawer is in a mapped file, so it is not.
  assert.deepEqual(mapped.change.contextGaps, [{ component: "Table", file: "src/cost/CostOverview.vue", line: 5, missing: "No region or shared definition in the app map lists this file." }]);
  // Through the engine: the save rule lands on the mode that owns the save, the hand-off rule on the other.
  const mapRules = manifest([
    rule("drawers/floating-save-bar", { regions: [{ kind: "drawer", facts: { saves: "itself" } }] }),
    rule("drawers/hand-off", { regions: [{ kind: "drawer", facts: { saves: "parent-draft" } }] }),
    rule("collections/filters", { regions: [{ kind: "collection" }] }),
    rule("reports/axis", { regions: [{ kind: "chart" }] })
  ]);
  assert.deepEqual(selectedIds([mapRules], mapped.change), ["collections/filters", "drawers/floating-save-bar", "drawers/hand-off"]);
  // The same change without the map keeps every region rule.
  const withoutMap = { ...mapped.change, appMap: undefined, targets: undefined, contextGaps: undefined };
  assert.deepEqual(selectedIds([mapRules], withoutMap), ["collections/filters", "drawers/floating-save-bar", "drawers/hand-off", "reports/axis"]);

  // A Table in a shared definition's file reaches its consumers as targets and is not a gap.
  const sharedTableMap = { ...appMap, shared: [...appMap.shared, { id: "question-table", name: "Question table", kind: "table", files: ["src/lab/QuestionTable.vue"], consumers: ["questions-collection"] }] };
  const sharedTable = describe(repo({ ...mapBase, ".bugspray/app-map.json": JSON.stringify(sharedTableMap), "src/lab/QuestionTable.vue": drawer("<p>x</p>") },
    { "src/lab/QuestionTable.vue": drawer("<AcornTable />") }));
  assert.deepEqual(sharedTable.change.targets?.map(target => [target.region, target.via?.shared ?? null]), [["questions-collection", "question-table"]]);
  assert.equal(sharedTable.change.contextGaps, undefined, "a component in a shared definition's file is not a context gap");

  const broken = describe(repo({ ...mapBase, ".bugspray/app-map.json": JSON.stringify({ ...appMap, regions: [{ ...appMap.regions[1], parent: "nowhere" }] }) },
    { "src/lab/EvaluationSetEditor.vue": drawer("<AcornDrawer>new</AcornDrawer>") }));
  assert.equal(broken.change.appMap, undefined);
  assert.equal(broken.change.targets, undefined);
  assert.match(broken.stderr, /app-map\.json: regions\[0\]\.parent names unknown region "nowhere"\. Continuing without the app map/);

  // Apps in one repository: the platform at the root (its own link and map), web/ with its own .bugspray/ and
  // lockfile, and apps/admin, a workspace member with a link but no lockfile, locked by the root's workspace.
  const lintLock = (version: string) => `lockfileVersion: '9.0'\npackages:\n  '${ACORN_LINT_PACKAGE}@${version}':\n    resolution: {}\n`;
  const region = (id: string, file: string) => ({ id, name: id, kind: "drawer", view: "/editor", files: [file] });
  const monorepo = repo({
    "package.json": JSON.stringify({ name: "platform", packageManager: "pnpm@9.12.0", devDependencies: { [ACORN_LINT_PACKAGE]: "^0.3.0" } }),
    "pnpm-lock.yaml": lintLock("0.4.0"),
    ".bugspray/app-map.json": JSON.stringify({ version: 1, regions: [region("platform-editor", "web/src/lab/EvaluationSetEditor.vue")] }),
    "server/main.py": "print('a')\n",
    "web/.bugspray/ui-review.json": JSON.stringify({ version: 1, project: "web" }),
    "web/.bugspray/app-map.json": JSON.stringify({ version: 1, regions: [region("question-editor", "src/lab/EvaluationSetEditor.vue")] }),
    "web/package.json": JSON.stringify({ name: "web", devDependencies: { [ACORN_LINT_PACKAGE]: "^0.6.0" } }),
    "web/package-lock.json": JSON.stringify({ lockfileVersion: 3, packages: { "": {}, [`node_modules/${ACORN_LINT_PACKAGE}`]: { version: "0.6.1" } } }),
    "web/src/lab/EvaluationSetEditor.vue": drawer("<AcornDrawer>old</AcornDrawer>"),
    "apps/admin/.bugspray/ui-review.json": JSON.stringify({ version: 1, project: "admin" }),
    "apps/admin/package.json": JSON.stringify({ name: "admin", devDependencies: { [ACORN_LINT_PACKAGE]: "^0.5.0" } }),
    "apps/admin/src/Users.vue": drawer("<p>users</p>")
  }, {
    "server/main.py": "print('b')\n",
    "web/src/lab/EvaluationSetEditor.vue": drawer("<AcornDrawer>new</AcornDrawer>"),
    "web/src/new/Untracked.vue": drawer("<AcornTable />"),
    "apps/admin/src/Users.vue": drawer("<AcornTable />")
  }, "platform");

  // From anywhere inside web/: its own project, with paths, the map, --screen-file and versions relative to web/.
  const webRoot = realpathSync(path.join(monorepo, "web"));
  assert.equal(projectRoot(path.join(monorepo, "web/src/lab")), webRoot);
  assert.deepEqual(readProjectLink(path.join(monorepo, "web/src/lab")), { version: 1, project: "web" });
  const web = describe(path.join(monorepo, "web/src/lab"), undefined, ["--screen", "/editor", "--screen-file", "src/lab/EvaluationSetEditor.vue"]);
  assert.equal(web.project, "web");
  assert.equal(web.repository, "example/platform", "the origin is the repository's, whichever app is described");
  assert.deepEqual(web.change.changedFiles, ["src/lab/EvaluationSetEditor.vue", "src/new/Untracked.vue"], "only web/'s files, relative to web/");
  assert.deepEqual(web.change.components, ["Drawer", "Table"]);
  assert.deepEqual(web.change.screen, { name: "/editor", file: "src/lab/EvaluationSetEditor.vue" });
  assert.ok(web.change.detections?.every(detection => detection.file.startsWith("src/")), JSON.stringify(web.change.detections));
  assert.deepEqual(web.change.appMap, { path: ".bugspray/app-map.json", regions: 1 });
  assert.deepEqual(web.change.targets?.map(target => target.region), ["question-editor"], "web/'s own map, not the root's");
  // The new file is unmapped, so its components are gaps; the mapped editor's Drawer is not.
  assert.deepEqual(web.change.contextGaps?.map(gap => [gap.component, gap.file]), [["Drawer", "src/new/Untracked.vue"], ["Table", "src/new/Untracked.vue"]]);
  assert.deepEqual(web.change.lintPackages, [{ name: ACORN_LINT_PACKAGE, version: "0.6.1", source: "lockfile" }], "web/'s own lockfile");
  assert.equal(web.change.packageManager, "npm");
  // A repository-relative --screen-file is outside web/'s paths.
  const outside = spawnSync(process.execPath, [script, "--base", "HEAD", "--cwd", webRoot, "--screen", "/editor", "--screen-file", "web/src/lab/EvaluationSetEditor.vue"], { encoding: "utf8" });
  assert.notEqual(outside.status, 0);
  assert.match(outside.stderr, /--screen-file web\/src\/lab\/EvaluationSetEditor\.vue is neither a changed file nor a file in the project at /);

  // A workspace member without a lockfile reads the workspace's lockfile and package manager at the git toplevel.
  const admin = describe(path.join(monorepo, "apps/admin"));
  assert.equal(admin.project, "admin");
  assert.deepEqual(admin.change.changedFiles, ["src/Users.vue"]);
  assert.equal(admin.change.appMap, undefined, "the root's map belongs to the root's project");
  assert.deepEqual(admin.change.lintPackages, [{ name: ACORN_LINT_PACKAGE, version: "0.4.0", source: "lockfile" }]);
  assert.equal(admin.change.packageManager, "pnpm");

  // From the root, or a directory without its own link: the root's project sees every file, repository-relative.
  for (const cwd of [monorepo, path.join(monorepo, "server")]) {
    assert.equal(projectRoot(cwd), realpathSync(monorepo));
    const platform = describe(cwd);
    assert.equal(platform.project, "platform");
    assert.deepEqual(platform.change.changedFiles, ["apps/admin/src/Users.vue", "server/main.py", "web/src/lab/EvaluationSetEditor.vue", "web/src/new/Untracked.vue"]);
    assert.deepEqual(platform.change.targets?.map(target => target.region), ["platform-editor"]);
    assert.deepEqual(platform.change.lintPackages, [{ name: ACORN_LINT_PACKAGE, version: "0.4.0", source: "lockfile" }]);
  }

  // Acorn from npmjs (@es-agentflow) is the same Acorn: its imports are components, and a lint package installed under
  // either scope satisfies a rule that names the other.
  assert.deepEqual([...componentsIn("<script setup lang=\"ts\">\nimport { AcornDrawer } from '@es-agentflow/acorn-ui-vue'\n</script>\n", ACORN_DETECTION) as Set<string>], ["Drawer"]);
  assert.deepEqual(acornAliases("@esconsulting-io/acorn-ui-lint"), ["@es-agentflow/acorn-ui-lint"]);
  assert.deepEqual(acornAliases("@es-agentflow/acorn-ui-lint"), ["@esconsulting-io/acorn-ui-lint"]);
  assert.deepEqual(acornAliases("@acme/acorn-ui-lint"), []);
  assert.deepEqual(acornAliases("@esconsulting-io/bugspray-ui-review"), []);
  const npmAcornLock = JSON.stringify({ lockfileVersion: 3, packages: { "": {}, "node_modules/@es-agentflow/acorn-ui-lint": { version: "0.87.122" } } });
  const npmAcorn = describe(repo({ "package-lock.json": npmAcornLock, "src/App.vue": vue("<p>a</p>") }, { "src/App.vue": vue("<AcornTable />") }));
  assert.deepEqual(npmAcorn.change.lintPackages, [{ name: ACORN_LINT_PACKAGE, version: "0.87.122", source: "lockfile" }]);
  const npmAcornRule = describe(repo({ "package-lock.json": npmAcornLock, "src/App.vue": vue("<p>a</p>") }, { "src/App.vue": vue("<AcornTable />") }),
    { project: "web", configured: true, detection: ACORN_DETECTION, lintPackages: ["@es-agentflow/acorn-ui-lint", "@acme/ui-lint"], notices: [] });
  assert.deepEqual(npmAcornRule.change.lintPackages, [
    { name: "@es-agentflow/acorn-ui-lint", version: "0.87.122", source: "lockfile" },
    { name: "@acme/ui-lint", version: null, source: "missing" }
  ]);
} finally {
  for (const directory of directories) rmSync(directory, { recursive: true, force: true });
}
console.log("describe-ui-change self-check passed");
