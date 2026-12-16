import { z } from "zod";
import {
  acornProjectSchema, extensionName, uiReviewProjectLinkSnippet, UI_REVIEW_PROJECT_LINK_PATH,
  createUiReviewProjectSchema, deleteUiReviewProjectSchema, repositoryNameSchema, UI_REVIEW_PROJECT_REPOSITORY_LIMIT, updateUiReviewProjectSchema,
  type ProjectDesignRule, type RuleSetRef, type UiReviewProject
} from "../../shared/design-rule-sets.js";
import { uiChangeDetectionSettingsSchema, type UiChangeDetectionSettings } from "../../shared/ui-change-detection.js";
import { CatalogError, parseCatalog } from "./catalog-common.js";
import { nowIso } from "./utils.js";
import type { CatalogCommand, CatalogRow, CatalogStore, CatalogValue } from "./catalog-store.js";
import { designRuleAuthor, type DesignRuleContext, type DesignRules, type ProjectRuleSets } from "./design-rule-types.js";
import { designRuleHash, editStamps, ruleSetRepository } from "./design-rules-content.js";
import { linkedRows, type designRuleReads } from "./design-rules-read.js";
import type { designRuleWriter, MutationAttempt } from "./design-rules-write.js";

const detectionColumn = (settings: UiChangeDetectionSettings | null | undefined) => settings ? JSON.stringify(settings) : null;
const acornSetup = acornProjectSchema.extend({ setup: z.literal("acorn") });

type ProjectApi = Pick<DesignRules, "countProjects" | "listProjects" | "getProject" | "createProject" | "updateProject" | "deleteProject" | "listProjectRules" |
  "loadProjectRuleSets" | "recordProjectRepository">;
// Newest first; the repository breaks a same-millisecond tie so reads and the prune agree.
const repositoryOrder = "last_seen_at DESC, repository";

export function designRuleProjects(store: CatalogStore, context: DesignRuleContext, reads: ReturnType<typeof designRuleReads>,
  writer: ReturnType<typeof designRuleWriter>, requireAdmin: () => void): ProjectApi {
  async function projects(rows: CatalogRow[]): Promise<UiReviewProject[]> {
    if (!rows.length) return [];
    const sets = await linkedRows(store, `SELECT ps.project_id, ps.position, s.id, s.name FROM ui_review_project_rule_sets ps
      JOIN design_rule_sets s ON s.id = ps.rule_set_id`, "ps.project_id", "ps.position", rows);
    const repositories = await linkedRows(store, "SELECT project_id, repository, last_seen_at FROM ui_review_project_repositories", "project_id", repositoryOrder, rows);
    return rows.map(row => ({
      id: String(row.id), key: String(row.key), name: String(row.name),
      ruleSets: sets.filter(set => set.project_id === row.id).map(set => ({ id: String(set.id), name: String(set.name), position: Number(set.position) })),
      clefMinConfidence: row.clef_min_confidence === null ? null : Number(row.clef_min_confidence),
      // Validated on write; stored JSON back to schema key order.
      changeDetection: row.change_detection == null ? null : uiChangeDetectionSettingsSchema.parse(JSON.parse(String(row.change_detection))),
      repositories: repositories.filter(item => item.project_id === row.id).slice(0, UI_REVIEW_PROJECT_REPOSITORY_LIMIT)
        .map(item => ({ repository: String(item.repository), lastSeenAt: String(item.last_seen_at) })),
      ...editStamps(row)
    }));
  }
  async function projectRow(key: string) {
    const row = (await store.all("SELECT * FROM ui_review_projects WHERE key = ?", [key]))[0];
    if (!row) throw new CatalogError(404, "not_found", "UI review project not found.");
    return row;
  }
  /** Rule set references (ID or name) to IDs in the given order; unknown or repeated sets are field errors. */
  async function resolveRuleSets(refs: string[]) {
    const ids: string[] = [];
    for (const ref of refs) {
      const id = await reads.resolveSetRow(ref).then(row => String(row.id), () => null);
      if (!id) throw new CatalogError(400, "validation", `Rule set ${ref} not found.`, { ruleSets: [`Rule set ${ref} not found.`] });
      if (ids.includes(id)) throw new CatalogError(400, "validation", "Choose each rule set once.", { ruleSets: ["Choose each rule set once."] });
      ids.push(id);
    }
    return ids;
  }
  const setsExist = (ids: string[]) => `(SELECT COUNT(*) FROM design_rule_sets WHERE id IN (${ids.map(() => "?").join(",")})) = ${ids.length}`;
  const linkSets = (projectId: string, ids: string[], attempt: MutationAttempt): CatalogCommand[] => [
    { sql: `DELETE FROM ui_review_project_rule_sets WHERE project_id = ? AND ${attempt.admitted}`, values: [projectId, ...attempt.admission] },
    // json_each's key is the array index, which is the precedence position.
    { sql: `INSERT INTO ui_review_project_rule_sets (project_id, rule_set_id, position) SELECT ?, value, key FROM json_each(?) WHERE ${attempt.admitted}`,
      values: [projectId, JSON.stringify(ids), ...attempt.admission] }
  ];
  const keyError = (error: unknown) => {
    if (String(error).includes("UNIQUE constraint failed: ui_review_projects.key")) throw new CatalogError(409, "key_conflict", "A UI review project already uses this key.", { key: ["Choose a different project key."] });
  };
  // Project receipts store the project ID as both result IDs; the project result carries no rule set or revision.
  const projectResult = (receipt: CatalogRow, replayed: boolean, key: string) =>
    ({ result: { projectId: String(receipt.result_id), key, revisionId: null, version: Number(receipt.result_version) }, replayed });
  async function versionConflict(key: string): Promise<never> {
    const row = await projectRow(key);
    throw new CatalogError(409, "version_conflict", "This project changed. Refresh it before saving again.", undefined, { currentVersion: Number(row.version) });
  }
  /** Version-guarded change to an existing project, idempotent by request ID. */
  async function changeProject(operation: string, key: string, input: { requestId: string; expectedVersion: number }, hashInput: unknown,
    guard: string, guardValues: CatalogValue[], build: (id: string, attempt: MutationAttempt) => CatalogCommand[]) {
    const hash = await designRuleHash({ operation, key, input: hashInput });
    const previous = await writer.receipt(input.requestId, hash);
    if (previous) return projectResult(previous, true, key);
    const id = String((await projectRow(key)).id);
    const committed = await writer.commit(operation, input.requestId, hash, { id, version: input.expectedVersion + 1, definitionId: id },
      `SELECT 1 FROM ui_review_projects WHERE id = ? AND version = ? ${guard}`, [id, input.expectedVersion, ...guardValues], attempt => build(id, attempt));
    if (committed) return projectResult(committed.receipt, committed.replayed, key);
    return versionConflict(key);
  }
  async function projectRules(key: string) {
    const project = (await projects([await projectRow(key)]))[0];
    const rows = await store.all(`SELECT ps.position, s.id AS set_id, s.name AS set_name, s.owner, s.head_revision_id, s.repository, s.repository_id, s.path, s.branch,
        r.rule_id, r.rule_json, r.revision_id, r.author, r.updated_at, refs.reference
      FROM ui_review_project_rule_sets ps JOIN design_rule_sets s ON s.id = ps.rule_set_id LEFT JOIN design_rules r ON r.rule_set_id = s.id
      LEFT JOIN design_rule_references refs ON refs.rule_set_id = r.rule_set_id AND refs.rule_id = r.rule_id
      WHERE ps.project_id = ? ORDER BY ps.position, r.rule_id`, [project.id]);
    return { project, rows };
  }

  return {
    async countProjects() { return Number((await store.all("SELECT COUNT(*) AS n FROM ui_review_projects", []))[0].n); },
    async listProjects() { return projects(await store.all("SELECT * FROM ui_review_projects ORDER BY key", [])); },
    async getProject(key) { return (await projects([await projectRow(key)]))[0]; },
    async createProject(raw) {
      requireAdmin();
      const input = raw && typeof raw === "object" && "setup" in raw
        ? parseCatalog(acornSetup, raw) : parseCatalog(createUiReviewProjectSchema, raw);
      if ("setup" in input) {
        const extension = input.extension ?? extensionName(input.key);
        const hash = await designRuleHash({ operation: "create_project", input });
        const result = (receipt: CatalogRow, replayed: boolean) => ({
          ...projectResult(receipt, replayed, input.key),
          link: { path: UI_REVIEW_PROJECT_LINK_PATH, content: uiReviewProjectLinkSnippet(input.key) },
          extension
        });
        const previous = await writer.receipt(input.requestId, hash);
        if (previous) return result(previous, true);
        const id = crypto.randomUUID(), setId = crypto.randomUUID();
        const author = designRuleAuthor(context);
        // Guard and link the live set in the same transaction. Never adopt an unrelated existing set by name.
        const committed = await writer.commit("create_project", input.requestId, hash, { id, version: 1, definitionId: id },
          "SELECT 1 FROM design_rule_sets s WHERE s.name = 'acorn-ui' AND EXISTS (SELECT 1 FROM design_rules WHERE rule_set_id = s.id)", [],
          attempt => [{
            sql: `INSERT INTO ui_review_projects (id, key, name, change_detection, version, author, created_at, updated_at)
              SELECT ?, ?, ?, ?, 1, ?, ?, ? WHERE ${attempt.admitted}`,
            values: [id, input.key, input.name, detectionColumn({ preset: "acorn" }), author, attempt.now, attempt.now, ...attempt.admission]
          }, {
            sql: `INSERT INTO design_rule_sets (id, name, owner, version, author, created_at, updated_at)
              SELECT ?, ?, ?, 1, ?, ?, ? WHERE ${attempt.admitted}`,
            values: [setId, extension, extension, author, attempt.now, attempt.now, ...attempt.admission]
          }, {
            sql: `INSERT INTO ui_review_project_rule_sets (project_id, rule_set_id, position)
              SELECT ?, id, CASE WHEN id = ? THEN 1 ELSE 0 END FROM design_rule_sets
              WHERE (name = 'acorn-ui' OR id = ?) AND ${attempt.admitted}`,
            values: [id, setId, setId, ...attempt.admission]
          }], error => {
            keyError(error);
            if (String(error).includes("UNIQUE constraint failed: design_rule_sets.name"))
              throw new CatalogError(409, "extension_conflict", "Choose another extension name or use custom setup to link an existing set.",
                { extension: ["This rule set already exists."] });
          });
        if (!committed) throw new CatalogError(409, "acorn_unavailable", "Import or populate the shared acorn-ui rule set before creating an Acorn project.");
        return result(committed.receipt, committed.replayed);
      }
      const ids = await resolveRuleSets(input.ruleSets);
      const hash = await designRuleHash({ operation: "create_project", input: { ...input, ruleSets: ids } });
      const previous = await writer.receipt(input.requestId, hash);
      if (previous) return projectResult(previous, true, input.key);
      const id = crypto.randomUUID();
      const committed = await writer.commit("create_project", input.requestId, hash, { id, version: 1, definitionId: id }, `SELECT 1 WHERE ${setsExist(ids)}`, ids, attempt => [{
        sql: `INSERT INTO ui_review_projects (id, key, name, clef_min_confidence, change_detection, version, author, created_at, updated_at) SELECT ?, ?, ?, ?, ?, 1, ?, ?, ? WHERE ${attempt.admitted}`,
        values: [id, input.key, input.name, input.clefMinConfidence ?? null, detectionColumn(input.changeDetection), designRuleAuthor(context), attempt.now, attempt.now, ...attempt.admission]
      }, ...linkSets(id, ids, attempt)], keyError);
      if (!committed) throw new CatalogError(409, "version_conflict", "A chosen rule set changed while saving. Try again.");
      return projectResult(committed.receipt, committed.replayed, input.key);
    },
    async updateProject(key, raw) {
      requireAdmin();
      const input = parseCatalog(updateUiReviewProjectSchema, raw);
      const ids = input.ruleSets ? await resolveRuleSets(input.ruleSets) : null;
      const assignments = ["version = version + 1", "updated_at = ?"], values: (string | number | null)[] = [];
      if (input.name !== undefined) { assignments.push("name = ?"); values.push(input.name); }
      if (input.clefMinConfidence !== undefined) { assignments.push("clef_min_confidence = ?"); values.push(input.clefMinConfidence); }
      if (input.changeDetection !== undefined) { assignments.push("change_detection = ?"); values.push(detectionColumn(input.changeDetection)); }
      return changeProject("update_project", key, input, { ...input, ruleSets: ids }, ids ? `AND ${setsExist(ids)}` : "", ids ?? [], (id, attempt) => [{
        sql: `UPDATE ui_review_projects SET ${assignments.join(", ")} WHERE id = ? AND ${attempt.admitted}`,
        values: [attempt.now, ...values, id, ...attempt.admission]
      }, ...(ids ? linkSets(id, ids, attempt) : [])]);
    },
    async deleteProject(key, raw) {
      requireAdmin();
      const input = parseCatalog(deleteUiReviewProjectSchema, raw);
      return changeProject("delete_project", key, input, input, "", [], (id, attempt) => [
        { sql: `DELETE FROM ui_review_project_rule_sets WHERE project_id = ? AND ${attempt.admitted}`, values: [id, ...attempt.admission] },
        { sql: `DELETE FROM ui_review_project_repositories WHERE project_id = ? AND ${attempt.admitted}`, values: [id, ...attempt.admission] },
        { sql: `DELETE FROM ui_review_projects WHERE id = ? AND ${attempt.admitted}`, values: [id, ...attempt.admission] }
      ]);
    },
    async listProjectRules(key) {
      const { project, rows } = await projectRules(key);
      const winners = new Map<string, RuleSetRef>(), items: ProjectDesignRule[] = [];
      for (const row of rows) {
        if (row.rule_id === null) continue;
        const ref = { id: String(row.set_id), name: String(row.set_name) }, ruleId = String(row.rule_id);
        const winner = winners.get(ruleId);
        if (!winner) winners.set(ruleId, ref);
        items.push({ ...reads.storedDesignRule(ref, row), position: Number(row.position), hiddenBy: winner ?? null });
      }
      return { project, items, capabilities: { canEdit: context.canWrite } };
    },
    async loadProjectRuleSets(key) {
      const { project, rows } = await projectRules(key);
      const ruleSets: ProjectRuleSets["ruleSets"] = [];
      for (const row of rows) {
        let set = ruleSets.at(-1);
        if (!set || set.id !== row.set_id) {
          set = { id: String(row.set_id), name: String(row.set_name), owner: String(row.owner), headRevisionId: row.head_revision_id === null ? null : String(row.head_revision_id),
            repository: ruleSetRepository(row), rules: [] };
          ruleSets.push(set);
        }
        if (row.rule_id !== null) {
          const { rule, revisionId, reference } = reads.storedDesignRule(set, row);
          set.rules.push({ rule, revisionId, reference });
        }
      }
      return { project, ruleSets };
    },
    async recordProjectRepository(key, raw) {
      const repository = parseCatalog(repositoryNameSchema, raw).toLowerCase();
      const project = "(SELECT id FROM ui_review_projects WHERE key = ?)";
      await store.batch([
        { sql: `INSERT INTO ui_review_project_repositories (project_id, repository, last_seen_at) SELECT id, ?, ? FROM ui_review_projects WHERE key = ?
          ON CONFLICT(project_id, repository) DO UPDATE SET last_seen_at = excluded.last_seen_at`, values: [repository, nowIso(), key] },
        { sql: `DELETE FROM ui_review_project_repositories WHERE project_id = ${project} AND repository NOT IN
          (SELECT repository FROM ui_review_project_repositories WHERE project_id = ${project} ORDER BY ${repositoryOrder} LIMIT ?)`,
        values: [key, key, UI_REVIEW_PROJECT_REPOSITORY_LIMIT] }
      ]);
    }
  };
}
