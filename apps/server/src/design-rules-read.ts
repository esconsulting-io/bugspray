import type { RuleRevision, RuleSetExportState, RuleSetRef, RuleSetSummary, StoredDesignRule } from "../../shared/design-rule-sets.js";
import { CatalogError } from "./catalog-common.js";
import type { CatalogRow, CatalogStore } from "./catalog-store.js";
import type { DesignRuleContext } from "./design-rule-types.js";
import { editStamps, ruleSetRepository, storedJson, storedRule } from "./design-rules-content.js";

const setSelect = `SELECT s.*, (SELECT COUNT(*) FROM design_rules r WHERE r.rule_set_id = s.id) AS rule_count FROM design_rule_sets s`;

/**
 * Project links for one row (filtered) or a whole listing (unfiltered): D1 binds at most 100 parameters per
 * statement, so an ID list sized by the data is never bound.
 */
export function linkedRows(store: CatalogStore, select: string, column: string, order: string, rows: CatalogRow[]) {
  const one = rows.length === 1 ? [String(rows[0].id)] : [];
  return store.all(`${select} ${one.length ? `WHERE ${column} = ?` : ""} ORDER BY ${order}`, one);
}
export const setRef = (row: CatalogRow): RuleSetRef => ({ id: String(row.id), name: String(row.name) });

function exportState(row: CatalogRow): RuleSetExportState {
  const lastExport = row.last_export_revision_id === null ? null : {
    revisionId: String(row.last_export_revision_id), commit: String(row.last_export_commit), blobSha: String(row.last_export_blob_sha),
    branch: String(row.last_export_branch), exportedAt: String(row.last_exported_at), author: String(row.last_export_author)
  };
  const status = row.repository === null ? "not_bound" : !lastExport ? "never_exported" : row.head_revision_id !== lastExport.revisionId ? "behind" : "in_sync";
  return { status, lastExport };
}

export function designRuleReads(store: CatalogStore, context: DesignRuleContext) {
  const capabilities = { canEdit: context.canWrite, canAdminister: context.administer };
  async function summaries(rows: CatalogRow[]): Promise<RuleSetSummary[]> {
    if (!rows.length) return [];
    const usage = await linkedRows(store, `SELECT ps.rule_set_id, ps.position, p.key, p.name FROM ui_review_project_rule_sets ps
      JOIN ui_review_projects p ON p.id = ps.project_id`, "ps.rule_set_id", "p.key", rows);
    return rows.map(row => ({
      id: String(row.id), name: String(row.name), description: row.description === null ? null : String(row.description),
      owner: String(row.owner), repository: ruleSetRepository(row), ...editStamps(row),
      headRevisionId: row.head_revision_id === null ? null : String(row.head_revision_id), ruleCount: Number(row.rule_count), export: exportState(row),
      projects: usage.filter(u => u.rule_set_id === row.id).map(u => ({ key: String(u.key), name: String(u.name), position: Number(u.position) })),
      capabilities
    }));
  }
  /** A rule set by ID or name; an ID match wins over a set whose name happens to look like that ID. */
  async function resolveSetRow(ruleSet: string) {
    const row = (await store.all(`${setSelect} WHERE s.id = ? OR s.name = ? ORDER BY s.id = ? DESC LIMIT 1`, [ruleSet, ruleSet, ruleSet]))[0];
    if (!row) throw new CatalogError(404, "not_found", "Rule set not found.");
    return row;
  }
  async function currentRules(ruleSetId: string) {
    const rows = await store.all("SELECT rule_id, rule_json FROM design_rules WHERE rule_set_id = ?", [ruleSetId]);
    return new Map(rows.map(row => [String(row.rule_id), String(row.rule_json)]));
  }
  async function revisions(ruleSet: RuleSetRef, rows: CatalogRow[], ruleId?: string): Promise<RuleRevision[]> {
    if (!rows.length) return [];
    // A page is a contiguous sequence range, so its changes are one range read with a fixed parameter count.
    const sequences = rows.map(row => Number(row.sequence));
    const changes = await store.all(`SELECT * FROM design_rule_revision_changes WHERE rule_set_id = ? AND sequence BETWEEN ? AND ?
      ${ruleId ? "AND rule_id = ?" : ""} ORDER BY rule_id`, [ruleSet.id, Math.min(...sequences), Math.max(...sequences), ...(ruleId ? [ruleId] : [])]);
    return rows.map(row => ({
      id: String(row.id), ruleSet, sequence: Number(row.sequence), operation: row.operation as RuleRevision["operation"],
      author: String(row.author), createdAt: String(row.created_at), restoredFrom: row.restored_from === null ? null : String(row.restored_from),
      source: row.source_repository === null ? null : { repository: String(row.source_repository), path: String(row.source_path), commit: String(row.source_commit) },
      changes: changes.filter(change => change.revision_id === row.id).map(change => ({
        ruleId: String(change.rule_id), before: storedJson(change.before_json), after: storedJson(change.after_json), diff: JSON.parse(String(change.diff_json))
      }))
    }));
  }
  return {
    capabilities, summaries, resolveSetRow, currentRules, revisions,
    listSetRows: () => store.all(`${setSelect} ORDER BY s.name`, []),
    async resolveSet(ruleSet: string) { return (await summaries([await resolveSetRow(ruleSet)]))[0]; },
    storedDesignRule: (ruleSet: RuleSetRef, row: CatalogRow): StoredDesignRule => ({
      ...(row.reference ? { reference: String(row.reference) } : {}),
      ruleSet, rule: storedRule(row.rule_json), revisionId: String(row.revision_id), author: String(row.author), updatedAt: String(row.updated_at)
    })
  };
}
