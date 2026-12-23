import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { chromium, expect, type Locator, type Page, type Route } from "@playwright/test";
import { withCatalogServer } from "../../server/src/catalog-api-self-check.js";
import { jsonRequest } from "../../server/src/self-check-utils.js";
import type {
  DesignRuleMutation, EnvironmentUiReviewProject, ProjectDesignRuleList, RuleRevision, RuleSetExportState, RuleSetSummary, StoredDesignRule, UiReviewProject, UiReviewProjectList
} from "../../shared/design-rule-sets.js";
import type { DesignRule } from "../../shared/design-rules.js";

// Setup: pnpm exec playwright install chromium
// Drives Settings → UI review and /next/rules with synthetic data only, against two backends in one invocation:
// - real: the actual server and design rule routes, seeded through public APIs, with a synthetic
//   BUGSPRAY_UI_REVIEW_PROJECTS so the environment fallback shows until a project exists;
// - mock: a stateful, contract-typed fake of the design rule routes for states the server cannot produce locally
//   (GitHub export drift, lost responses), plus the 390px layout check. The rest of that app is the real server.
// DESIGN_RULES_API=real or =mock runs one of them.
const screenshots = process.env.DESIGN_RULES_QA_OUTPUT || path.join(tmpdir(), "bugspray-design-rules-qa");
const backendNames = (process.env.DESIGN_RULES_API ?? "real,mock").split(",").map((name) => name.trim()).filter(Boolean);
await mkdir(screenshots, { recursive: true });


const now = "2026-11-18T10:00:00.000Z";
const author = "user:synthetic";
type Request = { method: string; path: string; body: Record<string, unknown> };

/* ----------------------------------------------------------------------------------------------
 * Contract-shaped fake of the design rule API
 * -------------------------------------------------------------------------------------------- */

function judgeRule(id: string, summary: string, components: string[] = ["Dialog"]): DesignRule {
  return { id, summary, source: "design/rules.md#dialogs", priority: "P1", appliesTo: { components, surfaces: ["dialog"] }, enforcement: "judge", judge: { criterion: "Dialogs name their primary action.", requiredText: ["dialog-title"] } };
}
const lintRule: DesignRule = { id: "color/no-raw-hex", summary: "Use color tokens instead of raw hex values.", source: "design/color.md", priority: "P2", appliesTo: { css: true }, enforcement: "lint", lint: { tool: "stylelint", rule: "acorn/no-raw-hex" } };
const probeExplanation = "Pressing Escape closes a dialog and puts you back where you were. Keyboard users are never stuck in a dialog. For example, Escape on a delete confirmation returns focus to the Delete button.";
const probeRule: DesignRule = { id: "dialogs/escape-closes", summary: "Escape closes a dialog and returns focus.", explanation: probeExplanation, source: "design/rules.md#escape", priority: "P0", appliesTo: { components: ["Dialog"], surfaces: ["dialog"] }, enforcement: "probe", probe: { id: "dialog-escape", steps: "Open the dialog and press Escape." } };
const tableRule: DesignRule = { id: "tables/numeric-alignment", summary: "Numbers align to the end of table cells.", source: "design/tables.md", priority: "P3", appliesTo: { components: ["Table"], surfaces: ["table"] }, enforcement: "agent", agent: { check: "Inspect numeric columns." } };

class DesignRuleFake {
  readonly requests: Request[] = [];
  /** Fails the next matching mutation once: an ambiguous 503 or a version conflict. */
  readonly failNext = new Map<string, "unavailable" | "conflict">();
  projects: UiReviewProject[] = [];
  environment: EnvironmentUiReviewProject[] = [{ key: "legacy-web", manifests: [{ repository: "example/web", repositoryId: 11, path: "design/rules.json", commit: "a".repeat(40) }], legacyRuleCount: 3, clefMinConfidence: 0.8 }];
  revisions: RuleRevision[] = [];
  rules = new Map<string, StoredDesignRule[]>();
  ruleSets: RuleSetSummary[];
  exportStates: Record<string, RuleSetExportState>;
  private sequence = 0;

  constructor() {
    const set = (id: string, name: string, repository: RuleSetSummary["repository"]): RuleSetSummary => ({
      id, name, description: null, owner: name, repository, version: 1, headRevisionId: null, ruleCount: 0, author, createdAt: now, updatedAt: now,
      export: { status: repository ? "never_exported" : "not_bound", lastExport: null }, projects: [], capabilities: { canEdit: true, canAdminister: true }
    });
    this.ruleSets = [
      set("rs-core", "core", { repository: "example/design", repositoryId: 7, path: "rules/core.json" }),
      set("rs-app", "app", { repository: "example/web", repositoryId: 11, path: "design/rules.json", branch: "main" }),
      set("rs-tokens", "tokens", { repository: "example/design", repositoryId: 7, path: "rules/tokens.json" })
    ];
    const lastExport = { revisionId: "rev-1", commit: "b".repeat(40), blobSha: "c".repeat(40), branch: "main", exportedAt: now, author };
    this.exportStates = {
      "rs-core": { status: "repository_changed", lastExport, repository: { commit: "d".repeat(40), blobSha: "e".repeat(40), checkedAt: now } },
      "rs-app": { status: "in_sync", lastExport, repository: { commit: "b".repeat(40), blobSha: "c".repeat(40), checkedAt: now } },
      "rs-tokens": { status: "behind", lastExport, repository: { commit: "b".repeat(40), blobSha: "c".repeat(40), checkedAt: now } }
    };
    this.seed("rs-core", [judgeRule("dialogs/primary-action", "Dialogs name their primary action."), probeRule, lintRule]);
    this.seed("rs-app", [judgeRule("dialogs/primary-action", "App dialogs end with a verb.", ["Modal"]), tableRule]);
  }

  private seed(ruleSet: string, rules: DesignRule[]) {
    for (const rule of rules) this.record(ruleSet, "import", rule.id, null, rule);
  }

  private ref(ruleSet: string) {
    const found = this.ruleSets.find((candidate) => candidate.id === ruleSet || candidate.name === ruleSet);
    assert.ok(found, `unknown rule set ${ruleSet}`);
    return { id: found.id, name: found.name };
  }

  /** Appends a revision and applies it, as the server does for every change. */
  private record(ruleSet: string, operation: RuleRevision["operation"], ruleId: string, before: DesignRule | null, after: DesignRule | null, restoredFrom: string | null = null) {
    const id = `rev-${++this.sequence}`;
    const keys = [...new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})])];
    const diff = before && after ? keys.filter((key) => JSON.stringify((before as Record<string, unknown>)[key]) !== JSON.stringify((after as Record<string, unknown>)[key]))
      .map((key) => ({ path: key, before: (before as Record<string, unknown>)[key], after: (after as Record<string, unknown>)[key] })) : [];
    this.revisions.unshift({ id, ruleSet: this.ref(ruleSet), sequence: this.sequence, operation, author, createdAt: now, restoredFrom, source: null, changes: [{ ruleId, before, after, diff }] });
    const list = (this.rules.get(ruleSet) ?? []).filter((stored) => stored.rule.id !== ruleId);
    if (after) list.push({ ruleSet: this.ref(ruleSet), rule: after, revisionId: id, author, updatedAt: now });
    this.rules.set(ruleSet, list);
    const summary = this.ruleSets.find((candidate) => candidate.id === ruleSet)!;
    summary.ruleCount = list.length;
    summary.headRevisionId = id;
    return id;
  }

  /** Content of a rule as of a revision: the newest change to it at or before that revision. */
  private asOf(ruleSet: string, ruleId: string, revisionId: string) {
    const target = this.revisions.find((revision) => revision.id === revisionId);
    const change = this.revisions.filter((revision) => revision.ruleSet.id === ruleSet && target && revision.sequence <= target.sequence)
      .flatMap((revision) => revision.changes.filter((entry) => entry.ruleId === ruleId).map((entry) => ({ revision, entry })))[0];
    return change?.entry.after ? { rule: change.entry.after, revisionId: change.revision.id } : null;
  }

  private projectRules(project: UiReviewProject): ProjectDesignRuleList {
    const seen = new Map<string, { id: string; name: string }>();
    const items = [...project.ruleSets].sort((a, b) => a.position - b.position).flatMap((ruleSet) => (this.rules.get(ruleSet.id) ?? []).map((stored) => {
      const hiddenBy = seen.get(stored.rule.id) ?? null;
      if (!hiddenBy) seen.set(stored.rule.id, { id: ruleSet.id, name: ruleSet.name });
      return { ...stored, position: ruleSet.position, hiddenBy };
    }));
    return { project, items, capabilities: { canEdit: true } };
  }

  private list(): UiReviewProjectList {
    return {
      source: this.projects.length ? "database" : this.environment.length ? "environment" : "none",
      projects: this.projects,
      environment: { configured: this.environment.length > 0, valid: true, projects: this.environment },
      capabilities: { canAdminister: true }
    };
  }

  async handle(route: Route) {
    const request = route.request();
    const url = new URL(request.url());
    // Split before decoding: rule IDs arrive as one %2F-encoded segment.
    const segments = url.pathname.split("/").filter(Boolean).slice(1).map(decodeURIComponent);
    const method = request.method();
    const body = (request.postData() ? request.postDataJSON() : {}) as Record<string, unknown>;
    const key = `${method} ${segments.join("/")}`;
    if (method !== "GET") this.requests.push({ method, path: segments.join("/"), body });
    const failure = method === "GET" ? undefined : [...this.failNext.keys()].find((pattern) => new RegExp(pattern).test(key));
    if (failure) {
      const kind = this.failNext.get(failure)!;
      this.failNext.delete(failure);
      return kind === "unavailable"
        ? route.fulfill({ status: 503, json: { error: "Synthetic lost response" } })
        : route.fulfill({ status: 409, json: { error: "This rule changed since you opened it.", code: "version_conflict", conflict: { currentRevisionId: "rev-elsewhere" } } });
    }
    const reply = (json: unknown, status = 200) => route.fulfill({ status, json });
    const missing = () => reply({ error: "Not found", code: "not_found" }, 404);
    const [area, first, second, third, fourth] = segments;

    if (area === "ui-review") {
      if (segments.length === 2 && method === "GET") return reply(this.list());
      if (segments.length === 2 && method === "POST") {
        const project: UiReviewProject = {
          id: `project-${this.projects.length + 1}`, key: String(body.key), name: String(body.name), version: 1, author, createdAt: now, updatedAt: now,
          clefMinConfidence: (body.clefMinConfidence as number | null) ?? null, repositories: [],
          changeDetection: (body.changeDetection as UiReviewProject["changeDetection"]) ?? null,
          ruleSets: (body.ruleSets as string[]).map((id, position) => ({ ...this.ref(id), position }))
        };
        this.projects.push(project);
        return reply({ result: { projectId: project.id, key: project.key, revisionId: null, version: 1 }, replayed: false }, 201);
      }
      const project = this.projects.find((candidate) => candidate.key === second);
      if (!project) return missing();
      if (third === "rules") return reply(this.projectRules(project));
      if (method === "PATCH") {
        // Only the fields present change, as on the server: the rule editor's new-set path sends ruleSets alone.
        if (body.expectedVersion !== project.version) return reply({ error: "This project changed since you opened it.", code: "version_conflict", conflict: { currentVersion: project.version } }, 409);
        if ("name" in body) project.name = String(body.name);
        if ("clefMinConfidence" in body) project.clefMinConfidence = body.clefMinConfidence as number | null;
        if ("changeDetection" in body) project.changeDetection = body.changeDetection as UiReviewProject["changeDetection"];
        if ("ruleSets" in body) project.ruleSets = (body.ruleSets as string[]).map((id, position) => ({ ...this.ref(id), position }));
        project.version += 1;
        return reply({ result: { projectId: project.id, key: project.key, revisionId: null, version: project.version }, replayed: false });
      }
      return reply(project);
    }

    if (!first) return reply({ items: this.ruleSets, capabilities: { canAdminister: true } });
    if (first === "import" && method === "POST") return reply({ result: { ruleSetId: "rs-app", revisionId: null, version: 1 }, replayed: false });
    const ruleSet = this.ref(first).id;
    if (second === "export-status") return reply(this.exportStates[ruleSet]);
    if (second === "revisions" && !third) return reply({ ruleSet: this.ref(ruleSet), items: this.revisions.filter((revision) => revision.ruleSet.id === ruleSet && revision.changes.some((change) => change.ruleId === url.searchParams.get("ruleId"))), nextCursor: null });
    if (second === "revisions" && fourth === "restore") {
      const ruleId = String(body.ruleId);
      const content = this.asOf(ruleSet, ruleId, third);
      const current = this.rules.get(ruleSet)!.find((stored) => stored.rule.id === ruleId) ?? null;
      const revisionId = this.record(ruleSet, "restore", ruleId, current?.rule ?? null, content?.rule ?? null, third);
      return reply({ result: { ruleSetId: ruleSet, ruleId, revisionId, version: 1 }, replayed: false });
    }
    if (second === "rules" && third) {
      const current = this.rules.get(ruleSet)!.find((stored) => stored.rule.id === third);
      if (method === "GET") {
        const revisionId = url.searchParams.get("revisionId");
        const exact = revisionId ? this.asOf(ruleSet, third, revisionId) : current;
        return exact ? reply({ ruleSet: this.ref(ruleSet), author, updatedAt: now, ...exact, current: !revisionId || exact.revisionId === current?.revisionId }) : missing();
      }
      if (!current) return missing();
      if (body.expectedRevisionId !== current.revisionId) return reply({ error: "This rule changed since you opened it.", code: "version_conflict", conflict: { currentRevisionId: current.revisionId } }, 409);
      const revisionId = this.record(ruleSet, method === "DELETE" ? "delete" : "update", third, current.rule, method === "DELETE" ? null : body.rule as DesignRule);
      return reply({ result: { ruleSetId: ruleSet, ruleId: third, revisionId, version: 1 }, replayed: false });
    }
    if (second === "rules" && method === "POST") {
      const rule = body.rule as DesignRule;
      const revisionId = this.record(ruleSet, "create", rule.id, null, rule);
      return reply({ result: { ruleSetId: ruleSet, ruleId: rule.id, revisionId, version: 1 }, replayed: false }, 201);
    }
    return missing();
  }

  /** A project that repositories have already reviewed against through their project link, most recent first. */
  addLinkedProject() {
    const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
    const repositories = ["example/marketing-site", "example/docs", "example/storybook", "example/email-templates", "example/legacy-admin"]
      .map((repository, index) => ({ repository, lastSeenAt: minutesAgo([5, 120, 60 * 26, 60 * 24 * 8, 60 * 24 * 40][index]) }));
    this.projects.push({
      id: `project-${this.projects.length + 1}`, key: "marketing", name: "Marketing site", version: 1, author, createdAt: now, updatedAt: now,
      clefMinConfidence: null, repositories, changeDetection: null, ruleSets: [{ ...this.ref("rs-core"), position: 0 }]
    });
  }

  /** Simulates a concurrent edit from another session. */
  editElsewhere(ruleSet: string, ruleId: string, summary: string) {
    const current = this.rules.get(ruleSet)!.find((stored) => stored.rule.id === ruleId)!;
    this.record(ruleSet, "update", ruleId, current.rule, { ...current.rule, summary });
  }
}

/* ----------------------------------------------------------------------------------------------
 * Helpers
 * -------------------------------------------------------------------------------------------- */

async function shoot(page: Page, name: string) {
  await page.screenshot({ animations: "disabled", path: path.join(screenshots, `${name}.png`) });
}

/** Chooses an option in an Acorn Select: its trigger is a combobox named by the label, its options a listbox. */
async function choose(page: Page, scope: Page | Locator, name: string, option: string) {
  const trigger = scope.getByRole("combobox", { name, exact: true });
  // Centred first: at the edge of a scrolling dialog body the popup hides itself with its clipped trigger.
  await trigger.evaluate((element) => element.scrollIntoView({ block: "center" }));
  await trigger.click();
  // The trigger controls Acorn's listbox; the hidden native select has same-named options too.
  const listbox = page.locator(`[id="${await trigger.getAttribute("aria-controls")}"]`);
  await listbox.getByRole("option", { name: option, exact: true }).click();
}

/** The tone of the status badge in the rule sets row that shows `label`. */
async function badgeTone(page: Page, label: string) {
  const badge = page.getByRole("table", { name: "Design rule sets" }).locator("acorn-badge").filter({ hasText: label });
  await expect(badge).toHaveCount(1);
  return badge.evaluate((element) => element.getAttribute("tone") ?? (element as HTMLElement & { tone?: string }).tone ?? null);
}

const pageDescription = "Choose the design rules review_ui and select_ui_rules apply for each project. Repositories connect with a project link; a rule set’s repository file is an optional read-only snapshot you export by hand.";
const projectLink = (key: string) => `{\n  "version": 1,\n  "project": "${key}"\n}\n`;
/** The shown project link is the exact file text, without its final newline. */
const expectSnippet = (snippet: Locator, key: string) => expect.poll(() => snippet.textContent()).toBe(projectLink(key).trimEnd());

/** Opens a project row's overflow menu and chooses an action. */
async function projectAction(page: Page, key: string, action: string) {
  await page.getByRole("button", { name: `Actions for project ${key}`, exact: true }).click();
  await page.getByRole("menuitem", { name: action, exact: true }).click();
}

const horizontalOverflow = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);

async function assertNoAddedOverflow(page: Page, label: string, shellOverflow: number) {
  const overflow = await horizontalOverflow(page);
  assert.ok(overflow <= Math.max(0, shellOverflow), `${label} overflows horizontally by ${overflow}px at 390px (shell alone: ${shellOverflow}px)`);
}

/* ----------------------------------------------------------------------------------------------
 * Flow
 * -------------------------------------------------------------------------------------------- */

async function mockFlow(base: string, page: Page) {
  const fake = new DesignRuleFake();
  await page.route("**/api/ui-review/**", (route) => fake.handle(route));
  await page.route(/\/api\/design-rule-sets(\/|\?|$)/, (route) => fake.handle(route));


  // Environment fallback, drift, and the env projects listed read-only.
  await page.goto(`${base}/next/settings?section=ui-review`);
  await expect(page.getByText("Using the BUGSPRAY_UI_REVIEW_PROJECTS fallback.")).toBeVisible();
  await expect(page.getByRole("table", { name: /BUGSPRAY_UI_REVIEW_PROJECTS/ })).toContainText("legacy-web");
  await expect(page.getByRole("button", { name: "Import configured projects" })).toBeVisible();
  await expect(page.getByText(pageDescription)).toBeVisible();
  // The repository file is an optional snapshot: differences from it are informational, never a warning.
  await expect(page.getByText("The repository file was edited after the latest export. Rules here are unaffected.")).toBeVisible();
  await expect(page.getByText("Revisions since the last export; export when you want the snapshot updated.")).toBeVisible();
  await expect(page.getByText("Some rule sets differ from their repository files.")).toHaveCount(0);
  assert.equal(await badgeTone(page, "Repository changed"), "neutral");
  assert.equal(await badgeTone(page, "Unexported changes"), "neutral");
  await expect(page.getByRole("table", { name: "Design rule sets" })).toContainText("In sync");
  await shoot(page, "settings-environment-fallback");
  await page.getByRole("table", { name: "Design rule sets" }).scrollIntoViewIfNeeded();
  await shoot(page, "settings-rule-sets");

  // Import dialog: client validation names the fields before anything is sent.
  await page.getByRole("button", { name: "Import from repository" }).click();
  const importDialog = page.getByRole("dialog", { name: "Import from repository" });
  await expect(importDialog).toBeVisible();
  await importDialog.getByRole("button", { name: "Use Acorn manifest" }).click();
  await expect(importDialog.getByRole("textbox", { name: "Repository" })).toHaveValue("esconsulting-io/agentflow-ui-neutral");
  await expect(importDialog.getByRole("textbox", { name: "Manifest path" })).toHaveValue("context/product-design/rules.json");
  await expect(importDialog.getByRole("textbox", { name: "New rule set name (optional)" })).toHaveValue("acorn-ui");
  await importDialog.getByRole("textbox", { name: "Repository" }).fill("not a repository");
  await importDialog.getByRole("textbox", { name: "Manifest path" }).fill("../rules.yaml");
  await importDialog.getByRole("button", { name: "Import rules" }).click();
  await expect(importDialog.getByText("Use owner/name.")).toBeVisible();
  await expect(importDialog.getByRole("textbox", { name: "Repository" })).toBeFocused();
  await expect(importDialog.getByText("Use a repository-relative .json path.")).toBeVisible();
  assert.equal(fake.requests.filter((request) => request.path === "design-rule-sets/import").length, 0, "invalid imports are not sent");
  await shoot(page, "settings-import-validation");
  await page.keyboard.press("Escape");
  await expect(importDialog).toHaveCount(0);

  // Create a project, choosing sets and ordering them with the keyboard (core first).
  await page.getByRole("button", { name: "New project" }).click();
  const projectDialog = page.getByRole("dialog", { name: "New project" });
  // The project link follows the typed key; with no key yet it shows a placeholder and cannot be copied.
  const linkSnippet = projectDialog.getByLabel("Contents of .bugspray/ui-review.json");
  const copyLink = projectDialog.getByRole("button", { name: "Copy project link" });
  await expect(projectDialog.getByRole("heading", { name: "Project link .bugspray/ui-review.json" })).toBeVisible();
  await expect(projectDialog.getByText("Commit this file to each repository that reviews against this project. It holds only the key; rules stay here.")).toBeVisible();
  await expectSnippet(linkSnippet, "<project key>");
  await expect(copyLink).toBeDisabled();
  await projectDialog.getByRole("textbox", { name: "Project key" }).fill("web-app");
  await expectSnippet(linkSnippet, "web-app");
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: base });
  await copyLink.click();
  await expect(projectDialog.getByRole("status").filter({ hasText: "Project link copied." })).toHaveCount(1);
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), projectLink("web-app"));
  await projectDialog.getByRole("textbox", { name: "Name" }).fill("Web app");
  await projectDialog.getByRole("button", { name: "Create project" }).click();
  await expect(projectDialog.getByText("Choose at least one rule set.")).toBeVisible();
  await choose(page, projectDialog, "Add a rule set", "app · 2 rules");
  await choose(page, projectDialog, "Add a rule set", "core · 3 rules");
  const order = projectDialog.getByRole("list", { name: "Chosen rule sets, highest precedence first" });
  await expect(order.getByRole("listitem")).toHaveText([/app/, /core/]);
  await projectDialog.getByRole("button", { name: "Move core up" }).focus();
  await page.keyboard.press("Enter");
  await expect(order.getByRole("listitem")).toHaveText([/core.*Wins duplicate IDs/, /app/]);
  await expect(projectDialog.getByRole("button", { name: "Move core down" })).toBeFocused();
  await projectDialog.getByRole("spinbutton", { name: /Clef minimum confidence/ }).fill("0.85");
  await shoot(page, "settings-project-dialog");
  await projectDialog.getByRole("button", { name: "Create project" }).click();
  await expect(projectDialog).toHaveCount(0);
  const created = fake.requests.find((request) => request.method === "POST" && request.path === "ui-review/projects");
  assert.deepEqual(created?.body.ruleSets, ["rs-core", "rs-app"]);
  assert.equal(created?.body.clefMinConfidence, 0.85);
  await expect(page.getByRole("status").filter({ hasText: "Created project web-app." })).toBeVisible();
  await expect(page.getByRole("table", { name: "UI review projects" })).toContainText("Web app");
  await expect(page.getByText("Using the BUGSPRAY_UI_REVIEW_PROJECTS fallback.")).toHaveCount(0);

  // Project rows list the repositories that recently reviewed through their project link.
  const projectsTable = page.getByRole("table", { name: "UI review projects" });
  await expect(projectsTable.getByRole("row").filter({ hasText: "Web app" })).toContainText("None yet");
  fake.addLinkedProject();
  await page.reload();
  const linkedRow = projectsTable.getByRole("row").filter({ hasText: "Marketing site" });
  const recent = linkedRow.getByRole("list", { name: "Repositories recently reviewed against Marketing site" });
  await expect(recent.getByRole("listitem")).toHaveText([/example\/marketing-site/, /example\/docs/, /example\/storybook/, "+2 more"]);
  await expect(recent.locator("time").first()).toHaveAttribute("datetime", fake.projects[1].repositories[0].lastSeenAt);
  await expect(linkedRow).not.toContainText("example/email-templates");
  await shoot(page, "settings-projects");
  await changeDetectionFlow(page, fake, created?.body);

  // The edit dialog shows the project link and every recorded repository with its last-seen time.
  await projectAction(page, "marketing", "Edit project");
  const editProject = page.getByRole("dialog", { name: "Edit project" });
  await expectSnippet(editProject.getByLabel("Contents of .bugspray/ui-review.json"), "marketing");
  await expect(editProject.getByRole("button", { name: "Copy project link" })).toBeEnabled();
  const linked = editProject.getByRole("region", { name: "Repositories using this project" }).getByRole("listitem");
  await expect(linked).toHaveCount(5);
  await expect(linked.first()).toContainText(/example\/marketing-site\s*Last seen/);
  await expect(linked.last()).toContainText("example/legacy-admin");
  await shoot(page, "settings-project-edit");
  await page.keyboard.press("Escape");
  await expect(editProject).toHaveCount(0);
  await projectAction(page, "web-app", "Edit project");
  await expect(editProject.getByText("No repository has reviewed against this project yet.")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(editProject).toHaveCount(0);

  // Rules list: every rule, the duplicate marked hidden, filters kept in the URL.
  await page.goto(`${base}/next/rules`);
  const table = page.getByRole("table", { name: "Design rules for Web app" });
  await expect(table.getByRole("row")).toHaveCount(6);
  const hidden = table.getByRole("row").filter({ hasText: "App dialogs end with a verb." });
  await expect(hidden).toContainText("Hidden by core");
  await shoot(page, "rules-list");
  await choose(page, page, "Kind", "Lint");
  await expect(page).toHaveURL(/kind=lint/);
  await expect(table.getByRole("row")).toHaveCount(2);
  await page.reload();
  await expect(table.getByRole("row")).toHaveCount(2);
  await expect(table).toContainText("color/no-raw-hex");
  await page.getByRole("button", { name: "Clear filters" }).click();
  await choose(page, page, "Component", "Dialog");
  await choose(page, page, "Surface", "dialog");
  await expect(page).toHaveURL(/component=Dialog/);
  await expect(table.getByRole("row")).toHaveCount(3);
  await shoot(page, "rules-filtered");
  await page.getByRole("button", { name: "Clear filters" }).click();
  await rulesSearchFlow(page, table);

  // Edit with a validation error, then an instant save that creates a revision.
  await table.getByRole("link", { name: "dialogs/primary-action" }).first().click();
  await expect(page.getByRole("heading", { name: "dialogs/primary-action", level: 1 })).toBeVisible();
  await page.getByRole("button", { name: "Edit rule" }).click();
  let editor = page.getByRole("dialog", { name: "Edit rule" });
  await editor.getByRole("textbox", { name: "Summary" }).fill("   ");
  await editor.getByRole("textbox", { name: "Text to capture" }).fill("");
  await editor.getByRole("button", { name: "Save rule" }).click();
  await expect(editor.getByRole("textbox", { name: "Summary" })).toBeFocused();
  await expect(editor.getByRole("textbox", { name: "Summary" })).toHaveAttribute("aria-invalid", "true");
  await expect(editor.getByRole("textbox", { name: "Text to capture" })).toHaveAttribute("aria-invalid", "true");
  await shoot(page, "rule-validation");
  await editor.getByRole("textbox", { name: "Summary" }).fill("Dialogs name their primary action with a verb.");
  await editor.getByRole("textbox", { name: "Text to capture" }).fill("dialog-title, dialog-primary");
  // An ambiguous failure, then a retry that reuses the same request ID.
  fake.failNext.set("^PATCH design-rule-sets/rs-core/rules/dialogs/primary-action$", "unavailable");
  await editor.getByRole("button", { name: "Save rule" }).click();
  await expect(editor.getByText(/Your draft is preserved/)).toBeVisible();
  await editor.getByRole("button", { name: "Save rule" }).click();
  await expect(editor).toHaveCount(0);
  const saves = fake.requests.filter((request) => request.method === "PATCH" && request.path.startsWith("design-rule-sets/"));
  assert.equal(saves.length, 2);
  assert.equal(saves[0].body.requestId, saves[1].body.requestId, "an ambiguous save retry reuses its request ID");
  await expect(page.getByText("Dialogs name their primary action with a verb.").first()).toBeVisible();
  const rail = page.getByRole("list", { name: "Rule versions" });
  await expect(rail.getByRole("button").first()).toContainText(/Edited summary.*Current/);
  // The rule page shows the whole rule, never a per-field diff.
  await expect(page.getByText(/Changes in revision/)).toHaveCount(0);
  await shoot(page, "rule-saved");

  // History: view the exact earlier content, then restore it with confirmation.
  await rail.getByRole("button", { name: /Imported/ }).click();
  await expect(page).toHaveURL(/revision=rev-/);
  await expect(page.getByText(/This is the whole rule as it was/)).toBeVisible();
  await expect(page.getByRole("region", { name: "Rule content" })).toContainText("Dialogs name their primary action.");
  await expect(page.getByRole("button", { name: "Edit rule" })).toHaveCount(0);
  await shoot(page, "rule-history");
  await page.getByRole("button", { name: "Restore this version" }).click();
  const restore = page.getByRole("dialog", { name: "Restore this version?" });
  await restore.getByRole("button", { name: "Restore version" }).click();
  await expect(restore).toHaveCount(0);
  await expect(page).not.toHaveURL(/revision=/);
  await expect(rail.getByRole("button").first()).toContainText(/Restored an earlier version\s*Current/);
  await expect(page.getByRole("region", { name: "Rule content" })).toContainText("Dialogs name their primary action.");
  assert.ok(fake.requests.some((request) => /revisions\/rev-\d+\/restore$/.test(request.path) && request.body.ruleId === "dialogs/primary-action"));

  // A concurrent edit: the save conflicts, the draft survives, reload then save.
  await page.getByRole("button", { name: "Edit rule" }).click();
  editor = page.getByRole("dialog", { name: "Edit rule" });
  await editor.getByRole("textbox", { name: "Summary" }).fill("My preserved draft");
  fake.editElsewhere("rs-core", "dialogs/primary-action", "Edited in another session.");
  await editor.getByRole("button", { name: "Save rule" }).click();
  await expect(editor.getByText("This rule changed.", { exact: true })).toBeVisible();
  await expect(editor.getByRole("textbox", { name: "Summary" })).toHaveValue("My preserved draft");
  await expect(editor.getByRole("button", { name: "Save rule" })).toBeDisabled();
  await shoot(page, "rule-conflict");
  await editor.getByRole("button", { name: "Reload saved rule" }).click();
  await expect(editor.getByRole("region", { name: "Current saved rule" })).toContainText("Edited in another session.");
  await expect(editor.getByRole("textbox", { name: "Summary" })).toHaveValue("My preserved draft");
  await editor.getByRole("button", { name: "Save rule" }).click();
  await expect(editor).toHaveCount(0);
  await expect(page.getByText("My preserved draft").first()).toBeVisible();

  await lintVersionAndSurfaceFlow(base, page, fake);
  await explanationFlow(base, page, fake);

  // Narrow viewport: the page never scrolls sideways; the rules table scrolls inside its card.
  await page.setViewportSize({ width: 390, height: 844 });
  // The new view's shell (fixed sidebar and header actions) is wider than 390px on every page; measure it on a
  // page without design rule content and require these pages to add no overflow of their own.
  await page.goto(`${base}/next/test-suites`);
  await expect(page.getByRole("navigation", { name: "Bugspray" })).toBeVisible();
  const shellOverflow = await horizontalOverflow(page);
  await page.goto(`${base}/next/rules?project=web-app`);
  await expect(table).toBeVisible();
  await assertNoAddedOverflow(page, "Rules page", shellOverflow);
  await shoot(page, "rules-narrow");
  await page.goto(`${base}/next/settings?section=ui-review`);
  await expect(page.getByRole("table", { name: "UI review projects" })).toBeVisible();
  await assertNoAddedOverflow(page, "UI review settings", shellOverflow);
  console.log(`390px: the shell overflows by ${shellOverflow}px; the design rule pages add none`);
  await shoot(page, "settings-narrow");
  // The row menu sits past the table's scroll edge at this width, so open it from the keyboard.
  await page.getByRole("button", { name: "Actions for project marketing", exact: true }).focus();
  await page.keyboard.press("Enter");
  await page.getByRole("menuitem", { name: "Edit project", exact: true }).dispatchEvent("click");
  await expect(page.getByRole("dialog", { name: "Edit project" }).getByLabel("Contents of .bugspray/ui-review.json")).toBeVisible();
  await assertNoAddedOverflow(page, "Project dialog", shellOverflow);
  await shoot(page, "settings-narrow-project-dialog");
}

/** Text search: any query word matches, it narrows within the filters, survives a reload in `q`, and clears from the empty state. */
async function rulesSearchFlow(page: Page, table: Locator) {
  const search = page.getByRole("searchbox", { name: "Search rules" });
  const rows = table.getByRole("row");
  const count = page.getByText(/^\d+ of 5 rules$/);
  const hiddenNote = page.getByText("1 rule is hidden because a higher-precedence set defines the same rule ID.");

  // The ID and probe steps both say escape; only one rule does.
  await search.fill("ESCAPE");
  await expect(page).toHaveURL(/[?&]q=ESCAPE/);
  await expect(rows).toHaveCount(2);
  await expect(table).toContainText("dialogs/escape-closes");
  await expect(count).toHaveText("1 of 5 rules");
  // The lint tool is searched, though the table never shows it.
  await search.fill("stylelint");
  await expect(rows).toHaveCount(2);
  await expect(table).toContainText("color/no-raw-hex");
  // Any word matches: these two words come from different rules.
  await search.fill("stylelint numeric");
  await expect(rows).toHaveCount(3);
  await expect(table).toContainText("tables/numeric-alignment");
  // An agent check's words count too.
  await search.fill("columns");
  await expect(rows).toHaveCount(2);
  await expect(table).toContainText("tables/numeric-alignment");

  // Combined with a filter, both must hold; the hidden duplicate still matches and the hidden note is unchanged.
  await search.fill("dialog");
  await expect(rows).toHaveCount(4);
  await choose(page, page, "Kind", "Judge");
  await expect(page).toHaveURL(/kind=judge/);
  await expect(page).toHaveURL(/[?&]q=dialog/);
  await expect(rows).toHaveCount(3);
  await expect(rows.filter({ hasText: "App dialogs end with a verb." })).toContainText("Hidden by core");
  await expect(hiddenNote).toBeVisible();
  await expect(count).toHaveText("2 of 5 rules");
  await shoot(page, "rules-search-filtered");

  // q survives a reload and fills the box again.
  await page.reload();
  await expect(search).toHaveValue("dialog");
  await expect(rows).toHaveCount(3);

  // No match: the empty state offers to clear the search, which keeps the Kind filter.
  await search.fill("no-such-rule");
  const empty = page.locator("acorn-empty-state");
  await expect(empty).toContainText("No rules match “no-such-rule”");
  await shoot(page, "rules-search-empty");
  await empty.getByRole("button", { name: "Clear search" }).click();
  await expect(page).not.toHaveURL(/[?&]q=/);
  await expect(search).toHaveValue("");
  await expect(rows).toHaveCount(3);
  await page.getByRole("button", { name: "Clear filters" }).first().click();
  await expect(rows).toHaveCount(6);
  await expect(page).not.toHaveURL(/kind=|[?&]q=/);
}

/** Captures a whole dialog: a tall viewport first, so its scrolling body is not cut off. */
async function shootDialog(page: Page, dialog: Locator, name: string) {
  const viewport = page.viewportSize()!;
  // An Acorn select can stay open after a choice; an outside click closes it (Escape would close the dialog).
  if (await page.locator("[role=listbox]:visible").count()) await dialog.getByRole("heading").first().click();
  await expect(page.locator("[role=listbox]:visible")).toHaveCount(0);
  await page.setViewportSize({ width: viewport.width, height: 2400 });
  await dialog.screenshot({ animations: "disabled", path: path.join(screenshots, `${name}.png`) });
  await page.setViewportSize(viewport);
}

async function openProjectEditor(page: Page, key: string) {
  await page.getByRole("button", { name: `Actions for project ${key}` }).click();
  await page.getByRole("menuitem", { name: "Edit project" }).click();
  const dialog = page.getByRole("dialog", { name: "Edit project" });
  await expect(dialog).toBeVisible();
  return dialog;
}

/** Project dialog: each change detection choice and the payload it sends; invalid custom input is never sent. */
async function changeDetectionFlow(page: Page, fake: DesignRuleFake, created: Record<string, unknown> | undefined) {
  assert.equal(created?.changeDetection, null, "a project created without a choice sends changeDetection: null");
  const row = page.getByRole("table", { name: "UI review projects" }).getByRole("row").filter({ hasText: "Web app" });
  await expect(row).toContainText("Not configured");
  const patches = () => fake.requests.filter((request) => request.method === "PATCH" && request.path === "ui-review/projects/web-app");

  // Acorn shows what the preset detects and saves only the preset name.
  let dialog = await openProjectEditor(page, "web-app");
  await expect(dialog.getByRole("combobox", { name: "Detection" })).toBeVisible();
  await expect(dialog.getByText(/falls back to the Acorn preset and warns/)).toBeVisible();
  await choose(page, dialog, "Detection", "Acorn (built-in preset)");
  const preset = dialog.getByRole("region", { name: "Acorn preset values" });
  await expect(preset).toContainText("@esconsulting-io/acorn-ui-*, @es-agentflow/acorn-ui-*");
  await expect(preset).toContainText("Table, DataTable");
  await expect(dialog.getByRole("textbox", { name: /Package patterns/ })).toHaveCount(0);
  await shootDialog(page, dialog, "project-detection-acorn");
  await dialog.getByRole("button", { name: "Save project" }).click();
  await expect(dialog).toHaveCount(0);
  assert.deepEqual(patches().at(-1)?.body.changeDetection, { preset: "acorn" });
  await expect(row).toContainText("Acorn preset");

  // Custom starts from the Acorn values; an empty source and a lowercase component name stay in the dialog.
  dialog = await openProjectEditor(page, "web-app");
  await expect(dialog.getByRole("combobox", { name: "Detection" })).toContainText("Acorn (built-in preset)");
  await choose(page, dialog, "Detection", "Custom");
  const packages = dialog.getByRole("textbox", { name: "Package patterns (source 1)" });
  await expect(packages).toHaveValue("@esconsulting-io/acorn-ui-*, @es-agentflow/acorn-ui-*");
  await expect(dialog.getByRole("textbox", { name: "Surface key 1" })).toHaveValue("table");
  await packages.fill("");
  await dialog.getByRole("textbox", { name: "Tag prefix (optional) (source 1)" }).fill("");
  const tableComponents = dialog.getByRole("textbox", { name: "Components for surface 1" });
  await tableComponents.fill("Table, dataTable");
  const sent = patches().length;
  await dialog.getByRole("button", { name: "Save project" }).click();
  await expect(dialog.getByText("Add a package pattern or a tag prefix.")).toBeVisible();
  await expect(dialog.getByText(/dataTable: Use a PascalCase component name/)).toBeVisible();
  await expect(packages).toBeFocused();
  await expect(packages).toHaveAttribute("aria-invalid", "true");
  await expect(tableComponents).toHaveAttribute("aria-invalid", "true");
  assert.equal(patches().length, sent, "invalid change detection is not sent");
  await shootDialog(page, dialog, "project-detection-custom-invalid");

  // Fix it, keep one Acorn surface, add a custom surface and a tag-only source.
  await packages.fill("@acme/ui-*, @acme/forms");
  await dialog.getByRole("textbox", { name: "Tag prefix (optional) (source 1)" }).fill("Acme");
  await dialog.getByRole("textbox", { name: "Name prefix to strip (optional) (source 1)" }).fill("Acme");
  await tableComponents.fill("Table, DataTable");
  while (await dialog.getByRole("button", { name: "Remove surface 2" }).count()) await dialog.getByRole("button", { name: "Remove surface 2" }).click();
  await dialog.getByRole("button", { name: "Add surface" }).click();
  await dialog.getByRole("textbox", { name: "Surface key 2" }).fill("wizard");
  await dialog.getByRole("textbox", { name: "Components for surface 2" }).fill("Stepper, Wizard");
  await dialog.getByRole("button", { name: "Add source" }).click();
  await dialog.getByRole("textbox", { name: "Tag prefix (optional) (source 2)" }).fill("Legacy");
  await shootDialog(page, dialog, "project-detection-custom");
  await dialog.getByRole("button", { name: "Save project" }).click();
  await expect(dialog).toHaveCount(0);
  assert.deepEqual(patches().at(-1)?.body.changeDetection, {
    preset: "custom",
    componentSources: [{ packages: ["@acme/ui-*", "@acme/forms"], tagPrefix: "Acme", namePrefix: "Acme" }, { packages: [], tagPrefix: "Legacy", namePrefix: null }],
    surfaces: { table: ["Table", "DataTable"], wizard: ["Stepper", "Wizard"] }
  });
  await expect(row).toContainText("Custom · 2 sources, 2 surfaces");

  // The saved custom values come back into the dialog; Not configured clears them to null.
  dialog = await openProjectEditor(page, "web-app");
  await expect(dialog.getByRole("textbox", { name: "Package patterns (source 1)" })).toHaveValue("@acme/ui-*, @acme/forms");
  await expect(dialog.getByRole("textbox", { name: "Surface key 2" })).toHaveValue("wizard");
  await choose(page, dialog, "Detection", "Not configured");
  await expect(dialog.getByRole("textbox", { name: /Package patterns/ })).toHaveCount(0);
  await dialog.getByRole("button", { name: "Save project" }).click();
  await expect(dialog).toHaveCount(0);
  assert.equal(patches().at(-1)?.body.changeDetection, null);
  await expect(row).toContainText("Not configured");
}

/** Rule editor: a lint rule's introducedIn and a custom surface key save, show in the detail, and round-trip. */
async function lintVersionAndSurfaceFlow(base: string, page: Page, fake: DesignRuleFake) {
  const ruleId = "color/no-raw-hex";
  await page.goto(`${base}/next/rules?${new URLSearchParams({ project: "web-app", set: "rs-core", rule: ruleId })}`);
  await expect(page.getByRole("heading", { name: ruleId, level: 1 })).toBeVisible();
  const content = page.getByRole("region", { name: "Rule content" });
  await expect(content).toContainText(/Introduced in\s*Not recorded/);
  await page.getByRole("button", { name: "Edit rule" }).click();
  let editor = page.getByRole("dialog", { name: "Edit rule" });
  const lintPackage = editor.getByRole("textbox", { name: "Lint package (optional)" });
  const version = editor.getByRole("textbox", { name: "Introduced in version (optional)" });
  const otherSurfaces = editor.getByRole("textbox", { name: "Other surfaces (optional)" });
  await lintPackage.fill("@acme/ui-lint");
  await otherSurfaces.fill("wizard, Bad Key");
  const saves = () => fake.requests.filter((request) => request.method === "PATCH" && request.path === `design-rule-sets/rs-core/rules/${ruleId}`);
  await editor.getByRole("button", { name: "Save rule" }).click();
  await expect(editor.getByText("Enter both the package and the version, or leave both empty.")).toBeVisible();
  await expect(version).toHaveAttribute("aria-invalid", "true");
  await expect(otherSurfaces).toHaveAttribute("aria-invalid", "true");
  assert.equal(saves().length, 0, "an incomplete introducedIn is not sent");
  await shootDialog(page, editor, "rule-lint-introduced-in-invalid");
  await version.fill("0.85.0");
  await otherSurfaces.fill("wizard");
  await editor.getByRole("button", { name: "Save rule" }).click();
  await expect(editor).toHaveCount(0);
  const saved = saves().at(-1)?.body.rule as Extract<DesignRule, { enforcement: "lint" }>;
  assert.deepEqual(saved.lint.introducedIn, { package: "@acme/ui-lint", version: "0.85.0" });
  assert.deepEqual(saved.appliesTo, { surfaces: ["wizard"], css: true });
  await expect(content).toContainText("@acme/ui-lint 0.85.0");
  await expect(content).toContainText(/Surfaces\s*wizard/);

  // Reopening keeps both; an unrelated edit sends them unchanged.
  await page.getByRole("button", { name: "Edit rule" }).click();
  editor = page.getByRole("dialog", { name: "Edit rule" });
  await expect(editor.getByRole("textbox", { name: "Lint package (optional)" })).toHaveValue("@acme/ui-lint");
  await expect(editor.getByRole("textbox", { name: "Introduced in version (optional)" })).toHaveValue("0.85.0");
  await expect(editor.getByRole("textbox", { name: "Other surfaces (optional)" })).toHaveValue("wizard");
  await editor.getByRole("textbox", { name: "Summary" }).fill("Use color tokens, never raw hex values.");
  await editor.getByRole("button", { name: "Save rule" }).click();
  await expect(editor).toHaveCount(0);
  const resaved = saves().at(-1)?.body.rule as Extract<DesignRule, { enforcement: "lint" }>;
  assert.deepEqual(resaved.lint.introducedIn, { package: "@acme/ui-lint", version: "0.85.0" });
  assert.deepEqual(resaved.appliesTo?.surfaces, ["wizard"]);

  // The surface filter lists keys found in the rules, not only the built-in six.
  await page.goto(`${base}/next/rules?project=web-app`);
  await choose(page, page, "Surface", "wizard");
  const table = page.getByRole("table", { name: "Design rules for Web app" });
  await expect(table.getByRole("row")).toHaveCount(2);
  await expect(table).toContainText("wizard surface");
  await page.getByRole("button", { name: "Clear filters" }).click();
}

/** The plain-English explanation leads the table row and the rule page, the summary moves under How it's checked, and a rule without one shows its summary. */
async function explanationFlow(base: string, page: Page, fake: DesignRuleFake) {
  await page.goto(`${base}/next/rules?project=web-app`);
  const table = page.getByRole("table", { name: "Design rules for Web app" });
  const row = (id: string) => table.getByRole("row").filter({ has: page.getByRole("link", { name: id, exact: true }) });
  await expect(row(probeRule.id)).toContainText(probeExplanation);
  await expect(row(probeRule.id)).not.toContainText(probeRule.summary);
  await expect(row(lintRule.id)).toContainText(/Use color tokens/);
  // Search also reads the explanation: "stuck" appears nowhere else.
  await page.getByRole("searchbox", { name: "Search rules" }).fill("stuck");
  await expect(table.getByRole("row")).toHaveCount(2);
  await expect(row(probeRule.id)).toBeVisible();
  await page.getByRole("searchbox", { name: "Search rules" }).fill("");
  await expect(row(lintRule.id)).toBeVisible();

  await row(probeRule.id).getByRole("link", { name: probeRule.id }).click();
  const content = page.getByRole("region", { name: "Rule content" });
  await expect(content.locator("p").first()).toHaveText(probeExplanation);
  const checked = content.locator("section").filter({ has: page.getByRole("heading", { name: "How it’s checked" }) });
  await expect(checked).toContainText(`Summary for agents${probeRule.summary}`);
  await expect(checked).toContainText("Open the dialog and press Escape.");
  await shoot(page, "rule-explanation");

  // Editing: the explanation field holds the saved text, a blank one is left out of the rule, and the page falls back to the summary.
  const saves = () => fake.requests.filter((request) => request.method === "PATCH" && request.path === `design-rule-sets/rs-core/rules/${probeRule.id}`);
  await page.getByRole("button", { name: "Edit rule" }).click();
  let editor = page.getByRole("dialog", { name: "Edit rule" });
  const field = editor.getByRole("textbox", { name: "Explanation (optional)" });
  await expect(field).toHaveValue(probeExplanation);
  await field.fill("  ");
  await editor.getByRole("button", { name: "Save rule" }).click();
  await expect(editor).toHaveCount(0);
  assert.ok(!("explanation" in (saves().at(-1)?.body.rule as Record<string, unknown>)), "a blank explanation is not sent");
  await expect(content.locator("p").first()).toHaveText(probeRule.summary);
  await expect(content).not.toContainText("Summary for agents");
  const rail = page.getByRole("list", { name: "Rule versions" });
  await expect(rail.getByRole("button").first()).toContainText(/Edited explanation.*Current/);

  await page.getByRole("button", { name: "Edit rule" }).click();
  editor = page.getByRole("dialog", { name: "Edit rule" });
  await editor.getByRole("textbox", { name: "Explanation (optional)" }).fill(probeExplanation);
  await editor.getByRole("button", { name: "Save rule" }).click();
  await expect(editor).toHaveCount(0);
  assert.equal((saves().at(-1)?.body.rule as DesignRule).explanation, probeExplanation);
  await expect(content.locator("p").first()).toHaveText(probeExplanation);
}

/* ----------------------------------------------------------------------------------------------
 * Real server: public API seeding and the same UI journeys end to end
 * -------------------------------------------------------------------------------------------- */

/** A synthetic BUGSPRAY_UI_REVIEW_PROJECTS value (legacy rules only, so no repository is read). */
const environmentProjects = [{
  id: "synthetic-env",
  rules: [{ id: "forms-labels", scope: "forms", method: "judge", criterion: "Every field has a visible label.", source: { url: "https://example.com/design.md", revision: "v1" }, requiredText: ["field-label"] }],
  clefMinConfidence: 0.8
}];

async function call<T>(base: string, method: string, route: string, body?: unknown): Promise<T> {
  const response = await fetch(`${base}/api/${route}`, body === undefined ? { method } : jsonRequest(method, body));
  const text = await response.text();
  assert.ok(response.ok, `${method} /api/${route} failed with ${response.status}: ${text}`);
  return JSON.parse(text) as T;
}

const rulePath = (ruleSet: string, ruleId: string) => `design-rule-sets/${encodeURIComponent(ruleSet)}/rules/${encodeURIComponent(ruleId)}`;
const revisionsOf = (base: string, ruleSet: string, ruleId: string) =>
  call<{ items: RuleRevision[] }>(base, "GET", `design-rule-sets/${encodeURIComponent(ruleSet)}/revisions?${new URLSearchParams({ ruleId })}`).then((list) => list.items);

/** Two rule sets sharing one rule ID, created only through the public routes. */
async function seed(base: string) {
  const ids: Record<string, string> = {};
  const contents: Record<string, DesignRule[]> = {
    core: [judgeRule("dialogs/primary-action", "Dialogs name their primary action."), probeRule, lintRule],
    app: [judgeRule("dialogs/primary-action", "App dialogs end with a verb.", ["Modal"]), tableRule]
  };
  for (const [name, rules] of Object.entries(contents)) {
    const created = await call<DesignRuleMutation>(base, "POST", "design-rule-sets", { requestId: `seed-${name}`, name, description: `Synthetic ${name} rules` });
    ids[name] = created.result.ruleSetId!;
    for (const rule of rules) await call(base, "POST", `design-rule-sets/${ids[name]}/rules`, { requestId: `seed-${name}-${rule.id}`, rule });
  }
  return ids;
}

async function realFlow(base: string, page: Page) {
  const ids = await seed(base);
  const ruleId = "dialogs/primary-action";

  // The environment fallback shows while no project exists; seeded sets are listed.
  await page.goto(`${base}/next/settings?section=ui-review`);
  await expect(page.getByText("Using the BUGSPRAY_UI_REVIEW_PROJECTS fallback.")).toBeVisible();
  await expect(page.getByRole("table", { name: /BUGSPRAY_UI_REVIEW_PROJECTS/ })).toContainText("synthetic-env");
  const sets = page.getByRole("table", { name: "Design rule sets" });
  await expect(sets).toContainText("core");
  await expect(sets).toContainText("Not bound");
  await shoot(page, "real-settings-fallback");

  // Create the project in the UI, ordering core first with the keyboard; the fallback banner then disappears.
  await page.getByRole("button", { name: "New project" }).click();
  const dialog = page.getByRole("dialog", { name: "New project" });
  await dialog.getByRole("textbox", { name: "Project key" }).fill("web-app");
  await dialog.getByRole("textbox", { name: "Name" }).fill("Web app");
  await choose(page, dialog, "Add a rule set", "app · 2 rules");
  await choose(page, dialog, "Add a rule set", "core · 3 rules");
  await dialog.getByRole("button", { name: "Move core up" }).focus();
  await page.keyboard.press("Enter");
  await dialog.getByRole("button", { name: "Create project" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole("table", { name: "UI review projects" })).toContainText("Web app");
  await expect(page.getByText("Using the BUGSPRAY_UI_REVIEW_PROJECTS fallback.")).toHaveCount(0);
  const project = await call<UiReviewProject>(base, "GET", "ui-review/projects/web-app");
  assert.deepEqual(project.repositories, [], "a new project has no recorded repositories");
  await expect(page.getByRole("table", { name: "UI review projects" }).getByRole("row").filter({ hasText: "Web app" })).toContainText("None yet");
  assert.deepEqual([...project.ruleSets].sort((a, b) => a.position - b.position).map((ruleSet) => ruleSet.id), [ids.core, ids.app]);
  assert.equal(project.changeDetection, null, "a new project has no change detection");
  await shoot(page, "real-settings-projects");

  // Change detection persists through the project routes.
  const projectDialog = await openProjectEditor(page, "web-app");
  await choose(page, projectDialog, "Detection", "Acorn (built-in preset)");
  await projectDialog.getByRole("button", { name: "Save project" }).click();
  await expect(projectDialog).toHaveCount(0);
  await expect(page.getByRole("table", { name: "UI review projects" })).toContainText("Acorn preset");
  assert.deepEqual((await call<UiReviewProject>(base, "GET", "ui-review/projects/web-app")).changeDetection, { preset: "acorn" });

  // Every rule, the duplicate hidden by core, and a filter kept in the URL.
  await page.goto(`${base}/next/rules`);
  const table = page.getByRole("table", { name: "Design rules for Web app" });
  await expect(table.getByRole("row")).toHaveCount(6);
  await expect(table.getByRole("row").filter({ hasText: "App dialogs end with a verb." })).toContainText("Hidden by core");
  await shoot(page, "real-rules-list");
  await choose(page, page, "Kind", "Lint");
  await expect(page).toHaveURL(/kind=lint/);
  await expect(table.getByRole("row")).toHaveCount(2);
  await page.getByRole("button", { name: "Clear filters" }).click();

  // Validation error, then an instant save that creates a new revision.
  const before = await call<StoredDesignRule>(base, "GET", rulePath(ids.core, ruleId));
  await table.getByRole("link", { name: ruleId }).first().click();
  await page.getByRole("button", { name: "Edit rule" }).click();
  let editor = page.getByRole("dialog", { name: "Edit rule" });
  await editor.getByRole("textbox", { name: "Summary" }).fill(" ");
  await editor.getByRole("button", { name: "Save rule" }).click();
  await expect(editor.getByRole("textbox", { name: "Summary" })).toHaveAttribute("aria-invalid", "true");
  await editor.getByRole("textbox", { name: "Summary" }).fill("Dialogs name their primary action with a verb.");
  await editor.getByRole("button", { name: "Save rule" }).click();
  await expect(editor).toHaveCount(0);
  await expect(page.getByText("Dialogs name their primary action with a verb.").first()).toBeVisible();
  const saved = await call<StoredDesignRule>(base, "GET", rulePath(ids.core, ruleId));
  assert.notEqual(saved.revisionId, before.revisionId, "saving creates a new revision");
  assert.equal(saved.rule.summary, "Dialogs name their primary action with a verb.");

  // History shows the exact earlier content; restoring appends a revision.
  const rail = page.getByRole("list", { name: "Rule versions" });
  await expect(rail.getByRole("button").first()).toContainText(/Edited summary.*Current/);
  const historyBefore = await revisionsOf(base, ids.core, ruleId);
  await rail.getByRole("button", { name: /Created/ }).click();
  await expect(page.getByRole("region", { name: "Rule content" })).toContainText("Dialogs name their primary action.");
  await shoot(page, "real-rule-history");
  await page.getByRole("button", { name: "Restore this version" }).click();
  await page.getByRole("dialog", { name: "Restore this version?" }).getByRole("button", { name: "Restore version" }).click();
  await expect(page).not.toHaveURL(/revision=/);
  await expect(rail.getByRole("button").first()).toContainText(/Restored an earlier version\s*Current/);
  const historyAfter = await revisionsOf(base, ids.core, ruleId);
  assert.equal(historyAfter.length, historyBefore.length + 1, "restore appends a revision");
  assert.equal(historyAfter[0].operation, "restore");
  assert.equal((await call<StoredDesignRule>(base, "GET", rulePath(ids.core, ruleId))).rule.summary, "Dialogs name their primary action.");

  // A concurrent API edit: the UI save conflicts, keeps the draft, reloads, then saves.
  await page.getByRole("button", { name: "Edit rule" }).click();
  editor = page.getByRole("dialog", { name: "Edit rule" });
  await editor.getByRole("textbox", { name: "Summary" }).fill("My preserved draft");
  const current = await call<StoredDesignRule>(base, "GET", rulePath(ids.core, ruleId));
  await call(base, "PATCH", rulePath(ids.core, ruleId), { requestId: "concurrent-edit", expectedRevisionId: current.revisionId, rule: { ...current.rule, summary: "Edited in another session." } });
  await editor.getByRole("button", { name: "Save rule" }).click();
  await expect(editor.getByText("This rule changed.", { exact: true })).toBeVisible();
  await expect(editor.getByRole("textbox", { name: "Summary" })).toHaveValue("My preserved draft");
  await shoot(page, "real-rule-conflict");
  await editor.getByRole("button", { name: "Reload saved rule" }).click();
  await expect(editor.getByRole("region", { name: "Current saved rule" })).toContainText("Edited in another session.");
  await editor.getByRole("button", { name: "Save rule" }).click();
  await expect(editor).toHaveCount(0);
  assert.equal((await call<StoredDesignRule>(base, "GET", rulePath(ids.core, ruleId))).rule.summary, "My preserved draft");

  // Acorn setup needs only the project name and key. The custom path is still available.
  await call(base, "POST", "design-rule-sets", { requestId: "acorn-seed", name: "acorn-ui" });
  await call(base, "POST", "design-rule-sets/acorn-ui/rules", { requestId: "acorn-rule", rule: lintRule });
  await page.goto(`${base}/next/settings?section=ui-review`);
  await page.getByRole("button", { name: "New project" }).click();
  const setup = dialog.getByRole("checkbox", { name: "Use Acorn and project rules" });
  await expect(setup).toBeChecked();
  await setup.uncheck();
  await expect(dialog.getByRole("combobox", { name: "Add a rule set" })).toBeVisible();
  await setup.check();
  await dialog.getByRole("textbox", { name: "Name", exact: true }).fill("Checkout");
  await expect(dialog.getByRole("textbox", { name: "Project key" })).toHaveValue("checkout");
  await expect(dialog.getByRole("textbox", { name: "Project rule set" })).toHaveValue("checkout");
  await shootDialog(page, dialog, "acorn-setup");
  const viewport = page.viewportSize()!;
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(dialog).toBeVisible();
  assert.equal(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth + 1), true);
  await shoot(page, "acorn-setup-phone");
  await dialog.getByRole("button", { name: "Create project" }).click();
  await expect(dialog).toHaveCount(0);
  await page.setViewportSize(viewport);
  const checkout = await call<UiReviewProject>(base, "GET", "ui-review/projects/checkout");
  assert.deepEqual(checkout.ruleSets.map(set => set.name), ["acorn-ui", "checkout"]);
  await call(base, "POST", "design-rule-sets/checkout/rules", { requestId: "checkout-rule", rule: tableRule });
  await page.goto(`${base}/next/rules?project=checkout`);
  const combined = page.getByRole("table", { name: "Design rules for Checkout" });
  await expect(combined).toContainText("CHECKOUT-001");
  await page.getByRole("searchbox", { name: "Search rules" }).fill("ac-001");
  await expect(combined).toContainText("AC-001");
  await expect(combined).not.toContainText("CHECKOUT-001");
  await page.getByRole("button", { name: "New rule" }).click();
  await expect(page.getByRole("dialog", { name: "New rule" }).getByRole("combobox", { name: "Rule set", exact: true })).toContainText("checkout");
}

/* ----------------------------------------------------------------------------------------------
 * Runner
 * -------------------------------------------------------------------------------------------- */

async function withBrowser(base: string, flow: (base: string, page: Page) => Promise<void>) {
  const browser = await chromium.launch();
  let timer: NodeJS.Timeout | undefined;
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
    page.setDefaultTimeout(15_000);
    page.on("pageerror", (error) => console.error("page error:", error.message));
    // Outside Playwright's runner nothing bounds a whole run; a hang fails here so the server is still stopped.
    const deadline = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("design rules browser self-check timed out")), 240_000); });
    await Promise.race([flow(base, page), deadline]);
  } catch (error) {
    // Report before cleanup, which waits for the server to stop.
    console.error(error);
    process.exitCode = 1;
    throw error;
  } finally {
    clearTimeout(timer);
    await browser.close();
  }
}

const backends: Record<string, () => Promise<void>> = {
  async real() {
    // The test server inherits this process's environment.
    const previous = process.env.BUGSPRAY_UI_REVIEW_PROJECTS;
    process.env.BUGSPRAY_UI_REVIEW_PROJECTS = JSON.stringify(environmentProjects);
    try {
      await withCatalogServer((base) => withBrowser(base, realFlow), false, true);
    } finally {
      if (previous === undefined) delete process.env.BUGSPRAY_UI_REVIEW_PROJECTS;
      else process.env.BUGSPRAY_UI_REVIEW_PROJECTS = previous;
    }
  },
  mock: () => withCatalogServer((base) => withBrowser(base, mockFlow), false, true)
};

for (const name of backendNames) {
  const run = backends[name];
  assert.ok(run, `Unknown DESIGN_RULES_API backend "${name}"; available: ${Object.keys(backends).join(", ")}`);
  await run();
  console.log(`design rules browser self-check passed (${name} API)`);
}
console.log(`screenshots in ${screenshots}`);
