import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { designRuleManifestSchema, type DesignRule } from "../../shared/design-rules.js";
import { CatalogError } from "./catalog-common.js";
import { createSqliteCatalogStore, initializeCatalog } from "./catalog-sqlite.js";
import type { CatalogCommand, CatalogStore } from "./catalog-store.js";
import type { DesignRuleContext } from "./design-rule-types.js";
import { createDesignRules } from "./design-rules.js";
import { initializeDesignRules } from "./design-rules-sqlite.js";

const judge = (id: string, criterion = "Every input has a visible label."): DesignRule => ({
  id, summary: "Inputs are labelled.", source: "forms.md#labels", priority: "P1", appliesTo: undefined,
  enforcement: "judge", judge: { criterion, requiredText: ["label"] }
});
const lint = (id: string): DesignRule => ({ id, summary: "No pixel units.", source: "css.md", priority: "P2", appliesTo: undefined, enforcement: "lint", lint: { tool: "stylelint", rule: "unit-allowed-list" } });
const rejects = (promise: Promise<unknown>, code: string, status: number, check?: (error: CatalogError) => void) =>
  assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof CatalogError, String(error));
    assert.equal(error.code, code, error.message); assert.equal(error.status, status);
    check?.(error); return true;
  });

export async function checkDesignRules(store: CatalogStore) {
  // Every mutation is one atomic batch: D1 has no interactive transactions.
  const batches: CatalogCommand[][] = [];
  // D1 binds at most 100 parameters per statement; local SQLite would hide a data-sized IN list.
  const bounded = (values: unknown[]) => assert.ok(values.length <= 100, `${values.length} bound parameters`);
  const counted: CatalogStore = {
    all: (sql, values) => { bounded(values); return store.all(sql, values); },
    batch: async commands => { commands.forEach(command => bounded(command.values)); batches.push(commands); return store.batch(commands); }
  };
  const context: DesignRuleContext = { principal: "user:admin", canWrite: true, baseUrl: "http://localhost", administer: true };
  const admin = createDesignRules(counted, context);
  const editor = createDesignRules(counted, { ...context, principal: "user:editor", administer: false });
  const reader = createDesignRules(counted, { ...context, principal: "user:reader", canWrite: false, administer: false });
  const once = async <T>(operation: Promise<T>) => { const before = batches.length; const result = await operation; assert.ok(batches.length - before <= 1, "one batch per mutation"); return result; };
  const count = async (table: string) => Number((await store.all(`SELECT COUNT(*) AS n FROM ${table}`, []))[0].n);

  // Rule sets: administer only, unique names, ID or name addressing.
  await rejects(editor.createRuleSet({ requestId: "set-editor", name: "acorn-ui" }), "forbidden", 403);
  const core = await once(admin.createRuleSet({ requestId: "set-core", name: "acorn-ui", repository: { repository: "acme/acorn", repositoryId: 7, path: "design/rules.json" } }));
  assert.equal(core.result.revisionId, null); assert.equal(core.result.version, 1); assert.equal(core.replayed, false);
  assert.equal((await admin.createRuleSet({ requestId: "set-core", name: "acorn-ui", repository: { repository: "acme/acorn", repositoryId: 7, path: "design/rules.json" } })).replayed, true);
  await rejects(admin.createRuleSet({ requestId: "set-core", name: "other" }), "request_conflict", 409);
  await rejects(admin.createRuleSet({ requestId: "set-dup", name: "acorn-ui" }), "name_conflict", 409);
  const coreId = core.result.ruleSetId;
  await rejects(admin.createProject({ setup: "acorn", requestId: "empty-acorn", key: "demo", name: "Demo" }), "acorn_unavailable", 409);
  assert.equal(await count("ui_review_projects"), 0);
  assert.equal((await reader.getRuleSet("acorn-ui")).id, coreId);
  assert.equal((await reader.getRuleSet(coreId)).owner, "acorn-ui");
  assert.equal((await reader.getRuleSet(coreId)).export.status, "never_exported");
  await rejects(reader.getRuleSet("missing"), "not_found", 404);
  await rejects(editor.updateRuleSet(coreId, { requestId: "set-up-editor", expectedVersion: 1, description: "x" }), "forbidden", 403);
  await rejects(admin.updateRuleSet(coreId, { requestId: "set-up-stale", expectedVersion: 5, description: "x" }), "version_conflict", 409, e => assert.equal(e.conflict?.currentVersion, 1));
  assert.equal((await once(admin.updateRuleSet(coreId, { requestId: "set-up", expectedVersion: 1, description: "Core rules" }))).result.version, 2);
  assert.equal((await reader.getRuleSet(coreId)).description, "Core rules");

  // Rules: validation per dotted field, write permission, duplicate IDs.
  await rejects(editor.createRule(coreId, { requestId: "bad", rule: { ...judge("forms/label"), judge: { criterion: " ", requiredText: ["label"] } } }), "validation", 400,
    e => assert.ok(e.fieldErrors?.["judge.criterion"]?.length, JSON.stringify(e.fieldErrors)));
  await rejects(editor.createRule(coreId, { requestId: "bad-id", rule: { ...judge("forms/label"), id: "Bad" } }), "validation", 400, e => assert.ok(e.fieldErrors?.id));
  await rejects(reader.createRule(coreId, { requestId: "reader", rule: judge("forms/label") }), "forbidden", 403);
  const label = await once(editor.createRule(coreId, { requestId: "r1", rule: judge("forms/label") }));
  const units = await once(editor.createRule("acorn-ui", { requestId: "r2", rule: lint("css/units") }));
  assert.ok(label.result.revisionId && units.result.revisionId); assert.equal(label.result.ruleId, "forms/label");
  assert.equal((await reader.getRule(coreId, "AC-001")).rule.id, "forms/label");
  assert.equal((await reader.getRule(coreId, "css/units")).reference, "AC-002");
  await rejects(reader.createRule(coreId, { requestId: "r1", rule: judge("forms/label") }), "forbidden", 403); // replay still needs permission
  assert.deepEqual(await editor.createRule(coreId, { requestId: "r1", rule: judge("forms/label") }), { ...label, replayed: true });
  await rejects(editor.createRule(coreId, { requestId: "r1", rule: judge("forms/label", "Changed") }), "request_conflict", 409);
  await rejects(editor.createRule(coreId, { requestId: "r-dup", rule: judge("forms/label", "Other") }), "duplicate_rule", 409, e => assert.ok(e.fieldErrors?.id));
  assert.equal((await reader.getRuleSet(coreId)).headRevisionId, units.result.revisionId);

  // Update: one revision with a field diff; the unrelated rule keeps its revision; IDs are immutable.
  await rejects(editor.updateRule(coreId, "forms/label", { requestId: "u-rename", expectedRevisionId: label.result.revisionId, rule: judge("forms/renamed") }), "validation", 400, e => assert.ok(e.fieldErrors?.id));
  const updated = await once(editor.updateRule(coreId, "forms/label", { requestId: "u1", expectedRevisionId: label.result.revisionId, rule: judge("forms/label", "Inputs show a visible label.") }));
  assert.notEqual(updated.result.revisionId, label.result.revisionId);
  assert.equal((await reader.getRule(coreId, "css/units")).revisionId, units.result.revisionId, "unrelated rules keep their revision");
  const revision = await reader.getRevision(coreId, updated.result.revisionId!);
  assert.equal(revision.operation, "update"); assert.equal(revision.author, "user:editor"); assert.equal(revision.sequence, 3);
  assert.deepEqual(revision.changes.map(c => c.diff), [[{ path: "judge.criterion", before: "Every input has a visible label.", after: "Inputs show a visible label." }]]);
  await rejects(editor.updateRule(coreId, "forms/label", { requestId: "u-stale", expectedRevisionId: label.result.revisionId, rule: judge("forms/label", "Stale") }), "version_conflict", 409,
    e => assert.deepEqual(e.conflict, { currentVersion: 2, currentRevisionId: updated.result.revisionId }));
  await rejects(editor.updateRule(coreId, "forms/missing", { requestId: "u-missing", expectedRevisionId: "x", rule: judge("forms/missing") }), "not_found", 404);
  const revisionsBefore = await count("design_rule_revisions");
  const same = await once(editor.updateRule(coreId, "forms/label", { requestId: "u-same", expectedRevisionId: updated.result.revisionId!, rule: { ...judge("forms/label", "  Inputs show a visible label. "), summary: "Inputs are labelled." } }));
  assert.deepEqual(same, { result: { ruleSetId: coreId, ruleId: "forms/label", revisionId: updated.result.revisionId, version: 2 }, replayed: false });
  assert.equal(await count("design_rule_revisions"), revisionsBefore, "identical content appends nothing");

  // Exact content at a revision, and absence before creation.
  assert.equal((await reader.getRule(coreId, "forms/label", label.result.revisionId!)).rule.summary, "Inputs are labelled.");
  const asCreated = await reader.getRule(coreId, "forms/label", units.result.revisionId!);
  assert.equal(asCreated.revisionId, label.result.revisionId); assert.equal(asCreated.current, false);
  assert.equal((asCreated.rule as Extract<DesignRule, { enforcement: "judge" }>).judge.criterion, "Every input has a visible label.");
  assert.equal((await reader.getRule(coreId, "forms/label", updated.result.revisionId!)).current, true);
  await rejects(reader.getRule(coreId, "css/units", label.result.revisionId!), "not_found", 404);
  await rejects(reader.getRule(coreId, "forms/label", "no-such-revision"), "not_found", 404);

  // Delete, then restore the delete and an older revision.
  await rejects(editor.deleteRule(coreId, "forms/label", { requestId: "d-stale", expectedRevisionId: label.result.revisionId }), "version_conflict", 409);
  const deleted = await once(editor.deleteRule(coreId, "forms/label", { requestId: "d1", expectedRevisionId: updated.result.revisionId }));
  await rejects(reader.getRule(coreId, "forms/label"), "not_found", 404);
  await rejects(reader.getRule(coreId, "forms/label", deleted.result.revisionId!), "not_found", 404);
  assert.equal((await reader.getRule(coreId, "forms/label", updated.result.revisionId!)).revisionId, updated.result.revisionId);
  await rejects(reader.restoreRevision(coreId, updated.result.revisionId!, { requestId: "restore-reader" }), "forbidden", 403);
  const undeleted = await once(editor.restoreRevision(coreId, updated.result.revisionId!, { requestId: "restore-1" }));
  const restoredRule = await reader.getRule(coreId, "forms/label");
  assert.equal(restoredRule.revisionId, undeleted.result.revisionId);
  assert.equal((restoredRule.rule as Extract<DesignRule, { enforcement: "judge" }>).judge.criterion, "Inputs show a visible label.");
  const restoreRevision = await reader.getRevision(coreId, undeleted.result.revisionId!);
  assert.equal(restoredRule.reference, "AC-001", "restoring a deleted rule preserves its number");
  assert.equal((await reader.getRule(coreId, "ac-001", label.result.revisionId!)).reference, "AC-001");
  assert.equal(restoreRevision.operation, "restore"); assert.equal(restoreRevision.restoredFrom, updated.result.revisionId);
  assert.equal(restoreRevision.changes[0].before, null);
  const older = await once(editor.restoreRevision(coreId, label.result.revisionId!, { requestId: "restore-2", ruleId: "forms/label" }));
  assert.equal(((await reader.getRule(coreId, "forms/label")).rule as Extract<DesignRule, { enforcement: "judge" }>).judge.criterion, "Every input has a visible label.");
  assert.equal((await reader.getRule(coreId, "css/units")).revisionId, units.result.revisionId);
  const before = await count("design_rule_revisions");
  assert.equal((await once(editor.restoreRevision(coreId, label.result.revisionId!, { requestId: "restore-noop" }))).result.revisionId, null);
  assert.equal(await count("design_rule_revisions"), before, "restoring the current state appends nothing");
  await rejects(editor.restoreRevision(coreId, "missing", { requestId: "restore-missing" }), "not_found", 404);
  const redeleted = await once(editor.restoreRevision(coreId, deleted.result.revisionId!, { requestId: "restore-delete" }));
  await rejects(reader.getRule(coreId, "forms/label"), "not_found", 404);
  await once(editor.restoreRevision(coreId, older.result.revisionId!, { requestId: "restore-back" }));
  assert.equal((await reader.getRevision(coreId, redeleted.result.revisionId!)).changes[0].after, null);

  // History by rule, newest first, paged.
  const history = await reader.listRevisions(coreId, { ruleId: "forms/label", limit: 3 });
  assert.equal(history.items.length, 3); assert.ok(history.nextCursor);
  assert.ok(history.items.every(item => item.changes.every(change => change.ruleId === "forms/label")));
  const rest = await reader.listRevisions(coreId, { ruleId: "forms/label", limit: 50, cursor: history.nextCursor });
  assert.deepEqual([...history.items, ...rest.items].map(item => item.operation), ["restore", "restore", "restore", "restore", "delete", "update", "create"]);
  await rejects(reader.listRevisions(coreId, { cursor: history.nextCursor }), "invalid_cursor", 400);
  const listed = await reader.listRules(coreId, { limit: 1 });
  assert.equal(listed.items[0].rule.id, "css/units"); assert.equal((await reader.listRules(coreId, { cursor: listed.nextCursor })).items[0].rule.id, "forms/label");

  // Explanation: the optional plain-English field validates, diffs like any other field and keeps earlier revisions intact.
  const plain = "Every field shows its name. People need to know what to type. For example, the email field is labelled Email.";
  const unexplained = await reader.getRule(coreId, "forms/label");
  await rejects(editor.updateRule(coreId, "forms/label", { requestId: "explain-blank", expectedRevisionId: unexplained.revisionId, rule: { ...unexplained.rule, explanation: " " } }), "validation", 400,
    e => assert.ok(e.fieldErrors?.explanation, JSON.stringify(e.fieldErrors)));
  const explained = await once(editor.updateRule(coreId, "forms/label", { requestId: "explain-1", expectedRevisionId: unexplained.revisionId, rule: { ...unexplained.rule, explanation: ` ${plain} ` } }));
  assert.equal((await reader.getRule(coreId, "forms/label")).rule.explanation, plain);
  assert.deepEqual((await reader.getRevision(coreId, explained.result.revisionId!)).changes.map(c => c.diff), [[{ path: "explanation", before: null, after: plain }]]);
  assert.equal((await reader.getRule(coreId, "forms/label", unexplained.revisionId)).rule.explanation, undefined, "earlier revisions keep their content");

  // Import: one revision, only differences recorded, unchanged rules keep their revision, identical import is a no-op.
  const labelNow = await reader.getRule(coreId, "forms/label");
  const source = { repository: "acme/acorn", path: "design/rules.json", commit: "a".repeat(40) };
  await rejects(editor.importRules(coreId, { owner: "acorn", rules: [lint("css/units")] }, source, "import-editor"), "forbidden", 403);
  await rejects(admin.importRules(coreId, { owner: "acorn", rules: [{ ...lint("css/units"), priority: "P9" } as unknown as DesignRule] }, source, "import-bad"), "validation", 400,
    e => assert.ok(e.fieldErrors?.["rules.0.priority"], JSON.stringify(e.fieldErrors)));
  const manifest = { owner: "acorn", rules: [labelNow.rule, { ...lint("css/units"), priority: "P0" as const }, judge("tables/headers")] };
  const imported = await once(admin.importRules(coreId, manifest, source, "import-1"));
  const importRevision = await reader.getRevision(coreId, imported.result.revisionId!);
  assert.equal(importRevision.operation, "import"); assert.deepEqual(importRevision.source, source);
  assert.deepEqual(importRevision.changes.map(c => c.ruleId), ["css/units", "tables/headers"]);
  assert.equal((await reader.getRule(coreId, "forms/label")).revisionId, labelNow.revisionId, "unchanged rules keep their revision");
  assert.equal((await reader.getRuleSet(coreId)).owner, "acorn");
  assert.equal(imported.result.version, 3, "an owner change bumps the set version");
  const ruleRevisions = await count("design_rule_revisions");
  const again = await once(admin.importRules(coreId, { ...manifest, rules: [...manifest.rules].reverse() }, source, "import-2"));
  assert.equal(again.result.revisionId, null); assert.equal(await count("design_rule_revisions"), ruleRevisions);
  const removal = await once(admin.importRules(coreId, { owner: "acorn", rules: [labelNow.rule, manifest.rules[1]] }, source, "import-3"));
  assert.deepEqual((await reader.getRevision(coreId, removal.result.revisionId!)).changes.map(c => [c.ruleId, c.after]), [["tables/headers", null]]);

  // Export: deterministic, parses as a manifest, and records drift state.
  const exported = await admin.exportDocument(coreId);
  assert.equal(exported.content, (await admin.exportDocument("acorn-ui")).content);
  assert.ok(exported.content.endsWith("}\n") && exported.content.includes('\n  "rules": ['));
  const document = JSON.parse(exported.content);
  assert.deepEqual(document.generatedBy, { tool: "bugspray", ruleSet: "acorn-ui", revision: removal.result.revisionId, note: "Read-only snapshot exported from Bugspray. Edit rules in Bugspray; changes here are overwritten." });
  const reparsed = designRuleManifestSchema.parse(document);
  assert.deepEqual(reparsed.rules.map(rule => rule.id), ["css/units", "forms/label"]);
  assert.equal(reparsed.owner, "acorn"); assert.ok(!("generatedBy" in reparsed));
  assert.equal(reparsed.rules.find(rule => rule.id === "forms/label")?.explanation, plain, "exports keep the explanation");
  assert.deepEqual(Object.keys(document.rules[1]).slice(0, 3), ["id", "summary", "explanation"], "the explanation is exported beside the summary");
  assert.ok(!("explanation" in document.rules[0]), "a rule without one exports exactly as before");
  const roundTrip = await once(admin.importRules(coreId, reparsed, source, "import-roundtrip"));
  assert.equal(roundTrip.result.revisionId, null, "an exported document imports as a no-op");
  await rejects(editor.recordExport(coreId, { revisionId: exported.revisionId!, commit: "c1", blobSha: "b1", branch: "main" }), "forbidden", 403);
  await rejects(admin.recordExport(coreId, { revisionId: "missing", commit: "c1", blobSha: "b1", branch: "main" }), "not_found", 404);
  const recorded = await once(admin.recordExport(coreId, { revisionId: exported.revisionId!, commit: "c1", blobSha: "b1", branch: "main" }));
  assert.equal(recorded.export.status, "in_sync"); assert.equal(recorded.export.lastExport?.author, "user:admin");
  await editor.createRule(coreId, { requestId: "r-after-export", rule: judge("forms/errors") });
  assert.equal((await reader.getRuleSet(coreId)).export.status, "behind");
  const empty = await admin.createRuleSet({ requestId: "set-empty", name: "empty" });
  assert.equal((await reader.getRuleSet("empty")).export.status, "not_bound");
  await rejects(admin.exportDocument(empty.result.ruleSetId), "empty_rule_set", 409);

  // Projects: precedence across sets, hidden duplicates, administer only.
  const extra = await admin.createRuleSet({ requestId: "set-extra", name: "billing-ui", owner: "billing" });
  await editor.createRule("billing-ui", { requestId: "x1", rule: judge("forms/label", "Billing labels.") });
  await editor.createRule("billing-ui", { requestId: "x2", rule: lint("billing/totals") });
  await rejects(editor.createProject({ requestId: "p-editor", key: "billing", name: "Billing", ruleSets: ["acorn-ui"] }), "forbidden", 403);
  await rejects(admin.createProject({ requestId: "p-bad", key: "billing", name: "Billing", ruleSets: ["nope"] }), "validation", 400, e => assert.ok(e.fieldErrors?.ruleSets));
  await rejects(admin.createProject({ requestId: "p-twice", key: "billing", name: "Billing", ruleSets: ["acorn-ui", coreId] }), "validation", 400);
  const project = await once(admin.createProject({ requestId: "p1", key: "billing", name: "Billing", ruleSets: ["acorn-ui", extra.result.ruleSetId], clefMinConfidence: 0.8 }));
  assert.deepEqual(project.result, { projectId: (await reader.getProject("billing")).id, key: "billing", revisionId: null, version: 1 });
  assert.equal((await admin.createProject({ requestId: "p1", key: "billing", name: "Billing", ruleSets: ["acorn-ui", extra.result.ruleSetId], clefMinConfidence: 0.8 })).replayed, true);
  await rejects(admin.createProject({ requestId: "p-dup", key: "billing", name: "Again", ruleSets: ["acorn-ui"] }), "key_conflict", 409);
  assert.equal(await reader.countProjects(), 1);
  assert.deepEqual((await reader.listProjects()).map(p => p.ruleSets.map(set => set.name)), [["acorn-ui", "billing-ui"]]);
  const rules = await reader.listProjectRules("billing");
  const shadowed = rules.items.find(item => item.ruleSet.name === "billing-ui" && item.rule.id === "forms/label");
  assert.deepEqual(shadowed?.hiddenBy, { id: coreId, name: "acorn-ui" }); assert.equal(shadowed?.position, 1);
  assert.equal(rules.items.find(item => item.ruleSet.id === coreId && item.rule.id === "forms/label")?.hiddenBy, null);
  assert.equal(rules.items.find(item => item.rule.id === "billing/totals")?.hiddenBy, null);
  const loaded = await reader.loadProjectRuleSets("billing");
  assert.deepEqual(loaded.ruleSets.map(set => [set.name, set.owner, set.rules.length]), [["acorn-ui", "acorn", 3], ["billing-ui", "billing", 2]]);
  assert.equal(loaded.ruleSets[0].repository?.repositoryId, 7); assert.equal(loaded.project.clefMinConfidence, 0.8);
  assert.deepEqual((await reader.getRuleSet(coreId)).projects, [{ key: "billing", name: "Billing", position: 0 }]);
  await editor.updateRule(coreId, "css/units", { requestId: "edit-used", expectedRevisionId: (await reader.getRule(coreId, "css/units")).revisionId, rule: lint("css/units") });
  await rejects(admin.updateProject("billing", { requestId: "p-stale", expectedVersion: 9, name: "x" }), "version_conflict", 409, e => assert.equal(e.conflict?.currentVersion, 1));
  const reordered = await once(admin.updateProject("billing", { requestId: "p2", expectedVersion: 1, ruleSets: ["billing-ui", "acorn-ui"], clefMinConfidence: null }));
  assert.equal(reordered.result.version, 2);
  const after = await reader.getProject("billing");
  assert.deepEqual(after.ruleSets.map(set => [set.name, set.position]), [["billing-ui", 0], ["acorn-ui", 1]]); assert.equal(after.clefMinConfidence, null);
  assert.equal((await reader.listProjectRules("billing")).items.find(item => item.ruleSet.id === coreId && item.rule.id === "forms/label")?.hiddenBy?.name, "billing-ui");
  // Recording needs no role and no request ID; an unknown key records nothing.
  assert.deepEqual(after.repositories, []);
  await once(reader.recordProjectRepository("billing", "Acme/Billing"));
  await reader.recordProjectRepository("missing", "acme/billing");
  await rejects(reader.recordProjectRepository("billing", "not a repository"), "validation", 400);
  assert.deepEqual((await reader.getProject("billing")).repositories.map(item => item.repository), ["acme/billing"]);
  assert.equal(await count("ui_review_project_repositories"), 1);
  await rejects(admin.deleteProject("billing", { requestId: "p-del-stale", expectedVersion: 1 }), "version_conflict", 409);
  await once(admin.deleteProject("billing", { requestId: "p-del", expectedVersion: 2 }));
  assert.equal((await admin.deleteProject("billing", { requestId: "p-del", expectedVersion: 2 })).replayed, true);
  await rejects(reader.getProject("billing"), "not_found", 404);
  assert.equal(await count("ui_review_project_rule_sets"), 0);
  assert.equal(await count("ui_review_project_repositories"), 0, "the delete removes the project's repositories");

  // A long history pages with bounded reads.
  let head = (await reader.getRule(coreId, "forms/errors")).revisionId;
  for (let i = 0; i < 110; i++) {
    head = (await editor.updateRule(coreId, "forms/errors", { requestId: `churn-${i}`, expectedRevisionId: head, rule: judge("forms/errors", `Errors are announced (${i}).`) })).result.revisionId!;
  }
  const long = await reader.listRevisions(coreId, { limit: 200 });
  const total = Number((await store.all("SELECT COUNT(*) AS n FROM design_rule_revisions WHERE rule_set_id = ?", [coreId]))[0].n);
  assert.ok(total > 100); assert.equal(long.items.length, total); assert.equal(long.items[0].id, head);
  assert.ok(long.items.every(item => item.changes.length > 0));
  assert.equal((await reader.listRuleSets()).items.length, 3);

  // Limit and atomic rollback: a failing statement after admission leaves no receipt, revision or rule.
  // Statement count is constant in the number of rules: D1 counts each batch statement as a query.
  const many = Array.from({ length: 225 }, (_, i) => lint(`bulk/rule-${String(i).padStart(3, "0")}`));
  const full = { version: 1, owner: "empty", rules: many };
  assert.equal(designRuleManifestSchema.parse(full).rules.length, 225);
  assert.equal(designRuleManifestSchema.safeParse({ ...full, rules: [...many, lint("bulk/over")] }).success, false);
  const statements = async (rules: DesignRule[], requestId: string) => {
    await admin.importRules("empty", { owner: "empty", rules }, source, requestId);
    return batches.at(-1)!.length;
  };
  const small = await statements(many.slice(0, 2), "import-two");
  assert.equal(await statements(many, "import-many"), small, "a 225-rule import uses as many statements as a 2-rule import");
  assert.ok(small <= 6, `${small} statements`);
  assert.equal((await reader.getRuleSet("empty")).ruleCount, 225);
  await rejects(editor.createRule("empty", { requestId: "over", rule: lint("bulk/over") }), "rule_limit", 409);
  const tables = ["catalog_mutations", "design_rule_revisions", "design_rule_revision_changes", "design_rules"];
  const snapshot = async () => Promise.all(tables.map(count));
  const state = await snapshot();
  const broken = createDesignRules({ ...store, batch: commands => store.batch(commands.map(c => c.sql.includes("UPDATE design_rule_sets SET head_revision_id") ? { ...c, sql: c.sql.replace("head_revision_id = ?", "version = 0 * length(?)") } : c)) }, context);
  await assert.rejects(broken.createRule(coreId, { requestId: "rollback", rule: judge("forms/rollback") }));
  assert.deepEqual(await snapshot(), state, "a failed statement rolls back the whole mutation");
  assert.equal(await count("design_rule_sets"), 3);

  // lint.introducedIn survives create, update, revision diffs, export and re-import.
  await admin.createRuleSet({ requestId: "set-lint", name: "lint-ui" });
  const versioned = (version: string): DesignRule => ({ id: "css/tokens", summary: "Tokens only.", source: "css.md", priority: "P2", appliesTo: undefined, enforcement: "lint", lint: { tool: "stylelint", rule: "acme/tokens", introducedIn: { package: "@acme/ui-lint", version } } });
  const lintCreated = await editor.createRule("lint-ui", { requestId: "lint-create", rule: versioned("1.2.0") });
  const lintOf = (rule: DesignRule) => rule.enforcement === "lint" ? rule.lint : null;
  assert.deepEqual(lintOf((await reader.getRule("lint-ui", "css/tokens")).rule), lintOf(versioned("1.2.0")));
  const lintUpdated = await editor.updateRule("lint-ui", "css/tokens", { requestId: "lint-update", expectedRevisionId: lintCreated.result.revisionId, rule: versioned("1.3.0") });
  assert.deepEqual((await reader.getRevision("lint-ui", lintUpdated.result.revisionId!)).changes[0].diff, [{ path: "lint.introducedIn.version", before: "1.2.0", after: "1.3.0" }]);
  const lintExport = await admin.exportDocument("lint-ui");
  const exportedRules = designRuleManifestSchema.parse(JSON.parse(lintExport.content)).rules;
  assert.deepEqual(exportedRules.map(lintOf), [lintOf(versioned("1.3.0"))]);
  assert.equal((await admin.importRules("lint-ui", { owner: "lint-ui", rules: exportedRules }, source, "lint-reimport")).result.revisionId, null, "an exported introducedIn re-imports unchanged");

  // Project change detection: stored on create, replaced or cleared by update, left alone when absent.
  const custom = { preset: "custom" as const, componentSources: [{ packages: ["@acme/ui-*"], tagPrefix: "Acme", namePrefix: null }], surfaces: { table: ["DataGrid"], wizard: ["Stepper"] } };
  await admin.createProject({ requestId: "cd-create", key: "detect", name: "Detect", ruleSets: ["lint-ui"], changeDetection: custom });
  assert.deepEqual((await reader.getProject("detect")).changeDetection, custom);
  await rejects(admin.createProject({ requestId: "cd-create", key: "detect", name: "Detect", ruleSets: ["lint-ui"], changeDetection: { preset: "acorn" } }), "request_conflict", 409);
  await rejects(admin.updateProject("detect", { requestId: "cd-bad", expectedVersion: 1, changeDetection: { preset: "custom", componentSources: [], surfaces: {} } }), "validation", 400);
  await admin.updateProject("detect", { requestId: "cd-name", expectedVersion: 1, name: "Detection" });
  assert.deepEqual((await reader.getProject("detect")).changeDetection, custom, "an absent changeDetection is unchanged");
  await admin.updateProject("detect", { requestId: "cd-acorn", expectedVersion: 2, changeDetection: { preset: "acorn" } });
  assert.deepEqual((await reader.loadProjectRuleSets("detect")).project.changeDetection, { preset: "acorn" });
  await rejects(admin.updateProject("detect", { requestId: "cd-acorn", expectedVersion: 2, changeDetection: null }), "request_conflict", 409);
  await admin.updateProject("detect", { requestId: "cd-clear", expectedVersion: 3, changeDetection: null });
  assert.equal((await reader.getProject("detect")).changeDetection, null);
  assert.equal((await admin.createProject({ requestId: "cd-none", key: "plain", name: "Plain", ruleSets: ["lint-ui"] })).result.version, 1);
  assert.equal((await reader.getProject("plain")).changeDetection, null);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON; CREATE TABLE artifacts(id TEXT PRIMARY KEY,finding_id TEXT,repro_run_id TEXT,kind TEXT,filename TEXT,mime_type TEXT,size_bytes INTEGER,storage_path TEXT,created_at TEXT)");
  initializeCatalog(db); initializeDesignRules(db); initializeDesignRules(db);
  try { await checkDesignRules(createSqliteCatalogStore(db)); } finally { db.close(); }
  console.log("Design rule sets: revisions, restore, exact reads, import, export, projects, permissions, idempotency and atomic writes passed");
}
