import { z } from "zod";
import { designRuleManifestSchema, type DesignRule } from "../../shared/design-rules.js";
import {
  createDesignRuleSchema, createRuleSetSchema, deleteDesignRuleSchema, ruleListSchema, updateDesignRuleSchema, updateRuleSetSchema
} from "../../shared/design-rule-sets.js";
import { CatalogError, catalogWriteError, parseCatalog } from "./catalog-common.js";
import { catalogCursor, catalogPage } from "./catalog-pagination.js";
import type { CatalogRow, CatalogStore, CatalogValue } from "./catalog-store.js";
import { designRuleAuthor, type DesignRuleContext, type DesignRules } from "./design-rule-types.js";
import { canonicalJson, designRuleHash, maxRulesPerSet, parseDesignRules, parseRule, repositoryColumns } from "./design-rules-content.js";
import { designRuleProjects } from "./design-rules-projects.js";
import { designRuleReads, setRef } from "./design-rules-read.js";
import { designRuleRevisions } from "./design-rules-revisions.js";
import { designRuleWriter, mutationResult, ruleLimitError, ruleSetMutator, transitionsTo, type RulePlan } from "./design-rules-write.js";

const exportNote = "Read-only snapshot exported from Bugspray. Edit rules in Bugspray; changes here are overwritten.";
const exportRecordSchema = z.strictObject({
  revisionId: z.string().min(1).max(64), commit: z.string().min(1).max(64), blobSha: z.string().min(1).max(64), branch: z.string().min(1).max(200)
});
const forbidden = (action: string) => new CatalogError(403, "forbidden", `Your Bugspray role cannot ${action}.`);

export function createDesignRules(store: CatalogStore, context: DesignRuleContext): DesignRules {
  const reads = designRuleReads(store, context), writer = designRuleWriter(store, context);
  const mutate = ruleSetMutator(writer, context, reads.resolveSetRow);
  const requireWrite = () => { if (!context.canWrite) throw forbidden("edit design rules"); };
  const requireAdmin = () => { if (!context.administer) throw forbidden("administer design rule sets"); };
  const setNameError = (error: unknown) => catalogWriteError(error, "design_rule_sets.name", "A rule set already uses this name.", "Choose a different rule set name.");

  async function currentRuleRow(ruleSetId: string, ruleId: string) {
    return (await store.all("SELECT * FROM design_rules WHERE rule_set_id = ? AND rule_id = ?", [ruleSetId, ruleId]))[0];
  }
  /** After a failed rule guard: 404 when the rule is gone, 409 with the current revision when it changed. */
  async function ruleConflict(ruleSetId: string, ruleId: string, expectedRevisionId: string) {
    const row = await currentRuleRow(ruleSetId, ruleId);
    if (!row) throw new CatalogError(404, "not_found", "Rule not found in this rule set.");
    if (row.revision_id !== expectedRevisionId) {
      const set = await reads.resolveSetRow(ruleSetId);
      throw new CatalogError(409, "version_conflict", "This rule changed. Refresh it before saving again.", undefined,
        { currentVersion: Number(set.version), currentRevisionId: String(row.revision_id) });
    }
  }
  /** Update or delete of one rule, guarded by the revision the caller last read. `next` returns undefined for no change. */
  async function guardedRulePlan(set: CatalogRow, ruleId: string, expectedRevisionId: string, operation: "update" | "delete", next: (before: string) => string | null | undefined): Promise<RulePlan> {
    const setId = String(set.id), current = await currentRuleRow(setId, ruleId);
    if (!current || current.revision_id !== expectedRevisionId) await ruleConflict(setId, ruleId, expectedRevisionId);
    const before = String(current!.rule_json), after = next(before);
    return { transitions: after === undefined ? [] : [{ ruleId, before, after }], revision: { operation }, unchangedRevisionId: expectedRevisionId,
      predicate: ruleGuard, values: [setId, ruleId, expectedRevisionId], diagnose: () => ruleConflict(setId, ruleId, expectedRevisionId) };
  }
  const ruleGuard = "SELECT 1 FROM design_rules WHERE rule_set_id = ? AND rule_id = ? AND revision_id = ?";
  const headGuard = "SELECT 1 FROM design_rule_sets WHERE id = ? AND head_revision_id IS ? AND version = ?";

  const api: Omit<DesignRules, keyof ReturnType<typeof designRuleProjects> | "listRevisions" | "getRevision" | "restoreRevision" | "getRule"> = {
    async listRuleSets() {
      return { items: await reads.summaries(await reads.listSetRows()), capabilities: { canAdminister: context.administer } };
    },
    getRuleSet: ruleSet => reads.resolveSet(ruleSet),
    async createRuleSet(raw) {
      requireAdmin();
      const input = parseCatalog(createRuleSetSchema, raw);
      const hash = await designRuleHash({ operation: "create_rule_set", input });
      const previous = await writer.receipt(input.requestId, hash);
      if (previous) return mutationResult(previous, true);
      const id = crypto.randomUUID();
      const committed = await writer.commit("create_rule_set", input.requestId, hash, { id, version: 1, definitionId: id }, "SELECT 1", [], attempt => [{
        sql: `INSERT INTO design_rule_sets (id, name, owner, description, repository, repository_id, path, branch, version, author, created_at, updated_at)
          SELECT ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ? WHERE ${attempt.admitted}`,
        values: [id, input.name, input.owner ?? input.name, input.description ?? null, ...repositoryColumns(input.repository ?? null),
          designRuleAuthor(context), attempt.now, attempt.now, ...attempt.admission]
      }], setNameError);
      if (!committed) throw new CatalogError(409, "request_conflict", "This request ID is already in use.");
      return mutationResult(committed.receipt, committed.replayed);
    },
    async updateRuleSet(ruleSet, raw) {
      requireAdmin();
      const input = parseCatalog(updateRuleSetSchema, raw);
      const set = await reads.resolveSetRow(ruleSet), id = String(set.id);
      const hash = await designRuleHash({ operation: "update_rule_set", id, input });
      const previous = await writer.receipt(input.requestId, hash);
      if (previous) return mutationResult(previous, true);
      const assignments = ["version = version + 1", "updated_at = ?"];
      const values: CatalogValue[] = [];
      for (const [column, value] of [["name", input.name], ["description", input.description], ["owner", input.owner]] as const) {
        if (value !== undefined) { assignments.push(`${column} = ?`); values.push(value); }
      }
      if (input.repository !== undefined) { assignments.push("repository = ?", "repository_id = ?", "path = ?", "branch = ?"); values.push(...repositoryColumns(input.repository)); }
      const version = input.expectedVersion + 1;
      const committed = await writer.commit("update_rule_set", input.requestId, hash, { id: set.head_revision_id === null ? id : String(set.head_revision_id), version, definitionId: id },
        "SELECT 1 FROM design_rule_sets WHERE id = ? AND version = ?", [id, input.expectedVersion], attempt => [{
          sql: `UPDATE design_rule_sets SET ${assignments.join(", ")} WHERE id = ? AND version = ? AND ${attempt.admitted}`,
          values: [attempt.now, ...values, id, input.expectedVersion, ...attempt.admission]
        }], setNameError);
      if (committed) return mutationResult(committed.receipt, committed.replayed);
      const current = await reads.resolveSetRow(id);
      throw new CatalogError(409, "version_conflict", "This rule set changed. Refresh it before saving again.", undefined, { currentVersion: Number(current.version) });
    },

    async listRules(ruleSet, query = {}) {
      const { limit, cursor } = parseCatalog(ruleListSchema, query);
      const summary = await reads.resolveSet(ruleSet), ref = setRef(summary), scope = `rules:v1:${summary.id}`;
      const after = catalogCursor(cursor, scope);
      const rows = await store.all(`SELECT *, rule_id AS name_key, rule_id AS id FROM design_rules
        LEFT JOIN design_rule_references USING (rule_set_id, rule_id) WHERE rule_set_id = ? ${after ? "AND rule_id > ?" : ""}
        ORDER BY rule_id LIMIT ?`, [summary.id, ...(after ? [after[1]] : []), (limit ?? maxRulesPerSet) + 1]);
      return { ruleSet: summary, ...catalogPage(rows, limit ?? maxRulesPerSet, scope, row => reads.storedDesignRule(ref, row)) };
    },
    async createRule(ruleSet, raw) {
      requireWrite();
      const input = parseCatalog(createDesignRuleSchema, raw), rule = parseRule(input.rule), after = canonicalJson(rule);
      return mutate("create_rule", ruleSet, input.requestId, { rule: after }, async set => ({
        transitions: [{ ruleId: rule.id, before: null, after }], revision: { operation: "create" },
        predicate: `SELECT 1 FROM design_rule_sets s WHERE s.id = ? AND NOT EXISTS (SELECT 1 FROM design_rules WHERE rule_set_id = s.id AND rule_id = ?)
          AND (SELECT COUNT(*) FROM design_rules WHERE rule_set_id = s.id) < ?`,
        values: [String(set.id), rule.id, maxRulesPerSet],
        async diagnose() {
          if (await currentRuleRow(String(set.id), rule.id)) throw new CatalogError(409, "duplicate_rule", "This rule set already has a rule with this ID.", { id: ["Choose a different rule ID."] });
          if ((await reads.currentRules(String(set.id))).size >= maxRulesPerSet) ruleLimitError();
        }
      }), rule.id);
    },
    async updateRule(ruleSet, ruleId, raw) {
      requireWrite();
      const input = parseCatalog(updateDesignRuleSchema, raw), rule = parseRule(input.rule);
      if (rule.id !== ruleId) throw new CatalogError(400, "validation", "Rule IDs cannot change. Delete the rule and create it with the new ID.", { id: ["Rule IDs cannot change."] });
      const after = canonicalJson(rule);
      return mutate("update_rule", ruleSet, input.requestId, { expectedRevisionId: input.expectedRevisionId, rule: after },
        set => guardedRulePlan(set, ruleId, input.expectedRevisionId, "update", before => before === after ? undefined : after), ruleId);
    },
    async deleteRule(ruleSet, ruleId, raw) {
      requireWrite();
      const input = parseCatalog(deleteDesignRuleSchema, raw);
      return mutate("delete_rule", ruleSet, input.requestId, { expectedRevisionId: input.expectedRevisionId },
        set => guardedRulePlan(set, ruleId, input.expectedRevisionId, "delete", () => null), ruleId);
    },

    async importRules(ruleSet, manifest, source, requestId) {
      requireAdmin();
      const parsed = parseDesignRules(designRuleManifestSchema, { version: 1, owner: manifest.owner, rules: manifest.rules });
      const target = new Map<string, string | null>(parsed.rules.map(rule => [rule.id, canonicalJson(rule)]));
      return mutate("import_rules", ruleSet, requestId, { owner: parsed.owner, rules: [...target.values()].sort(), source }, async set => {
        const current = await reads.currentRules(String(set.id));
        for (const ruleId of current.keys()) if (!target.has(ruleId)) target.set(ruleId, null);
        const ownerChanged = set.owner !== parsed.owner, version = Number(set.version) + (ownerChanged ? 1 : 0);
        return { transitions: transitionsTo(current, target), revision: { operation: "import", source }, version,
          predicate: headGuard, values: [String(set.id), set.head_revision_id as string | null, Number(set.version)],
          extra: attempt => ownerChanged ? [{
            sql: `UPDATE design_rule_sets SET owner = ?, version = version + 1, updated_at = ? WHERE id = ? AND ${attempt.admitted}`,
            values: [parsed.owner, attempt.now, String(set.id), ...attempt.admission]
          }] : [] };
      });
    },
    async exportDocument(ruleSet) {
      const summary = await reads.resolveSet(ruleSet);
      const rows = await store.all("SELECT * FROM design_rules WHERE rule_set_id = ? ORDER BY rule_id", [summary.id]);
      if (!rows.length) throw new CatalogError(409, "empty_rule_set", "Add at least one rule before exporting; a rules.json needs one rule.");
      const rules: DesignRule[] = rows.map(row => reads.storedDesignRule(summary, row).rule);
      const document = { version: 1, owner: summary.owner, generatedBy: { tool: "bugspray", ruleSet: summary.name, revision: summary.headRevisionId, note: exportNote }, rules };
      return { content: `${JSON.stringify(document, null, 2)}\n`, revisionId: summary.headRevisionId, ruleSet: summary };
    },
    async recordExport(ruleSet, raw) {
      requireAdmin();
      const record = parseCatalog(exportRecordSchema, raw), set = await reads.resolveSetRow(ruleSet), id = String(set.id);
      if (!(await store.all("SELECT 1 FROM design_rule_revisions WHERE id = ? AND rule_set_id = ?", [record.revisionId, id])).length)
        throw new CatalogError(404, "not_found", "Revision not found in this rule set.");
      await store.batch([{
        sql: `UPDATE design_rule_sets SET last_export_revision_id = ?, last_export_commit = ?, last_export_blob_sha = ?, last_export_branch = ?,
          last_exported_at = ?, last_export_author = ? WHERE id = ?`,
        values: [record.revisionId, record.commit, record.blobSha, record.branch, new Date().toISOString(), designRuleAuthor(context), id]
      }]);
      return reads.resolveSet(id);
    }
  };
  const revisions = designRuleRevisions(store, context, reads, mutate, requireWrite);
  return { ...api, ...revisions, ...designRuleProjects(store, context, reads, writer, requireAdmin) };
}
