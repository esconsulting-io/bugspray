import { restoreRuleRevisionSchema, ruleRevisionListSchema } from "../../shared/design-rule-sets.js";
import { CatalogError, parseCatalog } from "./catalog-common.js";
import { catalogCursor, catalogPage } from "./catalog-pagination.js";
import type { CatalogStore } from "./catalog-store.js";
import type { DesignRuleContext, DesignRules } from "./design-rule-types.js";
import type { designRuleReads } from "./design-rules-read.js";
import { setRef } from "./design-rules-read.js";
import { maxRulesPerSet } from "./design-rules-content.js";
import { ruleCountAfter, ruleLimitError, transitionsTo, type ruleSetMutator } from "./design-rules-write.js";

// The latest change to one rule at or before a revision: an index seek on (rule_set_id, rule_id, sequence DESC).
const asOf = `SELECT t.id AS target_id, c.after_json AS rule_json, c.revision_id, r.author, r.created_at AS updated_at, refs.reference,
    (SELECT revision_id FROM design_rules WHERE rule_set_id = t.rule_set_id AND rule_id = ?) AS current_revision_id
  FROM design_rule_revisions t
  LEFT JOIN design_rule_revision_changes c ON c.rule_set_id = t.rule_set_id AND c.rule_id = ? AND c.sequence = (
    SELECT MAX(sequence) FROM design_rule_revision_changes WHERE rule_set_id = t.rule_set_id AND rule_id = ? AND sequence <= t.sequence)
  LEFT JOIN design_rule_revisions r ON r.id = c.revision_id
  LEFT JOIN design_rule_references refs ON refs.rule_set_id = c.rule_set_id AND refs.rule_id = c.rule_id
  WHERE t.id = ? AND t.rule_set_id = ?`;

export function designRuleRevisions(store: CatalogStore, context: DesignRuleContext, reads: ReturnType<typeof designRuleReads>,
  mutate: ReturnType<typeof ruleSetMutator>, requireWrite: () => void): Pick<DesignRules, "getRule" | "listRevisions" | "getRevision" | "restoreRevision"> {
  const revisionNotFound = () => new CatalogError(404, "not_found", "Revision not found in this rule set.");
  async function ruleAsOf(ruleSetId: string, ruleId: string, revisionId: string) {
    const row = (await store.all(asOf, [ruleId, ruleId, ruleId, revisionId, ruleSetId]))[0];
    if (!row) throw revisionNotFound();
    return row;
  }
  return {
    async getRule(ruleSet, ruleId, revisionId) {
      const set = await reads.resolveSetRow(ruleSet), ref = setRef(set);
      if (!ruleId.includes("/")) {
        const match = (await store.all("SELECT rule_id FROM design_rule_references WHERE rule_set_id = ? AND reference = ?", [ref.id, ruleId.toUpperCase()]))[0];
        if (!match) throw new CatalogError(404, "not_found", "Rule reference not found in this rule set.");
        ruleId = String(match.rule_id);
      }
      if (revisionId === undefined) {
        const row = (await store.all("SELECT * FROM design_rules LEFT JOIN design_rule_references USING (rule_set_id, rule_id) WHERE rule_set_id = ? AND rule_id = ?", [ref.id, ruleId]))[0];
        if (!row) throw new CatalogError(404, "not_found", "Rule not found in this rule set.");
        return { ...reads.storedDesignRule(ref, row), current: true };
      }
      const row = await ruleAsOf(ref.id, ruleId, revisionId);
      if (row.rule_json === null) throw new CatalogError(404, "not_found", "This rule did not exist at that revision.");
      return { ...reads.storedDesignRule(ref, row), current: row.revision_id === row.current_revision_id };
    },
    async listRevisions(ruleSet, query = {}) {
      const { ruleId, limit, cursor } = parseCatalog(ruleRevisionListSchema, query);
      const set = await reads.resolveSetRow(ruleSet), ref = setRef(set);
      const scope = JSON.stringify(["rule-revisions:v1", ref.id, ruleId ?? null]), after = catalogCursor(cursor, scope);
      if (after && !/^[1-9]\d{0,15}$/.test(after[1])) throw new CatalogError(400, "invalid_cursor", "This revision page link is invalid. Return to the first page.");
      const rows = await store.all(`SELECT r.*, CAST(r.sequence AS TEXT) AS name_key FROM design_rule_revisions r
        WHERE r.rule_set_id = ? ${ruleId ? "AND EXISTS (SELECT 1 FROM design_rule_revision_changes c WHERE c.revision_id = r.id AND c.rule_id = ?)" : ""}
        ${after ? "AND r.sequence < ?" : ""} ORDER BY r.sequence DESC LIMIT ?`,
      [ref.id, ...(ruleId ? [ruleId] : []), ...(after ? [Number(after[1])] : []), limit + 1]);
      const page = catalogPage(rows, limit, scope, row => row);
      return { ruleSet: ref, items: await reads.revisions(ref, page.items, ruleId), nextCursor: page.nextCursor };
    },
    async getRevision(ruleSet, revisionId) {
      const set = await reads.resolveSetRow(ruleSet), ref = setRef(set);
      const rows = await store.all("SELECT * FROM design_rule_revisions WHERE id = ? AND rule_set_id = ?", [revisionId, ref.id]);
      if (!rows.length) throw revisionNotFound();
      return (await reads.revisions(ref, rows))[0];
    },
    async restoreRevision(ruleSet, revisionId, raw) {
      requireWrite();
      const input = parseCatalog(restoreRuleRevisionSchema, raw);
      return mutate("restore_revision", ruleSet, input.requestId, { revisionId, ruleId: input.ruleId ?? null }, async set => {
        const setId = String(set.id), target = new Map<string, string | null>();
        if (input.ruleId) {
          const row = await ruleAsOf(setId, input.ruleId, revisionId);
          if (row.rule_json === null && row.current_revision_id === null) throw new CatalogError(404, "not_found", "This rule did not exist at that revision.");
          target.set(input.ruleId, row.rule_json === null ? null : String(row.rule_json));
        } else {
          const touched = await store.all(`SELECT c.rule_id, c.after_json FROM design_rule_revision_changes c
            JOIN design_rule_revisions r ON r.id = c.revision_id WHERE r.id = ? AND r.rule_set_id = ?`, [revisionId, setId]);
          if (!touched.length && !(await store.all("SELECT 1 FROM design_rule_revisions WHERE id = ? AND rule_set_id = ?", [revisionId, setId])).length) throw revisionNotFound();
          for (const row of touched) target.set(String(row.rule_id), row.after_json === null ? null : String(row.after_json));
        }
        const current = await reads.currentRules(setId), transitions = transitionsTo(current, target);
        if (ruleCountAfter(current, transitions) > maxRulesPerSet) ruleLimitError();
        return { transitions, revision: { operation: "restore", restoredFrom: revisionId },
          predicate: "SELECT 1 FROM design_rule_sets WHERE id = ? AND head_revision_id IS ?", values: [setId, set.head_revision_id as string | null] };
      }, input.ruleId);
    }
  };
}
