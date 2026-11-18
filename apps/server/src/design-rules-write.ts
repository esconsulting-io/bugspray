import { CatalogError, catalogReceipt } from "./catalog-common.js";
import type { CatalogCommand, CatalogRow, CatalogStore, CatalogValue } from "./catalog-store.js";
import { admitWorkflowMutation, workflowMutationAttempt } from "./catalog-workflow-mutation.js";
import { designRuleAuthor, type DesignRuleContext } from "./design-rule-types.js";
import { canonicalJson, designRuleHash, maxRulesPerSet, ruleDiff } from "./design-rules-content.js";

export type MutationAttempt = ReturnType<typeof workflowMutationAttempt>;
/** One rule's transition inside a revision; JSON is canonical, null means absent. */
export type RuleTransition = { ruleId: string; before: string | null; after: string | null };
export type RevisionMeta = {
  id: string; operation: "create" | "update" | "delete" | "restore" | "import";
  restoredFrom?: string | null; source?: { repository: string; path: string; commit: string } | null;
};
/**
 * The receipt in catalog_mutations. Rule-set scoped operations store the set ID in result_definition_id and the
 * appended (or unchanged current) revision in result_id; when nothing was appended result_id equals the set ID.
 * Project operations store the project ID in both.
 */
export type ReceiptResult = { id: string; version: number; definitionId: string };

export function receiptRevision(receipt: CatalogRow) {
  return receipt.result_id === receipt.result_definition_id ? null : String(receipt.result_id);
}

export function designRuleWriter(store: CatalogStore, context: DesignRuleContext) {
  return {
    /** Replay lookup; request_conflict when the request ID was used for different content. */
    receipt: (requestId: string, hash: string) => catalogReceipt(store, context.principal, requestId, hash),
    /**
     * Admits the request (guarded by `predicate`, a SELECT that must return a row) and applies the dependent
     * commands in one atomic batch. Returns the receipt, or null when the guard failed and nothing was written.
     */
    async commit(operation: string, requestId: string, hash: string, result: ReceiptResult, predicate: string, values: CatalogValue[],
      build: (attempt: MutationAttempt) => CatalogCommand[], onError?: (error: unknown) => void) {
      const attempt = workflowMutationAttempt(context, requestId);
      const commands = [admitWorkflowMutation(context, requestId, `design_rules.${operation}`, hash, result, attempt, predicate, values), ...build(attempt)];
      try { await store.batch(commands); }
      catch (error) { onError?.(error); throw error; }
      const receipt = await catalogReceipt(store, context.principal, requestId, hash);
      return receipt ? { receipt, replayed: receipt.nonce !== attempt.nonce } : null;
    }
  };
}

/** Appends one revision with its change rows, applies the transitions to the current rules and moves the head. */
export function appendRevision(ruleSetId: string, revision: RevisionMeta, transitions: RuleTransition[], author: string, attempt: MutationAttempt): CatalogCommand[] {
  const { admitted, admission, now } = attempt;
  const commands: CatalogCommand[] = [{
    sql: `INSERT INTO design_rule_revisions (id, rule_set_id, sequence, operation, restored_from, source_repository, source_path, source_commit, author, created_at)
      SELECT ?, ?, COALESCE((SELECT MAX(sequence) FROM design_rule_revisions WHERE rule_set_id = ?), 0) + 1, ?, ?, ?, ?, ?, ?, ? WHERE ${admitted}`,
    values: [revision.id, ruleSetId, ruleSetId, revision.operation, revision.restoredFrom ?? null, revision.source?.repository ?? null,
      revision.source?.path ?? null, revision.source?.commit ?? null, author, now, ...admission]
  }];
  // Set-based over one JSON parameter: the statement count is constant however many rules change
  // (D1 counts every batch statement toward the per-invocation query limit).
  const payload = JSON.stringify(transitions.map(({ ruleId, before, after }) => ({ ruleId, before, after,
    diff: canonicalJson(ruleDiff(before === null ? null : JSON.parse(before), after === null ? null : JSON.parse(after))) })));
  const field = (name: string) => `json_extract(j.value, '$.${name}')`;
  commands.push({
    sql: `INSERT INTO design_rule_revision_changes (revision_id, rule_set_id, sequence, rule_id, before_json, after_json, diff_json)
      SELECT r.id, r.rule_set_id, r.sequence, ${field("ruleId")}, ${field("before")}, ${field("after")}, ${field("diff")}
      FROM design_rule_revisions r, json_each(?) j WHERE r.id = ? AND ${admitted}`,
    values: [payload, revision.id, ...admission]
  }, {
    sql: `DELETE FROM design_rules WHERE rule_set_id = ? AND ${admitted}
      AND rule_id IN (SELECT ${field("ruleId")} FROM json_each(?) j WHERE ${field("after")} IS NULL)`,
    values: [ruleSetId, ...admission, payload]
  }, {
    sql: `INSERT INTO design_rules (rule_set_id, rule_id, rule_json, revision_id, author, updated_at)
      SELECT ?, ${field("ruleId")}, ${field("after")}, ?, ?, ? FROM json_each(?) j WHERE ${field("after")} IS NOT NULL AND ${admitted}
      ON CONFLICT (rule_set_id, rule_id) DO UPDATE SET rule_json = excluded.rule_json, revision_id = excluded.revision_id,
        author = excluded.author, updated_at = excluded.updated_at`,
    values: [ruleSetId, revision.id, author, now, payload, ...admission]
  });
  commands.push({
    sql: `UPDATE design_rule_sets SET head_revision_id = ?, updated_at = ? WHERE id = ? AND ${admitted}`,
    values: [revision.id, now, ruleSetId, ...admission]
  });
  return commands;
}

/** Transitions that turn the current rules into `target` (rule ID to canonical JSON, null = absent). */
export function transitionsTo(current: Map<string, string>, target: Map<string, string | null>): RuleTransition[] {
  return [...target].filter(([ruleId, after]) => (current.get(ruleId) ?? null) !== after)
    .map(([ruleId, after]) => ({ ruleId, before: current.get(ruleId) ?? null, after }))
    .sort((a, b) => a.ruleId < b.ruleId ? -1 : 1);
}
export function ruleCountAfter(current: Map<string, string>, transitions: RuleTransition[]) {
  return transitions.reduce((count, t) => count + (t.before === null && t.after !== null ? 1 : t.before !== null && t.after === null ? -1 : 0), current.size);
}
export function ruleLimitError(): never {
  throw new CatalogError(409, "rule_limit", `A rule set holds at most ${maxRulesPerSet} rules. Delete rules before adding more.`);
}

export function mutationResult(receipt: CatalogRow, replayed: boolean, ruleId?: string) {
  return { result: { ruleSetId: String(receipt.result_definition_id), ...(ruleId ? { ruleId } : {}), revisionId: receiptRevision(receipt), version: Number(receipt.result_version) }, replayed };
}

/** What one attempt of a rule-set scoped mutation writes, computed from a fresh read of the set. */
export type RulePlan = {
  transitions: RuleTransition[];
  revision: Omit<RevisionMeta, "id">;
  // Guard (a SELECT returning a row) proving the state the plan was computed from is still current.
  predicate: string; values: CatalogValue[];
  // The revision reported when nothing is appended (an unchanged update reports the rule's current revision).
  unchangedRevisionId?: string;
  version?: number;
  extra?: (attempt: MutationAttempt) => CatalogCommand[];
  // Throws the definitive error after a failed guard; returning lets the mutation recompute and retry.
  diagnose?: () => Promise<void>;
};

export function ruleSetMutator(writer: ReturnType<typeof designRuleWriter>, context: DesignRuleContext, resolveSetRow: (ruleSet: string) => Promise<CatalogRow>) {
  return async function mutate(operation: string, ruleSet: string, requestId: string, input: unknown, plan: (set: CatalogRow) => Promise<RulePlan>, ruleId?: string) {
    let set = await resolveSetRow(ruleSet);
    const ruleSetId = String(set.id), hash = await designRuleHash({ operation, ruleSetId, ruleId: ruleId ?? null, input });
    const previous = await writer.receipt(requestId, hash);
    if (previous) return mutationResult(previous, true, ruleId);
    for (let tries = 0; tries < 3; tries++) {
      const p = await plan(set);
      const changed = p.transitions.length > 0, revisionId = changed ? crypto.randomUUID() : p.unchangedRevisionId ?? ruleSetId;
      const committed = await writer.commit(operation, requestId, hash, { id: revisionId, version: p.version ?? Number(set.version), definitionId: ruleSetId },
        p.predicate, p.values, attempt => [
          ...(changed ? appendRevision(ruleSetId, { id: revisionId, ...p.revision }, p.transitions, designRuleAuthor(context), attempt) : []),
          ...(p.extra?.(attempt) ?? [])
        ]);
      if (committed) return mutationResult(committed.receipt, committed.replayed, ruleId);
      await p.diagnose?.();
      set = await resolveSetRow(ruleSetId);
    }
    throw new CatalogError(409, "version_conflict", "This rule set kept changing while saving. Refresh it and try again.", undefined, { currentVersion: Number(set.version) });
  };
}
