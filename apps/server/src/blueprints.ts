import { z } from "zod";
import {
  addBlueprintExampleSchema, archiveBlueprintSchema, blueprintContentSchema, blueprintIdSchema, blueprintCheckIdSchema, blueprintAssetIdSchema, blueprintKindSchema,
  createBlueprintSchema, discardDraftSchema, editBlueprintSchema, publishBlueprintSchema, recheckBlueprintCheckSchema, restoreBlueprintSchema, returnBlueprintCheckSchema,
  saveDraftSchema, selectBlueprintSchema, submitBlueprintCheckSchema, suggestBlueprintSchema,
  type BlueprintCheck, type BlueprintCheckSummary, type BlueprintChecksPage, type BlueprintContent, type BlueprintDetail,
  type BlueprintFailedCheck, type BlueprintHealth, type BlueprintJudge, type BlueprintKind, type BlueprintList, type BlueprintPointResult,
  type BlueprintRef, type BlueprintRevision, type BlueprintScreen, type BlueprintScreenRef, type BlueprintSelection, type BlueprintSummary,
  type BlueprintExample, type ChecklistPoint, type CheckOutcome, type EditBlueprint, type EvaluateBlueprintCheck, type ResolvedBlueprintContent, type SubmitBlueprintCheck
} from "../../shared/blueprints.js";
import { checkPasses, resolvePasses, resolveSettings, type CheckPass, type PageSetting } from "../../shared/check-passes.js";
import { base64Url } from "../../shared/crypto.js";
import { DEFAULT_CLEF_MIN_CONFIDENCE } from "../../shared/design-rule-sets.js";
import { CatalogError, catalogReceipt, type CatalogContext } from "./catalog-common.js";
import { catalogCursor } from "./catalog-pagination.js";
import type { CatalogCommand, CatalogRow, CatalogStore, CatalogValue } from "./catalog-store.js";
import { admitWorkflowMutation, workflowMutationAttempt } from "./catalog-workflow-mutation.js";
import { blueprintReadiness, pointScope } from "./blueprint-check.js";
import { blueprintAssetKey, checkedImage, type BlueprintAssetStorage } from "./blueprints-assets.js";
import { blueprintChanges, checklistNeedsRecheck, randomId, resolveContent, starterBlueprintId, storedContent } from "./blueprints-content.js";
import { rankBlueprints } from "./blueprints-selection.js";
import { canonicalJson, designRuleHash, parseDesignRules, sha256Hex } from "./design-rules-content.js";

/** The catalog caller plus the readable name written to author columns (the principal stays the retry identity). */
export type BlueprintContext = CatalogContext & { author?: string };
/** The engine (check evaluator, Clef judge, starter library) and the artifact store, injected so tests use fakes. */
export type BlueprintDependencies = {
  assets: BlueprintAssetStorage;
  evaluate: EvaluateBlueprintCheck;
  judge: BlueprintJudge;
  starter: { contentFor(kind: BlueprintKind): BlueprintContent; library(): BlueprintContent[] };
  /** Clef decisions below this confidence are unverified (defaults to review_ui's DEFAULT_CLEF_MIN_CONFIDENCE). */
  minConfidence?: number;
};

/**
 * Domain API over a CatalogStore (SQLite locally, D1 hosted), created per request. Methods throw CatalogError like
 * the catalog. Edits (create, draft, publish, archive, restore, upload) need context.canWrite and are admitted
 * through catalog_mutations with a retry requestId; checks and selection are the agent path and need no write role.
 */
export type Blueprints = ReturnType<typeof createBlueprints>;

type Published = { revisionId: string; sequence: number; content: BlueprintContent; publishedAt: string; publishedBy: string };
type Draft = { content: BlueprintContent; origin: "person" | "agent"; proposal: { screen: BlueprintScreenRef; reason: string; agent: string } | null; updatedAt: string; updatedBy: string };
type BlueprintRecord = {
  id: string; kind: BlueprintKind; parentId: string | null; status: BlueprintSummary["status"]; redirectId: string | null;
  version: number; updatedAt: string; published: Published | null; draft: Draft | null;
};
type MutationInput = { requestId: string; expectedVersion: number };
/** Extra conditions on a stored check's inserts: none for an agent's check, the mutation admission for a re-check. */
type Guard = { sql: string; values: CatalogValue[] };
type CheckImage = { imageId: string; assetId: string; label: string; width: number; height: number };
type Graded = {
  results: BlueprintPointResult[]; counts: Record<CheckOutcome, number>; passes: CheckPass[]; settings: PageSetting[];
} & ReturnType<typeof blueprintReadiness>;

const AUTHOR_STARTER = "Bugspray";
const listQuery = z.strictObject({ status: z.enum(["active", "archived", "suggested"]).optional(), kind: blueprintKindSchema.optional() });
const checksQuery = z.strictObject({
  route: z.string().trim().min(1).max(200).optional(), repository: z.string().min(1).max(200).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(), cursor: z.string().min(1).max(4096).optional()
});
const failedQuery = z.strictObject({ days: z.coerce.number().int().min(1).max(90).optional() });
const forbidden = () => new CatalogError(403, "forbidden", "Your Bugspray role cannot edit blueprints.");
const notFound = () => new CatalogError(404, "not_found", "Blueprint not found.");
const checkNotFound = () => new CatalogError(404, "not_found", "Blueprint check not found.");
const alreadyMoved = () => new CatalogError(409, "rechecked", "This check was already re-checked against another blueprint. Open the new check instead.");
const unguarded: Guard = { sql: "1 = 1", values: [] };
const conflict = (version: number) => new CatalogError(409, "version_conflict", "This blueprint changed. Refresh it before saving again.", undefined, { currentVersion: version });
const emptyHealth = (): BlueprintHealth => ({ screens: 0, needsFix: 0, passing: 0, outdated: 0, unverified: 0 });

export function createBlueprints(store: CatalogStore, context: BlueprintContext, deps: BlueprintDependencies) {
  const author = context.author?.trim() || context.principal;
  const assetUrl = (assetId: string) => new URL(`/api/blueprint-assets/${encodeURIComponent(assetId)}`, context.baseUrl).href;
  const requireWrite = () => { if (!context.canWrite) throw forbidden(); };

  // ── Reads ─────────────────────────────────────────────────────────────────

  /** Every blueprint with its published revision and draft. Workspaces hold tens of blueprints, so one read serves refs, parents and children. */
  async function snapshot() {
    const rows = await store.all(`SELECT b.*, r.sequence AS rev_sequence, r.content_json AS rev_content, r.created_at AS rev_created_at, r.author AS rev_author,
        d.content_json AS draft_content, d.origin AS draft_origin, d.proposal_json AS draft_proposal, d.author AS draft_author, d.updated_at AS draft_updated_at
      FROM blueprints b LEFT JOIN blueprint_revisions r ON r.id = b.published_revision_id LEFT JOIN blueprint_drafts d ON d.blueprint_id = b.id`, []);
    const records = new Map(rows.map(row => [String(row.id), toRecord(row)]));
    const get = (id: string) => records.get(id) ?? null;
    const shown = (record: BlueprintRecord) => record.published?.content ?? record.draft!.content;
    const ref = (record: BlueprintRecord): BlueprintRef => ({ id: record.id, name: shown(record).name, kind: shown(record).kind });
    const refOf = (id: string) => { const record = get(id); return record ? ref(record) : null; };
    const parentOf = (record: BlueprintRecord) => {
      const parent = record.parentId ? get(record.parentId) : null;
      return parent?.published ? { ref: ref(parent), content: parent.published.content, publishedAt: parent.published.publishedAt } : null;
    };
    const resolve = (record: BlueprintRecord, own: BlueprintContent) => resolveContent(own, parentOf(record), refOf, assetUrl);
    /** Where agents go instead of an archived blueprint: its redirect, followed past redirects that were archived since. */
    const redirectOf = (record: BlueprintRecord) => {
      const seen = new Set([record.id]);
      let next = record.redirectId ? get(record.redirectId) : null;
      while (next && next.status === "archived" && next.redirectId && !seen.has(next.id)) { seen.add(next.id); next = get(next.redirectId); }
      return next && next.status === "active" && next.published ? ref(next) : null;
    };
    return { records, get, ref, refOf, parentOf, resolve, redirectOf, shown };
  }
  type Snapshot = Awaited<ReturnType<typeof snapshot>>;

  function toRecord(row: CatalogRow): BlueprintRecord {
    return {
      id: String(row.id), kind: row.kind as BlueprintKind, parentId: row.parent_id === null ? null : String(row.parent_id),
      status: row.status as BlueprintRecord["status"], redirectId: row.archived_redirect_id === null ? null : String(row.archived_redirect_id),
      version: Number(row.version), updatedAt: String(row.updated_at),
      published: row.published_revision_id === null || row.rev_content === null ? null : {
        revisionId: String(row.published_revision_id), sequence: Number(row.rev_sequence), content: storedContent(row.rev_content),
        publishedAt: String(row.rev_created_at), publishedBy: String(row.rev_author)
      },
      draft: row.draft_content === null ? null : {
        content: storedContent(row.draft_content), origin: row.draft_origin as Draft["origin"],
        proposal: row.draft_proposal === null ? null : JSON.parse(String(row.draft_proposal)), updatedAt: String(row.draft_updated_at), updatedBy: String(row.draft_author)
      }
    };
  }

  async function record(snap: Snapshot, id: string) {
    if (!blueprintIdSchema.safeParse(id).success) throw notFound();
    const found = snap.get(id);
    if (!found) throw notFound();
    return found;
  }

  /**
   * The latest check per screen (route + repository) of the given blueprints, newest first, with how many checks that
   * screen has. Checks stored in the same millisecond are ordered by insertion (rowid), since IDs are random. A check
   * re-checked against another blueprint belongs to that blueprint now, so it no longer counts here.
   */
  async function latestChecks(blueprintIds: string[]) {
    if (!blueprintIds.length) return [];
    return store.all(`SELECT c.*, r.sequence AS revision_sequence,
        (SELECT m.blueprint_id FROM blueprint_checks m WHERE m.id = c.moved_to_check_id) AS moved_blueprint_id,
        (SELECT COUNT(*) FROM blueprint_checks e WHERE e.blueprint_id = c.blueprint_id AND e.screen_route = c.screen_route AND e.repository IS c.repository AND e.moved_to_check_id IS NULL) AS screen_checks
      FROM blueprint_checks c JOIN blueprint_revisions r ON r.id = c.revision_id
      WHERE c.blueprint_id IN (SELECT value FROM json_each(?)) AND c.moved_to_check_id IS NULL AND NOT EXISTS (SELECT 1 FROM blueprint_checks n
        WHERE n.blueprint_id = c.blueprint_id AND n.screen_route = c.screen_route AND n.repository IS c.repository AND n.moved_to_check_id IS NULL
          AND (n.created_at > c.created_at OR (n.created_at = c.created_at AND n.rowid > c.rowid)))
      ORDER BY c.created_at DESC, c.rowid DESC`, [JSON.stringify(blueprintIds)]);
  }

  /**
   * A check is outdated once its blueprint publishes a newer revision. A specific version's checks are also outdated
   * when its parent publishes after the check, because the inherited points the check was graded on changed.
   */
  function isOutdated(snap: Snapshot, row: CatalogRow) {
    const owner = snap.get(String(row.blueprint_id));
    if (!owner || owner.published?.revisionId !== row.revision_id) return true;
    const parent = owner && snap.parentOf(owner);
    return Boolean(parent && parent.publishedAt > String(row.created_at));
  }
  /** A screen passes once it is ready to ship: a check with deferred points has not been checked in full yet. */
  function checkState(snap: Snapshot, row: CatalogRow): keyof Omit<BlueprintHealth, "screens"> {
    if (isOutdated(snap, row)) return "outdated";
    if (Number(row.fail_count) > 0) return "needsFix";
    return readinessOf(row).shipReady ? "passing" : "unverified";
  }
  function healthOf(snap: Snapshot, rows: CatalogRow[]) {
    const health = new Map<string, BlueprintHealth>();
    for (const row of rows) {
      const entry = health.get(String(row.blueprint_id)) ?? emptyHealth();
      entry.screens++; entry[checkState(snap, row)]++;
      health.set(String(row.blueprint_id), entry);
    }
    return health;
  }

  function screenOf(row: CatalogRow): BlueprintScreenRef {
    return { route: String(row.screen_route), ...(row.repository === null ? {} : { repository: String(row.repository) }), ...(row.screen_file === null ? {} : { file: String(row.screen_file) }) };
  }
  const refOrUnknown = (snap: Snapshot, id: string): BlueprintRef => snap.refOf(id) ?? { id, name: "Unknown blueprint", kind: "page" };
  function checkSummary(snap: Snapshot, row: CatalogRow): BlueprintCheckSummary {
    return {
      id: String(row.id), blueprint: refOrUnknown(snap, String(row.blueprint_id)),
      revisionSequence: Number(row.revision_sequence), outdated: isOutdated(snap, row), screen: screenOf(row),
      counts: { pass: Number(row.pass_count), fail: Number(row.fail_count), unverified: Number(row.unverified_count),
        deferred: Number(row.deferred_count ?? 0), not_applicable: Number(row.not_applicable_count ?? 0) },
      ...scopeOf(row), deferredPointIds: jsonList(row.deferred_point_ids_json), ...readinessOf(row), createdAt: String(row.created_at),
      returned: row.returned_note === null || row.returned_note === undefined ? null
        : { note: String(row.returned_note), by: String(row.returned_by), at: String(row.returned_at) },
      movedTo: row.moved_to_check_id === null || row.moved_to_check_id === undefined ? null
        : { checkId: String(row.moved_to_check_id), blueprint: refOrUnknown(snap, String(row.moved_blueprint_id)) }
    };
  }
  async function checkImages(checkIds: string[]) {
    const rows = checkIds.length ? await store.all(`SELECT * FROM blueprint_check_images WHERE check_id IN (SELECT value FROM json_each(?)) ORDER BY check_id, position`, [JSON.stringify(checkIds)]) : [];
    const images = new Map<string, BlueprintCheck["images"]>();
    for (const row of rows) {
      const list = images.get(String(row.check_id)) ?? [];
      list.push({ id: String(row.image_id), label: String(row.label), viewport: { width: Number(row.viewport_width), height: Number(row.viewport_height) }, url: assetUrl(String(row.asset_id)) });
      images.set(String(row.check_id), list);
    }
    return images;
  }
  async function checkResults(checkIds: string[], outcome?: CheckOutcome) {
    const rows = checkIds.length ? await store.all(`SELECT * FROM blueprint_check_results WHERE check_id IN (SELECT value FROM json_each(?)) ${outcome ? "AND outcome = ?" : ""}
      ORDER BY check_id, position`, [JSON.stringify(checkIds), ...(outcome ? [outcome] : [])]) : [];
    const results = new Map<string, BlueprintPointResult[]>();
    for (const row of rows) {
      const list = results.get(String(row.check_id)) ?? [];
      const pass = row.point_pass === null || row.point_pass === undefined ? undefined : String(row.point_pass) as CheckPass;
      list.push({
        pointId: String(row.point_id), pointText: String(row.point_text), method: row.method as BlueprintPointResult["method"], required: Boolean(Number(row.required)),
        ...(pass ? { pass } : {}), outcome: row.outcome as CheckOutcome, ...(row.outcome === "deferred" && pass ? { deferredPass: pass } : {}), now: nullable(row.now_text), shouldBe: nullable(row.should_text), reason: nullable(row.reason), imageId: nullable(row.image_id),
        region: row.region_json === null ? null : JSON.parse(String(row.region_json))
      });
      results.set(String(row.check_id), list);
    }
    return results;
  }
  const checkColumns = `c.*, r.sequence AS revision_sequence, m.blueprint_id AS moved_blueprint_id
    FROM blueprint_checks c JOIN blueprint_revisions r ON r.id = c.revision_id LEFT JOIN blueprint_checks m ON m.id = c.moved_to_check_id`;

  /** The stored row of one check, or 404. */
  async function checkRow(id: string) {
    if (!blueprintCheckIdSchema.safeParse(id).success) throw checkNotFound();
    const row = (await store.all("SELECT * FROM blueprint_checks WHERE id = ?", [id]))[0];
    if (!row) throw checkNotFound();
    return row;
  }

  /**
   * Grades evidence against a blueprint's published revision (resolved). Shared by an agent's check and a re-check, so
   * both align results to the checklist and decide hand-off the same way.
   */
  async function grade(snap: Snapshot, found: BlueprintRecord, evidence: SubmitBlueprintCheck): Promise<Graded> {
    const content = snap.resolve(found, found.published!.content);
    const passes = resolvePasses(evidence.passes), settings = resolveSettings(evidence.settings);
    const results = alignedResults(content, await deps.evaluate({ content, evidence, minConfidence: deps.minConfidence ?? DEFAULT_CLEF_MIN_CONFIDENCE, passes, settings }, deps.judge),
      { passes, settings });
    const counts = { pass: 0, fail: 0, unverified: 0, deferred: 0, not_applicable: 0 };
    for (const result of results) counts[result.outcome]++;
    return { results, counts, passes, settings, ...blueprintReadiness(results) };
  }

  /** Inserts one check with its screenshots (existing assets) and results, each statement subject to `guard`. */
  function insertCheck(checkId: string, found: BlueprintRecord, evidence: SubmitBlueprintCheck, images: CheckImage[], graded: Graded, now: string, guard: Guard): CatalogCommand[] {
    const field = (name: string) => `json_extract(j.value, '$.${name}')`;
    const { counts } = graded;
    // Text and observations are kept for a faithful re-check; keys the agent didn't send stay absent.
    const stored = JSON.stringify({ ...(evidence.text ? { text: evidence.text } : {}), ...(evidence.observations ? { observations: evidence.observations } : {}) });
    const deferred = graded.results.filter(result => result.outcome === "deferred").map(result => result.pointId);
    return [{
      sql: `INSERT INTO blueprint_checks (id, blueprint_id, revision_id, screen_route, repository, screen_file, source_agent, source_session_id,
          pass_count, fail_count, unverified_count, handoff_ready, principal, created_at, evidence_json,
          deferred_count, not_applicable_count, shape_ready, ship_ready, passes_json, settings_json, deferred_point_ids_json)
        SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${guard.sql}`,
      values: [checkId, found.id, found.published!.revisionId, evidence.screen.route, evidence.screen.repository ?? null, evidence.screen.file ?? null,
        evidence.source?.agent ?? null, evidence.source?.sessionId ?? null, counts.pass, counts.fail, counts.unverified, graded.handoffReady ? 1 : 0,
        context.principal, now, stored, counts.deferred, counts.not_applicable, graded.shapeReady ? 1 : 0, graded.shipReady ? 1 : 0,
        JSON.stringify(graded.passes), JSON.stringify(graded.settings), JSON.stringify(deferred), ...guard.values]
    }, {
      sql: `INSERT INTO blueprint_check_images (check_id, image_id, asset_id, label, viewport_width, viewport_height, position)
        SELECT ?, ${field("imageId")}, ${field("assetId")}, ${field("label")}, ${field("width")}, ${field("height")}, CAST(j.key AS INTEGER) FROM json_each(?) j WHERE ${guard.sql}`,
      values: [checkId, JSON.stringify(images), ...guard.values]
    }, {
      sql: `INSERT INTO blueprint_check_results (check_id, point_id, position, point_text, method, required, outcome, now_text, should_text, reason, image_id, region_json, point_pass)
        SELECT ?, ${field("pointId")}, CAST(j.key AS INTEGER), ${field("pointText")}, ${field("method")}, ${field("required")}, ${field("outcome")},
          ${field("now")}, ${field("shouldBe")}, ${field("reason")}, ${field("imageId")}, ${field("region")}, ${field("pass")} FROM json_each(?) j WHERE ${guard.sql}`,
      values: [checkId, JSON.stringify(graded.results.map(result => ({ ...result, required: result.required ? 1 : 0, region: result.region ? JSON.stringify(result.region) : null }))), ...guard.values]
    }];
  }

  /**
   * A stored check's evidence, ready to grade against `blueprintId`: its screenshots read back from asset storage, plus
   * the text and observations kept since 0068 (a check stored before then has screenshots only).
   */
  async function storedEvidence(row: CatalogRow, blueprintId: string): Promise<{ evidence: SubmitBlueprintCheck; images: CheckImage[] }> {
    const rows = await store.all(`SELECT i.image_id, i.asset_id, i.label, i.viewport_width, i.viewport_height, a.content_type, a.storage_key
      FROM blueprint_check_images i JOIN blueprint_assets a ON a.id = i.asset_id WHERE i.check_id = ? ORDER BY i.position`, [String(row.id)]);
    const missing = () => new CatalogError(409, "evidence_missing", "The screenshots from this check are no longer stored, so it cannot be re-checked. Ask the agent to check the screen again.");
    if (!rows.length) throw missing();
    const screenshots = await Promise.all(rows.map(async image => {
      const bytes = await deps.assets.get(String(image.storage_key));
      if (!bytes) throw missing();
      return { id: String(image.image_id), label: String(image.label), viewport: { width: Number(image.viewport_width), height: Number(image.viewport_height) },
        contentType: String(image.content_type), base64: toBase64(bytes) };
    }));
    const kept = row.evidence_json === null || row.evidence_json === undefined ? {} : JSON.parse(String(row.evidence_json)) as Pick<SubmitBlueprintCheck, "text" | "observations">;
    const source = row.source_agent === null ? undefined : { agent: String(row.source_agent), ...(row.source_session_id === null ? {} : { sessionId: String(row.source_session_id) }) };
    // A re-check runs the same passes for the same settings as the check it replaces.
    const { passesRun: passes, settings } = scopeOf(row);
    const evidence = parseDesignRules(submitBlueprintCheckSchema, { blueprintId, screen: screenOf(row), ...(source ? { source } : {}), screenshots, ...kept, passes, settings });
    return { evidence, images: rows.map(image => ({ imageId: String(image.image_id), assetId: String(image.asset_id), label: String(image.label),
      width: Number(image.viewport_width), height: Number(image.viewport_height) })) };
  }

  /** A check mutation already admitted for this requestId answers with the check as it is now. */
  async function replayedCheck(requestId: string, hash: string) {
    const receipt = await catalogReceipt(store, context.principal, requestId, hash);
    return receipt ? api.getCheck(String(receipt.result_id)) : null;
  }

  function summary(snap: Snapshot, record: BlueprintRecord, health: BlueprintHealth): BlueprintSummary {
    const own = snap.shown(record), resolved = snap.resolve(record, own), parent = record.parentId ? snap.refOf(record.parentId) : null;
    return {
      ...snap.ref(record), status: record.status, useWhen: own.useWhen, parent,
      cover: resolved.examples.find(example => example.verdict === "do")?.image ?? resolved.examples[0]?.image ?? null,
      hasDraft: Boolean(record.draft), health, updatedAt: record.updatedAt
    };
  }

  async function detail(snap: Snapshot, record: BlueprintRecord): Promise<BlueprintDetail> {
    const health = healthOf(snap, await latestChecks([record.id])).get(record.id) ?? emptyHealth();
    const children = [...snap.records.values()].filter(child => child.parentId === record.id && child.status !== "archived").map(snap.ref)
      .sort((a, b) => a.name.localeCompare(b.name));
    const draft = record.draft;
    return {
      id: record.id, status: record.status, parent: record.parentId ? snap.refOf(record.parentId) : null, children,
      archivedRedirect: snap.redirectOf(record), version: record.version,
      published: record.published && {
        revisionId: record.published.revisionId, sequence: record.published.sequence, content: snap.resolve(record, record.published.content),
        publishedAt: record.published.publishedAt, publishedBy: record.published.publishedBy
      },
      draft: draft && {
        content: snap.resolve(record, draft.content), origin: draft.origin, proposal: draft.proposal,
        changes: blueprintChanges(record.published?.content ?? null, draft.content),
        // Every screen's latest check predates the draft, so all of them need a recheck once a point is added or changed.
        screensToRecheck: record.published && checklistNeedsRecheck(record.published.content, draft.content) ? health.screens : 0,
        updatedAt: draft.updatedAt, updatedBy: draft.updatedBy
      },
      health, capabilities: { canEdit: context.canWrite }
    };
  }
  async function detailOf(id: string) {
    const snap = await snapshot();
    return detail(snap, await record(snap, id));
  }

  /** Seeds the starter library, published as revision 1, when the workspace has no blueprints at all. Safe to race: IDs are deterministic. */
  async function ensureSeeded() {
    if ((await store.all("SELECT 1 FROM blueprints LIMIT 1", [])).length) return;
    const seen = new Set<string>();
    const library = deps.starter.library().map(raw => blueprintContentSchema.parse(raw)).flatMap(content => {
      const id = starterBlueprintId(content.name);
      if (seen.has(id)) return [];
      seen.add(id);
      return [{ id, content }];
    });
    if (!library.length) return;
    const ids = library.map(item => item.id), now = new Date().toISOString();
    // Every statement re-checks that only seed rows exist, so a blueprint created meanwhile stops the seed.
    const guard = "NOT EXISTS (SELECT 1 FROM blueprints WHERE id NOT IN (SELECT value FROM json_each(?)))";
    await store.batch(library.flatMap(({ id, content }) => {
      const own = { ...content, alternatives: content.alternatives.filter(alternative => seen.has(alternative.blueprintId) && alternative.blueprintId !== id) };
      const revisionId = id.replace(/^bp_/, "bpr_");
      return [{
        sql: `INSERT INTO blueprints (id, kind, parent_id, status, archived_redirect_id, published_revision_id, version, author, created_at, updated_at)
          SELECT ?, ?, NULL, 'active', NULL, ?, 1, ?, ?, ? WHERE ${guard} ON CONFLICT (id) DO NOTHING`,
        values: [id, own.kind, revisionId, AUTHOR_STARTER, now, now, JSON.stringify(ids)]
      }, {
        sql: `INSERT INTO blueprint_revisions (id, blueprint_id, sequence, name, content_json, changes_json, note, author, created_at)
          SELECT ?, ?, 1, ?, ?, ?, 'Starter blueprint', ?, ? WHERE ${guard} AND EXISTS (SELECT 1 FROM blueprints WHERE id = ? AND published_revision_id = ?)
          ON CONFLICT (id) DO NOTHING`,
        values: [revisionId, id, own.name, canonicalJson(own), JSON.stringify(blueprintChanges(null, own)), AUTHOR_STARTER, now, JSON.stringify(ids), id, revisionId]
      }];
    }));
  }

  // ── Mutations ─────────────────────────────────────────────────────────────

  /**
   * Admits one edit through catalog_mutations, guarded by `predicate`, and applies `build`'s commands atomically. A replay
   * of the same requestId returns the blueprint as it is now. Returns null when the guard failed and nothing was written.
   */
  async function commit(operation: string, requestId: string, hash: string, result: { id: string; version: number },
    predicate: string, values: CatalogValue[], build: (attempt: ReturnType<typeof workflowMutationAttempt>) => CatalogCommand[]) {
    const attempt = workflowMutationAttempt(context, requestId);
    await store.batch([admitWorkflowMutation(context, requestId, `blueprints.${operation}`, hash, { ...result, definitionId: result.id }, attempt, predicate, values), ...build(attempt)]);
    return catalogReceipt(store, context.principal, requestId, hash);
  }
  async function replayed(requestId: string, hash: string) {
    const receipt = await catalogReceipt(store, context.principal, requestId, hash);
    return receipt ? detailOf(String(receipt.result_id)) : null;
  }

  /** The stored result of an earlier attempt with this requestId, or the blueprint as it is now, at expectedVersion. */
  async function atVersion(id: string, input: MutationInput, hash: string): Promise<{ previous: BlueprintDetail } | { snap: Snapshot; current: BlueprintRecord }> {
    const previous = await replayed(input.requestId, hash);
    if (previous) return { previous };
    const snap = await snapshot(), current = await record(snap, id);
    if (current.version !== input.expectedVersion) throw conflict(current.version);
    return { snap, current };
  }
  /** An edit of an existing blueprint at expectedVersion; `plan` checks preconditions and returns the dependent commands. */
  async function edit(operation: string, id: string, input: MutationInput, hashInput: unknown,
    plan: (snap: Snapshot, record: BlueprintRecord) => Promise<(attempt: ReturnType<typeof workflowMutationAttempt>) => CatalogCommand[]>) {
    requireWrite();
    const hash = await designRuleHash({ operation, id, input: hashInput });
    const found = await atVersion(id, input, hash);
    if ("previous" in found) return found.previous;
    const { snap, current } = found;
    const build = await plan(snap, current);
    const receipt = await commit(operation, input.requestId, hash, { id, version: input.expectedVersion + 1 },
      "SELECT 1 FROM blueprints WHERE id = ? AND version = ?", [id, input.expectedVersion], attempt => [{
        sql: `UPDATE blueprints SET version = version + 1, updated_at = ? WHERE id = ? AND ${attempt.admitted}`, values: [attempt.now, id, ...attempt.admission]
      }, ...build(attempt)]);
    if (!receipt) throw conflict((await snapshot()).get(id)?.version ?? input.expectedVersion);
    return detailOf(id);
  }

  /** Saves content as the draft. A new draft starts from the published revision; an existing one keeps its origin and the agent's proposal. */
  function draftCommands(id: string, current: BlueprintRecord, content: BlueprintContent, attempt: ReturnType<typeof workflowMutationAttempt>): CatalogCommand[] {
    return [{
      sql: `INSERT INTO blueprint_drafts (blueprint_id, base_revision_id, origin, content_json, proposal_json, author, updated_at)
        SELECT id, published_revision_id, 'person', ?, NULL, ?, ? FROM blueprints WHERE id = ? AND ${attempt.admitted}
        ON CONFLICT (blueprint_id) DO UPDATE SET content_json = excluded.content_json, author = excluded.author, updated_at = excluded.updated_at`,
      values: [canonicalJson(content), author, attempt.now, id, ...attempt.admission]
    }, ...(current.published ? [] : [{
      sql: `UPDATE blueprints SET kind = ? WHERE id = ? AND ${attempt.admitted}`, values: [content.kind, id, ...attempt.admission]
    }])];
  }
  /** Publishes content as the next revision and clears the draft. */
  function publishCommands(id: string, current: BlueprintRecord, own: BlueprintContent, note: string | undefined, attempt: ReturnType<typeof workflowMutationAttempt>): CatalogCommand[] {
    const revisionId = randomId("bpr"), changes = blueprintChanges(current.published?.content ?? null, own);
    return [{
      sql: `INSERT INTO blueprint_revisions (id, blueprint_id, sequence, name, content_json, changes_json, note, author, created_at)
        SELECT ?, ?, COALESCE((SELECT MAX(sequence) FROM blueprint_revisions WHERE blueprint_id = ?), 0) + 1, ?, ?, ?, ?, ?, ? WHERE ${attempt.admitted}`,
      values: [revisionId, id, id, own.name, canonicalJson(own), JSON.stringify(changes), note || null, author, attempt.now, ...attempt.admission]
    }, {
      sql: `UPDATE blueprints SET published_revision_id = ?, kind = ?, status = CASE WHEN status = 'suggested' THEN 'active' ELSE status END WHERE id = ? AND ${attempt.admitted}`,
      values: [revisionId, own.kind, id, ...attempt.admission]
    }, deleteDraft(id, attempt)];
  }
  function deleteDraft(id: string, attempt: ReturnType<typeof workflowMutationAttempt>): CatalogCommand {
    return { sql: `DELETE FROM blueprint_drafts WHERE blueprint_id = ? AND ${attempt.admitted}`, values: [id, ...attempt.admission] };
  }

  /**
   * The blueprint's own content an author tool edits: the draft, or the published revision when there is none.
   * publish is refused while the draft holds other unpublished edits so they are never published by accident.
   */
  function editableContent(current: BlueprintRecord, publish: boolean | undefined, action: string, retry: string) {
    if (current.status === "archived") throw new CatalogError(409, "archived", `Restore this blueprint before ${action}.`);
    if (publish && current.draft && current.published) {
      throw new CatalogError(409, "draft_pending", `This blueprint has unpublished draft changes. ${retry} without publish, then review and publish the draft in Bugspray.`);
    }
    const own = current.draft?.content ?? current.published?.content;
    if (!own) throw notFound();
    return own;
  }

  /**
   * Field errors for content that names things that do not exist: a parent's point or example ID reused, a point's
   * example or an example's point missing, an unknown or self alternative, an unknown uploaded image.
   */
  async function validateContent(snap: Snapshot, selfId: string | null, parent: ReturnType<Snapshot["parentOf"]>, own: BlueprintContent) {
    const errors: Record<string, string[]> = {};
    const fail = (field: string, message: string) => (errors[`content.${field}`] ??= []).push(message);
    if (parent && own.kind !== parent.content.kind) fail("kind", "A specific version keeps its parent's kind.");
    const parentPoints = new Set(parent?.content.checklist.map(point => point.id)), parentExamples = new Set(parent?.content.examples.map(example => example.id));
    own.checklist.forEach((point, index) => { if (parentPoints.has(point.id)) fail(`checklist.${index}.id`, "The parent blueprint already has a point with this ID."); });
    own.examples.forEach((example, index) => { if (parentExamples.has(example.id)) fail(`examples.${index}.id`, "The parent blueprint already has an example with this ID."); });
    const points = new Set([...parentPoints, ...own.checklist.map(point => point.id)]), examples = new Set([...parentExamples, ...own.examples.map(example => example.id)]);
    own.checklist.forEach((point, index) => { if (point.exampleId && !examples.has(point.exampleId)) fail(`checklist.${index}.exampleId`, "No example has this ID."); });
    own.examples.forEach((example, index) => { if (example.pointId && !points.has(example.pointId)) fail(`examples.${index}.pointId`, "No checklist point has this ID."); });
    const alternatives = new Set<string>();
    own.alternatives.forEach((alternative, index) => {
      if (alternative.blueprintId === selfId) fail(`alternatives.${index}.blueprintId`, "A blueprint cannot be its own alternative.");
      else if (!snap.get(alternative.blueprintId)) fail(`alternatives.${index}.blueprintId`, "No blueprint has this ID.");
      else if (alternatives.has(alternative.blueprintId)) fail(`alternatives.${index}.blueprintId`, "This blueprint is already an alternative.");
      alternatives.add(alternative.blueprintId);
    });
    const assetIds = own.examples.flatMap(example => example.image.type === "asset" ? [example.image.assetId] : []);
    if (assetIds.length) {
      const known = new Set((await store.all("SELECT id FROM blueprint_assets WHERE id IN (SELECT value FROM json_each(?))", [JSON.stringify(assetIds)])).map(row => String(row.id)));
      own.examples.forEach((example, index) => { if (example.image.type === "asset" && !known.has(example.image.assetId)) fail(`examples.${index}.image.assetId`, "No uploaded image has this ID."); });
    }
    const fields = Object.entries(errors);
    if (fields.length) throw new CatalogError(400, "validation", fields.flatMap(([, messages]) => messages).join(" "), errors);
  }

  function insertBlueprint(id: string, kind: BlueprintKind, parentId: string | null, status: "active" | "suggested", content: BlueprintContent,
    origin: Draft["origin"], proposal: Draft["proposal"], attempt: ReturnType<typeof workflowMutationAttempt>): CatalogCommand[] {
    return [{
      sql: `INSERT INTO blueprints (id, kind, parent_id, status, archived_redirect_id, published_revision_id, version, author, created_at, updated_at)
        SELECT ?, ?, ?, ?, NULL, NULL, 1, ?, ?, ? WHERE ${attempt.admitted}`,
      values: [id, kind, parentId, status, author, attempt.now, attempt.now, ...attempt.admission]
    }, {
      sql: `INSERT INTO blueprint_drafts (blueprint_id, base_revision_id, origin, content_json, proposal_json, author, updated_at)
        SELECT ?, NULL, ?, ?, ?, ?, ? WHERE ${attempt.admitted}`,
      values: [id, origin, canonicalJson(content), proposal ? JSON.stringify(proposal) : null, author, attempt.now, ...attempt.admission]
    }];
  }

  const api = {
    async list(query: unknown = {}): Promise<BlueprintList> {
      const filter = parseDesignRules(listQuery, query);
      await ensureSeeded();
      const snap = await snapshot(), status = filter.status ?? "active";
      const records = [...snap.records.values()].filter(item => item.status === status && (!filter.kind || snap.shown(item).kind === filter.kind));
      const health = healthOf(snap, await latestChecks(records.map(item => item.id)));
      const items = records.map(item => summary(snap, item, health.get(item.id) ?? emptyHealth()))
        .sort((a, b) => a.kind.localeCompare(b.kind) || (a.parent?.name ?? a.name).localeCompare(b.parent?.name ?? b.name) || Number(Boolean(a.parent)) - Number(Boolean(b.parent)) || a.name.localeCompare(b.name));
      return { items, suggestionsWaiting: [...snap.records.values()].filter(item => item.status === "suggested").length, capabilities: { canEdit: context.canWrite } };
    },
    async get(id: string) {
      await ensureSeeded();
      return detailOf(id);
    },

    async create(raw: unknown) {
      requireWrite();
      const input = parseDesignRules(createBlueprintSchema, raw);
      const hash = await designRuleHash({ operation: "create", input });
      const previous = await replayed(input.requestId, hash);
      if (previous) return previous;
      const id = randomId("bp");
      let receipt: CatalogRow | undefined;
      if (input.start === "scratch") {
        const starter = blueprintContentSchema.parse(deps.starter.contentFor(input.kind));
        const content = { ...starter, kind: input.kind, ...(input.name ? { name: input.name } : {}) };
        receipt = await commit("create", input.requestId, hash, { id, version: 1 }, "SELECT 1", [],
          attempt => insertBlueprint(id, input.kind, null, "active", content, "person", null, attempt));
      } else {
        const snap = await snapshot(), parent = await record(snap, input.parentId);
        if (parent.parentId) throw new CatalogError(400, "validation", "A specific version cannot have its own specific versions. Start from its parent instead.", { parentId: ["Choose a blueprint that is not itself a specific version."] });
        if (parent.status !== "active" || !parent.published) throw new CatalogError(409, "parent_unavailable", "Only an active, published blueprint can have specific versions.");
        const content: BlueprintContent = { name: input.name, kind: parent.kind, useWhen: parent.published.content.useWhen, examples: [], checklist: [], alternatives: [] };
        receipt = await commit("create", input.requestId, hash, { id, version: 1 },
          "SELECT 1 FROM blueprints WHERE id = ? AND status = 'active' AND published_revision_id IS NOT NULL AND parent_id IS NULL", [parent.id],
          attempt => insertBlueprint(id, parent.kind, parent.id, "active", content, "person", null, attempt));
      }
      if (!receipt) throw new CatalogError(409, "parent_unavailable", "The parent blueprint changed. Refresh and try again.");
      return detailOf(String(receipt.result_id));
    },

    async saveDraft(id: string, raw: unknown) {
      const input = parseDesignRules(saveDraftSchema, raw);
      return edit("save_draft", id, input, input, async (snap, current) => {
        if (current.status === "archived") throw new CatalogError(409, "archived", "Restore this blueprint before editing it.");
        await validateContent(snap, id, snap.parentOf(current), input.content);
        return attempt => draftCommands(id, current, input.content, attempt);
      });
    },
    async discardDraft(id: string, raw: unknown) {
      const input = parseDesignRules(discardDraftSchema, raw);
      return edit("discard_draft", id, input, input, async (_snap, current) => {
        if (!current.draft) throw new CatalogError(409, "no_draft", "There is no draft to discard.");
        if (!current.published) throw new CatalogError(409, "never_published", "This blueprint has never been published, so its draft is all there is. Archive it instead.");
        return attempt => [deleteDraft(id, attempt)];
      });
    },
    async publish(id: string, raw: unknown) {
      const input = parseDesignRules(publishBlueprintSchema, raw);
      return edit("publish", id, input, input, async (snap, current) => {
        if (!current.draft) throw new CatalogError(409, "no_draft", "There is nothing to publish: this blueprint has no draft.");
        if (current.status === "archived") throw new CatalogError(409, "archived", "Restore this blueprint before publishing it.");
        const parent = current.parentId ? snap.get(current.parentId) : null;
        if (parent && (parent.status !== "active" || !parent.published)) throw new CatalogError(409, "parent_unavailable", "The parent blueprint is not active and published, so this specific version cannot be published.");
        const own = current.draft.content;
        await validateContent(snap, id, snap.parentOf(current), own);
        return attempt => publishCommands(id, current, own, input.note, attempt);
      });
    },
    /**
     * Uploads one screenshot and adds it as a "do" or "avoid" example (the MCP path for authors). It lands in the
     * draft, opened from the published revision when there is none; publish: true publishes it in the same step,
     * which is refused while the draft holds other unpublished edits so they are never published by accident.
     */
    async addExample(id: string, raw: unknown) {
      const input = parseDesignRules(addBlueprintExampleSchema, raw);
      requireWrite();
      const bytes = Uint8Array.from(atob(input.image.base64), char => char.charCodeAt(0));
      const type = checkedImage(bytes, input.image.contentType, "image");
      // The receipt hashes the image's digest, not its bytes, and not the asset ID a first attempt generated.
      const { image: _image, ...rest } = input;
      const hashInput = { ...rest, image: { contentType: type, sha256: await sha256Hex(bytes) } };
      const found = await atVersion(id, input, await designRuleHash({ operation: "add_example", id, input: hashInput }));
      if ("previous" in found) return found.previous;
      const { snap, current } = found;
      const own = editableContent(current, input.publish, "adding examples", "Add the example");
      if (input.replaces && !own.examples.some(example => example.id === input.replaces)) {
        throw new CatalogError(400, "validation", "This blueprint has no example of its own with that ID.", { replaces: ["Use the ID of one of this blueprint's own examples (inherited ones can't be replaced here)."] });
      }
      const kept = own.examples.filter(example => example.id !== input.replaces);
      if (kept.filter(example => example.verdict === input.verdict).length >= 3) {
        throw new CatalogError(400, "validation", `This blueprint already has 3 “${input.verdict}” examples. Pass replaces with the ID of one to swap it out.`, { replaces: ["Name the example this one replaces."] });
      }
      const taken = new Set([...own.examples.map(example => example.id), ...(snap.parentOf(current)?.content.examples.map(example => example.id) ?? [])]);
      let exampleId: string;
      do exampleId = `${input.verdict}-${randomId("x").slice(2, 10).toLowerCase()}`; while (taken.has(exampleId));
      const { assetId } = await api.uploadAsset(bytes, type);
      const example: BlueprintExample = { id: exampleId, verdict: input.verdict, caption: input.caption, image: { type: "asset", assetId }, ...(input.pointId ? { pointId: input.pointId } : {}) };
      // A replaced example keeps its place; a new one goes after the others.
      const examples = input.replaces ? own.examples.map(item => item.id === input.replaces ? example : item) : [...own.examples, example];
      const content = parseDesignRules(blueprintContentSchema, { ...own, examples });
      return edit("add_example", id, input, hashInput, async (latest, latestRecord) => {
        await validateContent(latest, id, latest.parentOf(latestRecord), content);
        return attempt => input.publish ? publishCommands(id, latestRecord, content, input.note, attempt) : draftCommands(id, latestRecord, content, attempt);
      });
    },
    /**
     * Rewords a blueprint and changes its own checklist without the caller resending its content (the MCP path for
     * authors). Lands in the draft like addExample, and publish: true is refused the same way while other edits wait.
     */
    async editContent(id: string, raw: unknown) {
      const input = parseDesignRules(editBlueprintSchema, raw);
      return edit("edit_content", id, input, input, async (snap, current) => {
        const own = editableContent(current, input.publish, "editing it", "Make the edit");
        const content = parseDesignRules(blueprintContentSchema, applyEdit(own, snap.parentOf(current)?.content ?? null, input));
        await validateContent(snap, id, snap.parentOf(current), content);
        return attempt => input.publish ? publishCommands(id, current, content, input.note, attempt) : draftCommands(id, current, content, attempt);
      });
    },
    /** Archives the blueprint and its specific versions; agents asking for any of them are sent to redirectTo. Dismisses a suggestion. */
    async archive(id: string, raw: unknown) {
      const input = parseDesignRules(archiveBlueprintSchema, raw);
      return edit("archive", id, input, input, async (snap, current) => {
        if (current.status === "archived") throw new CatalogError(409, "archived", "This blueprint is already archived.");
        if (input.redirectTo) {
          const target = snap.get(input.redirectTo);
          if (!target || target.status !== "active" || !target.published || target.id === id || target.parentId === id)
            throw new CatalogError(400, "validation", "Send agents to an active, published blueprint that is not being archived.", { redirectTo: ["Choose an active, published blueprint that is not being archived."] });
        }
        return attempt => [{
          sql: `UPDATE blueprints SET status = 'archived', archived_redirect_id = ? WHERE id = ? AND ${attempt.admitted}`,
          values: [input.redirectTo ?? null, id, ...attempt.admission]
        }, {
          sql: `UPDATE blueprints SET status = 'archived', archived_redirect_id = ?, version = version + 1, updated_at = ? WHERE parent_id = ? AND status != 'archived' AND ${attempt.admitted}`,
          values: [input.redirectTo ?? null, attempt.now, id, ...attempt.admission]
        }];
      });
    },
    /** Restores one blueprint (not its specific versions): active once published, else back to a suggestion or a new draft. */
    async restore(id: string, raw: unknown) {
      const input = parseDesignRules(restoreBlueprintSchema, raw);
      return edit("restore", id, input, input, async (snap, current) => {
        if (current.status !== "archived") throw new CatalogError(409, "not_archived", "This blueprint is not archived.");
        const parent = current.parentId ? snap.get(current.parentId) : null;
        if (parent?.status === "archived") throw new CatalogError(409, "parent_archived", "Restore the parent blueprint first.");
        const status = !current.published && current.draft?.origin === "agent" ? "suggested" : "active";
        return attempt => [{
          sql: `UPDATE blueprints SET status = ?, archived_redirect_id = NULL WHERE id = ? AND ${attempt.admitted}`, values: [status, id, ...attempt.admission]
        }];
      });
    },
    /** An agent's proposal when nothing in the library fit: a blueprint in status suggested with an agent draft. */
    async suggest(raw: unknown) {
      requireWrite();
      const input = parseDesignRules(suggestBlueprintSchema, raw);
      const hash = await designRuleHash({ operation: "suggest", input });
      const previous = await replayed(input.requestId, hash);
      if (previous) return previous;
      const snap = await snapshot(), content: BlueprintContent = { ...input.content, examples: [] };
      await validateContent(snap, null, null, content);
      const id = randomId("bp");
      const proposal = { screen: input.screen, reason: input.reason, agent: author };
      const receipt = await commit("suggest", input.requestId, hash, { id, version: 1 }, "SELECT 1", [],
        attempt => insertBlueprint(id, content.kind, null, "suggested", content, "agent", proposal, attempt));
      return detailOf(String(receipt!.result_id));
    },

    async revisions(id: string): Promise<BlueprintRevision[]> {
      const snap = await snapshot(), found = await record(snap, id);
      const rows = await store.all("SELECT * FROM blueprint_revisions WHERE blueprint_id = ? ORDER BY sequence DESC", [found.id]);
      return rows.map(row => ({ id: String(row.id), sequence: Number(row.sequence), publishedAt: String(row.created_at), publishedBy: String(row.author),
        note: nullable(row.note), changes: JSON.parse(String(row.changes_json)) }));
    },
    async screens(id: string): Promise<BlueprintScreen[]> {
      const snap = await snapshot(), found = await record(snap, id);
      return (await latestChecks([found.id])).map(row => ({ screen: screenOf(row), latest: checkSummary(snap, row), earlierChecks: Number(row.screen_checks) - 1 }));
    },
    async checks(id: string, query: unknown = {}): Promise<BlueprintChecksPage> {
      const { route, repository, limit = 25, cursor } = parseDesignRules(checksQuery, query);
      const snap = await snapshot(), found = await record(snap, id);
      const scope = `blueprint-checks:v1:${found.id}:${route ?? ""}:${repository ?? ""}`, after = catalogCursor(cursor, scope);
      const filters: string[] = ["c.blueprint_id = ?"], values: CatalogValue[] = [found.id];
      if (route) { filters.push("c.screen_route = ?"); values.push(route); }
      if (repository) { filters.push("c.repository = ?"); values.push(repository); }
      if (after) { filters.push("(c.created_at < ? OR (c.created_at = ? AND c.id < ?))"); values.push(after[1], after[1], after[2]); }
      const rows = await store.all(`SELECT ${checkColumns} WHERE ${filters.join(" AND ")} ORDER BY c.created_at DESC, c.id DESC LIMIT ?`, [...values, limit + 1]);
      const page = rows.slice(0, limit), last = page.at(-1);
      return { items: page.map(row => checkSummary(snap, row)),
        nextCursor: rows.length > limit && last ? base64Url(new TextEncoder().encode(JSON.stringify([scope, String(last.created_at), String(last.id)]))) : null };
    },
    /**
     * Recent checks with a failed point, for "Add an example": their screenshots and the failed results. A check re-checked
     * against another blueprint was graded on the wrong one, so its failures are no example of this blueprint's mistakes.
     */
    async failedChecks(id: string, query: unknown = {}): Promise<BlueprintFailedCheck[]> {
      const { days = 30 } = parseDesignRules(failedQuery, query);
      const snap = await snapshot(), found = await record(snap, id);
      const since = new Date(Date.now() - days * 86_400_000).toISOString();
      const rows = await store.all(`SELECT ${checkColumns} WHERE c.blueprint_id = ? AND c.fail_count > 0 AND c.moved_to_check_id IS NULL AND c.created_at >= ?
        ORDER BY c.created_at DESC, c.id DESC LIMIT 20`, [found.id, since]);
      const ids = rows.map(row => String(row.id)), images = await checkImages(ids), failed = await checkResults(ids, "fail");
      return rows.map(row => ({ ...checkSummary(snap, row), images: images.get(String(row.id)) ?? [], failed: failed.get(String(row.id)) ?? [] }));
    },
    async getCheck(id: string): Promise<BlueprintCheck> {
      if (!blueprintCheckIdSchema.safeParse(id).success) throw checkNotFound();
      const row = (await store.all(`SELECT ${checkColumns} WHERE c.id = ?`, [id]))[0];
      if (!row) throw checkNotFound();
      const snap = await snapshot(), images = await checkImages([id]), results = await checkResults([id]);
      return { ...checkSummary(snap, row), source: row.source_agent === null ? null : { agent: String(row.source_agent), sessionId: nullable(row.source_session_id) },
        images: images.get(id) ?? [], results: results.get(id) ?? [] };
    },

    /**
     * Grades screenshots, wording and probe observations against the blueprint's published revision (resolved) and
     * stores the screenshots and results. The agent path: no write role needed, like rule traces.
     */
    async submitCheck(raw: unknown): Promise<BlueprintCheck> {
      const evidence = parseDesignRules(submitBlueprintCheckSchema, raw);
      const snap = await snapshot(), found = await record(snap, evidence.blueprintId);
      if (found.status === "archived") {
        const redirect = snap.redirectOf(found);
        throw new CatalogError(410, "archived", redirect ? `This blueprint was archived. Check the screen against “${redirect.name}” (${redirect.id}) instead.` : "This blueprint was archived. Call select_blueprint to pick another.");
      }
      if (!found.published) throw new CatalogError(409, "not_published", "This blueprint has not been published yet, so screens cannot be checked against it.");
      const screenshots = evidence.screenshots.map((shot, index) => {
        const bytes = Uint8Array.from(atob(shot.base64), character => character.charCodeAt(0));
        checkedImage(bytes, shot.contentType, `screenshots.${index}.base64`);
        return { shot, bytes, assetId: randomId("bpa") };
      });
      const graded = await grade(snap, found, evidence);
      const assets = await Promise.all(screenshots.map(async ({ shot, bytes, assetId }) => {
        await deps.assets.put(blueprintAssetKey(assetId), bytes, shot.contentType);
        return { id: assetId, contentType: shot.contentType, size: bytes.byteLength, sha256: await sha256Hex(bytes), key: blueprintAssetKey(assetId) };
      }));
      const checkId = randomId("bpc"), now = new Date().toISOString(), field = (name: string) => `json_extract(j.value, '$.${name}')`;
      const images = screenshots.map(({ shot, assetId }) => ({ imageId: shot.id, assetId, label: shot.label, width: shot.viewport.width, height: shot.viewport.height }));
      await store.batch([{
        sql: `INSERT INTO blueprint_assets (id, purpose, content_type, byte_size, sha256, storage_key, author, created_at)
          SELECT ${field("id")}, 'check', ${field("contentType")}, ${field("size")}, ${field("sha256")}, ${field("key")}, ?, ? FROM json_each(?) j`,
        values: [context.principal, now, JSON.stringify(assets)]
      }, ...insertCheck(checkId, found, evidence, images, graded, now, unguarded)]);
      return api.getCheck(checkId);
    },

    /** Sends a check back to the agent with a note, replacing any earlier one. Agents read it from list_blueprint_checks. */
    async returnCheck(checkId: string, raw: unknown): Promise<BlueprintCheck> {
      requireWrite();
      const input = parseDesignRules(returnBlueprintCheckSchema, raw);
      const hash = await designRuleHash({ operation: "return_check", checkId, input });
      const previous = await replayedCheck(input.requestId, hash);
      if (previous) return previous;
      if ((await checkRow(checkId)).moved_to_check_id !== null) throw alreadyMoved();
      const receipt = await commit("return_check", input.requestId, hash, { id: checkId, version: 1 },
        "SELECT 1 FROM blueprint_checks WHERE id = ? AND moved_to_check_id IS NULL", [checkId], attempt => [{
          sql: `UPDATE blueprint_checks SET returned_note = ?, returned_by = ?, returned_at = ? WHERE id = ? AND ${attempt.admitted}`,
          values: [input.note, author, attempt.now, checkId, ...attempt.admission]
        }]);
      if (!receipt) throw alreadyMoved();
      return api.getCheck(String(receipt.result_id));
    },

    /**
     * The agent picked the wrong blueprint: grades the check's stored screenshots, text and observations against another
     * active, published blueprint (the same evaluator as submitCheck), stores the result as a new check on it that reuses
     * the screenshots, and links the old check to it. Returns the new check.
     */
    async recheck(checkId: string, raw: unknown): Promise<BlueprintCheck> {
      requireWrite();
      const input = parseDesignRules(recheckBlueprintCheckSchema, raw);
      const hash = await designRuleHash({ operation: "recheck_check", checkId, input });
      const previous = await replayedCheck(input.requestId, hash);
      if (previous) return previous;
      const row = await checkRow(checkId);
      if (row.moved_to_check_id !== null) throw alreadyMoved();
      const snap = await snapshot(), target = snap.get(input.blueprintId);
      const wrongTarget = (message: string) => new CatalogError(400, "validation", message, { blueprintId: [message] });
      if (!target) throw wrongTarget("No blueprint has this ID.");
      if (target.id === String(row.blueprint_id)) throw wrongTarget("This screen was already checked against this blueprint. Choose a different one.");
      if (target.status !== "active" || !target.published) throw wrongTarget("Choose an active, published blueprint.");
      const { evidence, images } = await storedEvidence(row, target.id);
      const graded = await grade(snap, target, evidence);
      const newId = randomId("bpc");
      const receipt = await commit("recheck_check", input.requestId, hash, { id: newId, version: 1 },
        `SELECT 1 FROM blueprint_checks WHERE id = ? AND moved_to_check_id IS NULL
          AND EXISTS (SELECT 1 FROM blueprints WHERE id = ? AND status = 'active' AND published_revision_id = ?)`,
        [checkId, target.id, target.published.revisionId], attempt => [
          ...insertCheck(newId, target, evidence, images, graded, attempt.now, { sql: attempt.admitted, values: attempt.admission }),
          { sql: `UPDATE blueprint_checks SET moved_to_check_id = ? WHERE id = ? AND ${attempt.admitted}`, values: [newId, checkId, ...attempt.admission] }
        ]);
      if (!receipt) {
        if ((await checkRow(checkId)).moved_to_check_id !== null) throw alreadyMoved();
        throw new CatalogError(409, "blueprint_changed", "The blueprint changed while the screen was being re-checked. Try again.");
      }
      // A concurrent retry with the same requestId may have won; its check is the answer.
      return api.getCheck(String(receipt.result_id));
    },

    /** Ranks active, published blueprints for a screen; see blueprints-selection.ts. */
    async select(raw: unknown): Promise<BlueprintSelection> {
      const input = parseDesignRules(selectBlueprintSchema, raw);
      await ensureSeeded();
      const snap = await snapshot();
      const checked = new Set((await store.all("SELECT DISTINCT blueprint_id FROM blueprint_checks WHERE screen_route = ? AND repository IS ? AND moved_to_check_id IS NULL",
        [input.screen.route, input.screen.repository ?? null])).map(row => String(row.blueprint_id)));
      const candidates = [...snap.records.values()].filter(item => item.status === "active" && item.published)
        .map(item => ({ ref: snap.ref(item), content: snap.resolve(item, item.published!.content), checkedHere: checked.has(item.id) }));
      return rankBlueprints(candidates, input);
    },

    /** Stores an uploaded example image (validated by signature) and returns its ID. */
    async uploadAsset(bytes: Uint8Array, contentType: string | undefined) {
      requireWrite();
      const type = checkedImage(bytes, contentType, "body");
      const id = randomId("bpa"), key = blueprintAssetKey(id);
      await deps.assets.put(key, bytes, type);
      await store.batch([{
        sql: `INSERT INTO blueprint_assets (id, purpose, content_type, byte_size, sha256, storage_key, author, created_at) VALUES (?, 'example', ?, ?, ?, ?, ?, ?)`,
        values: [id, type, bytes.byteLength, await sha256Hex(bytes), key, author, new Date().toISOString()]
      }]);
      return { assetId: id };
    },
    /** The stored bytes and their recorded type (never the request's). */
    async readAsset(id: string) {
      const missing = new CatalogError(404, "not_found", "Image not found.");
      if (!blueprintAssetIdSchema.safeParse(id).success) throw missing;
      const row = (await store.all("SELECT content_type, storage_key FROM blueprint_assets WHERE id = ?", [id]))[0];
      const bytes = row && await deps.assets.get(String(row.storage_key));
      if (!row || !bytes) throw missing;
      return { contentType: String(row.content_type), bytes };
    }
  };
  return api;
}

/**
 * One result per checklist point in checklist order. A point outside the requested passes (or a phone point on a page
 * not used on phones) gets that result whatever the evaluator said, so it is never graded; a point the evaluator
 * skipped is unverified, never a pass.
 */
function alignedResults(content: ResolvedBlueprintContent, results: BlueprintPointResult[], scope: Parameters<typeof pointScope>[1]): BlueprintPointResult[] {
  const byPoint = new Map(results.map(result => [result.pointId, result]));
  return content.checklist.map(point => {
    const scoped = pointScope(point, scope);
    if ("outcome" in scoped) return scoped;
    const result = byPoint.get(point.id);
    const base = { pointId: point.id, pointText: point.text, method: point.method, required: point.required, pass: scoped.pass };
    if (result?.outcome === "deferred" || result?.outcome === "not_applicable") return { ...base, outcome: "unverified", now: null, shouldBe: null, reason: "Bugspray did not grade this point.", imageId: null, region: null };
    return result ? { ...result, ...base } : { ...base, outcome: "unverified", now: null, shouldBe: null, reason: "Bugspray did not grade this point.", imageId: null, region: null };
  });
}

/** A stored list column; null (a check stored before passes) is empty. */
const jsonList = (value: unknown): string[] => value === null || value === undefined ? [] : JSON.parse(String(value)) as string[];
/** The passes and settings a check ran with. Checks stored before passes ran every pass for desk and phone. */
function scopeOf(row: CatalogRow): { passesRun: CheckPass[]; settings: PageSetting[] } {
  return {
    passesRun: row.passes_json === null || row.passes_json === undefined ? [...checkPasses] : jsonList(row.passes_json) as CheckPass[],
    settings: resolveSettings(row.settings_json === null || row.settings_json === undefined ? undefined : jsonList(row.settings_json) as PageSetting[])
  };
}
/**
 * A stored check's readiness. A check stored before passes ran every pass with none deferred, so shape and ship
 * readiness are its hand-off readiness (shapeReady can only be understated, never claimed without proof).
 */
function readinessOf(row: CatalogRow) {
  const handoffReady = Boolean(Number(row.handoff_ready));
  const flag = (value: unknown) => value === null || value === undefined ? handoffReady : Boolean(Number(value));
  return { handoffReady, shapeReady: flag(row.shape_ready), shipReady: flag(row.ship_ready) };
}

const nullable = (value: unknown) => value === null || value === undefined ? null : String(value);
/** Standard base64 (what check_blueprint accepts), built in chunks so a 2 MiB screenshot doesn't overflow the call stack. */
function toBase64(bytes: Uint8Array) {
  let binary = "";
  for (let index = 0; index < bytes.length; index += 0x8000) binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  return btoa(binary);
}

/** Applies an edit_blueprint change to a blueprint's own content; points, examples and alternatives it cannot find are field errors. */
function applyEdit(own: BlueprintContent, parent: BlueprintContent | null, input: EditBlueprint): unknown {
  const errors: Record<string, string[]> = {};
  const fail = (field: string, message: string) => (errors[field] ??= []).push(message);
  const inherited = new Set(parent?.checklist.map(point => point.id)), inheritedExamples = new Set(parent?.examples.map(example => example.id));
  const removed = new Set(input.removePoints);
  input.removePoints?.forEach((id, index) => {
    if (inherited.has(id)) fail(`removePoints.${index}`, "This point comes from the parent blueprint. Remove it there.");
    else if (!own.checklist.some(point => point.id === id)) fail(`removePoints.${index}`, "This blueprint has no point with this ID.");
  });
  let checklist: unknown[] = own.checklist.filter(point => !removed.has(point.id));
  input.points?.forEach(({ id, ...change }, index) => {
    if (inherited.has(id)) return fail(`points.${index}.id`, "This point comes from the parent blueprint. Edit it there.");
    if (removed.has(id)) return fail(`points.${index}.id`, "This point is also being removed.");
    const existing = own.checklist.find(point => point.id === id);
    if (!existing && (change.text === undefined || change.method === undefined || change.required === undefined)) {
      return fail(`points.${index}`, "No point has this ID. To add one, give its text, method and required.");
    }
    const { probe, exampleId, pass, ...fields } = change;
    const point: Record<string, unknown> = { ...existing, id, ...Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) };
    for (const [key, value] of [["probe", probe], ["exampleId", exampleId], ["pass", pass]] as const) {
      if (value === null) delete point[key];
      else if (value !== undefined) point[key] = value;
    }
    // A point that stops being a click-through cannot keep its probe.
    if (point.method !== "interaction" && probe === undefined) delete point.probe;
    checklist = existing ? checklist.map(item => (item as ChecklistPoint).id === id ? point : item) : [...checklist, point];
  });
  const captions = new Map(input.examples?.map(example => [example.id, example.caption]));
  input.examples?.forEach(({ id }, index) => {
    if (inheritedExamples.has(id)) fail(`examples.${index}.id`, "This example comes from the parent blueprint. Edit it there.");
    else if (!own.examples.some(example => example.id === id)) fail(`examples.${index}.id`, "This blueprint has no example with this ID.");
  });
  const inheritedAlternatives = new Set(parent?.alternatives.map(alternative => alternative.blueprintId));
  const unlinked = new Set(input.removeAlternatives);
  input.removeAlternatives?.forEach((blueprintId, index) => {
    if (inheritedAlternatives.has(blueprintId)) fail(`removeAlternatives.${index}`, "This alternative comes from the parent blueprint. Remove it there.");
    else if (!own.alternatives.some(alternative => alternative.blueprintId === blueprintId)) fail(`removeAlternatives.${index}`, "This blueprint has no alternative linking to that blueprint.");
  });
  let alternatives = own.alternatives.filter(alternative => !unlinked.has(alternative.blueprintId));
  input.alternatives?.forEach((link, index) => {
    if (inheritedAlternatives.has(link.blueprintId)) return fail(`alternatives.${index}.blueprintId`, "This alternative comes from the parent blueprint. Edit it there.");
    if (unlinked.has(link.blueprintId)) return fail(`alternatives.${index}.blueprintId`, "This alternative is also being removed.");
    alternatives = alternatives.some(alternative => alternative.blueprintId === link.blueprintId)
      ? alternatives.map(alternative => alternative.blueprintId === link.blueprintId ? link : alternative) : [...alternatives, link];
  });
  if (checklist.length > 20) fail("points", "A blueprint holds at most 20 points. Remove one to add another.");
  if (alternatives.length > 6) fail("alternatives", "A blueprint links at most 6 alternatives. Remove one to add another.");
  const fields = Object.entries(errors);
  if (fields.length) throw new CatalogError(400, "validation", fields.flatMap(([, messages]) => messages).join(" "), errors);
  // Examples that showed a removed point stay, no longer tied to it.
  const examples = own.examples.map(({ pointId, ...example }) => ({
    ...example, ...(pointId && !removed.has(pointId) ? { pointId } : {}), ...(captions.has(example.id) ? { caption: captions.get(example.id) } : {})
  }));
  return { ...own, ...(input.name !== undefined ? { name: input.name } : {}), ...(input.useWhen !== undefined ? { useWhen: input.useWhen } : {}), checklist, examples, alternatives };
}
