import { z } from "zod";
import { checkPasses, type CheckPass } from "../../shared/check-passes.js";
import type { DesignRule } from "../../shared/design-rules.js";
import {
  redactTraceText, traceRuleKey, traceSetKey,
  type RuleExplanation, type RuleOutcome, type RuleTraceExplanation, type TraceRule, type TraceScreen,
  type UiRuleTrace, type UiRuleTraceEvent, type UiRuleTraceList, type UiRuleTraceQuery, type UiRuleTraceSummary
} from "../../shared/ui-rule-traces.js";
import { CatalogError, parseCatalog } from "./catalog-common.js";
import { catalogCursor, catalogPage } from "./catalog-pagination.js";
import type { CatalogCommand, CatalogRow, CatalogStore, CatalogValue } from "./catalog-store.js";
import type { RuleConsideration } from "./design-rule-selection.js";

type Verdict = NonNullable<TraceRule["verdict"]>;
/** An event as review_ui reports it; the store stamps `at`. */
export type TraceEventInput = UiRuleTraceEvent extends infer Event ? Event extends UiRuleTraceEvent ? Omit<Event, "at"> : never : never;
export type TraceCreateInput = {
  project: string;
  origin: UiRuleTrace["origin"];
  screen: TraceScreen;
  change: UiRuleTrace["change"];
  /** In selection order: recommended and explicit first, then skipped. */
  considerations: RuleConsideration[];
  /** The check passes the selection ran; omitted means every pass. */
  passes?: CheckPass[];
};
/** One rule review_ui graded: the trace gains it (outcome explicit) if it was not considered, then its events. */
export type TraceReviewInput = { consideration: RuleConsideration; events: TraceEventInput[]; verdict?: Verdict }[];

export type UiRuleTraces = {
  create(input: TraceCreateInput): Promise<string>;
  appendReview(traceId: string, review: TraceReviewInput): Promise<void>;
  summary(traceId: string): Promise<UiRuleTraceSummary>;
  /** Validates the query (UiRuleTraceQuery; HTTP query strings are accepted for limit). */
  list(query: UiRuleTraceQuery | Record<string, unknown>): Promise<UiRuleTraceList>;
  get(traceId: string): Promise<UiRuleTrace>;
  explain(traceId: string, ruleId: string, setKey?: string): Promise<RuleTraceExplanation>;
};

const listLimit = z.union([z.number(), z.string().regex(/^\d+$/).transform(Number)]).pipe(z.number().int().min(1).max(100)).default(50);
const traceQuerySchema = z.strictObject({
  screen: z.string().trim().min(1).max(200).optional(),
  project: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,79}$/).optional(),
  rule: z.string().min(1).max(120).optional(),
  ruleSet: z.string().min(1).max(512).optional(),
  outcome: z.enum(["recommended", "skipped"]).optional(),
  limit: listLimit,
  cursor: z.string().min(1).max(4096).regex(/^[A-Za-z0-9_-]+$/).optional()
}).refine(query => query.rule || (!query.ruleSet && !query.outcome), "ruleSet and outcome narrow the rule filter; pass rule too.");

const MAX_INSTRUCTION_TEXT = 4000;
const MAX_EXPLANATION_TEXT = 500;
// The rule's own explanation is kept whole: the rule schema already caps it at 1000 characters.
const MAX_RULE_EXPLANATION_TEXT = 1000;
const FACETS = 200;
const scope = "traces:v1";
const recommendedOutcomes = "('recommended', 'explicit')";
const notFound = () => new CatalogError(404, "not_found", "Rule trace not found.");

/** Applies redactTraceText to every string in a JSON value. */
function redact<T>(value: T, max?: number): T {
  if (typeof value === "string") return redactTraceText(value, max) as T;
  if (Array.isArray(value)) return value.map(item => redact(item, max)) as T;
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redact(item, max)])) as T;
  return value;
}

// D1 binds at most 100 parameters per statement and caps statements per Worker invocation, so a project with hundreds
// of rules writes them in a few multi-row inserts rather than one statement per row.
const MAX_BOUND_PARAMETERS = 100;

/**
 * INSERT … SELECT from a VALUES list: each tuple's `column1..` map to `columns`, and its position in the chunk is
 * added to the trace's current MAX(order) (`floor` when empty), so concurrent appends never reuse a number.
 */
function chunkedInsert(traceId: string, rows: CatalogValue[][], table: string, order: string, floor: number, columns: string, conflict: string): CatalogCommand[] {
  if (!rows.length) return [];
  const width = rows[0].length + 1;
  const perChunk = Math.floor((MAX_BOUND_PARAMETERS - 2) / width);
  const names = columns.split(", ");
  const commands: CatalogCommand[] = [];
  for (let start = 0; start < rows.length; start += perChunk) {
    const chunk = rows.slice(start, start + perChunk);
    const tuples = chunk.map(() => `(${Array(width).fill("?").join(", ")})`).join(", ");
    const picked = names.map((_, index) => `v.column${index + 1}`).join(", ");
    commands.push({
      sql: `INSERT INTO ${table} (trace_id, ${columns}, ${order}) SELECT ?, ${picked}, base.top + v.column${width}
        FROM (VALUES ${tuples}) AS v, (SELECT COALESCE(MAX(${order}), ${floor}) AS top FROM ${table} WHERE trace_id = ?) AS base WHERE true${conflict}`,
      values: [traceId, ...chunk.flatMap((row, index) => [...row, index + 1]), traceId]
    });
  }
  return commands;
}

/**
 * Rule traces over a CatalogStore (SQLite locally, D1 hosted). Writes go straight to the store: traces are an audit
 * record of UI review, not catalog content, so they bypass catalog mutation admission. Every stored string that could
 * carry a URL passes through redactTraceText.
 */
export function createUiRuleTraces(store: CatalogStore, options: { principal?: string; now?: () => string; id?: (prefix: string) => string } = {}): UiRuleTraces {
  const now = options.now ?? (() => new Date().toISOString());
  const id = options.id ?? (prefix => `${prefix}_${crypto.randomUUID().replaceAll("-", "")}`);
  const principal = options.principal ?? "installation:local";

  // Rule and event rows: one value tuple each, written in multi-row inserts by appendRows. The offset column becomes
  // position (rules) or sequence (events) after the trace's current maximum, so order holds across chunks and calls.
  const ruleRow = (rule: RuleConsideration, outcome: RuleOutcome, explanation: RuleExplanation, at: string): CatalogValue[] =>
    [rule.ruleId, traceSetKey(rule), rule.ruleSet?.name ?? null, rule.source, rule.revisionId, rule.enforcement, rule.priority,
      redactTraceText(rule.summary, MAX_EXPLANATION_TEXT), rule.ruleExplanation ? redactTraceText(rule.ruleExplanation, MAX_RULE_EXPLANATION_TEXT) : null, outcome, JSON.stringify(redact({ ...explanation, outcome }, MAX_EXPLANATION_TEXT)), at];
  // Verdict reasons are short (240 characters); instructions keep their full criteria and steps.
  const eventRow = (rule: RuleConsideration, { kind, ...data }: TraceEventInput, at: string): CatalogValue[] =>
    [id("evt"), rule.ruleId, traceSetKey(rule), kind, JSON.stringify(redact(data, kind === "verdict" ? undefined : MAX_INSTRUCTION_TEXT)), at];
  const appendRows = (traceId: string, table: "rules" | "events", rows: CatalogValue[][]) => table === "rules"
    ? chunkedInsert(traceId, rows, "ui_rule_trace_rules", "position", -1,
      "rule_id, rule_set_key, rule_set_name, rule_source, revision_id, enforcement, priority, summary, rule_explanation, outcome, explanation_json, created_at",
      " ON CONFLICT (trace_id, rule_id, rule_set_key) DO NOTHING")
    : chunkedInsert(traceId, rows, "ui_rule_trace_events", "sequence", 0, "id, rule_id, rule_set_key, kind, data_json, at", "");
  const recommended = (rule: RuleConsideration): TraceEventInput[] => rule.instructions ? [{ kind: "recommended", instructions: rule.instructions }] : [];
  const recount = (traceId: string, at: string): CatalogCommand => ({
    sql: `UPDATE ui_rule_traces SET
      considered_count = (SELECT COUNT(*) FROM ui_rule_trace_rules WHERE trace_id = ?),
      recommended_count = (SELECT COUNT(*) FROM ui_rule_trace_rules WHERE trace_id = ? AND outcome IN ${recommendedOutcomes}),
      failed_count = (SELECT COUNT(*) FROM ui_rule_trace_rules WHERE trace_id = ? AND verdict = 'fail'),
      updated_at = ? WHERE id = ?`,
    values: [traceId, traceId, traceId, at, traceId]
  });

  const traceRow = async (traceId: string) => {
    const row = (await store.all("SELECT * FROM ui_rule_traces WHERE id = ?", [traceId]))[0];
    if (!row) throw notFound();
    return row;
  };
  const rulesOf = async (traceId: string) => store.all(`SELECT t.*, refs.reference FROM ui_rule_trace_rules t
    LEFT JOIN design_rule_references refs ON t.revision_id IS NOT NULL AND t.rule_set_key = refs.rule_set_id AND t.rule_id = refs.rule_id
    WHERE trace_id = ?
    ORDER BY CASE WHEN outcome IN ${recommendedOutcomes} THEN 0 ELSE 1 END, position`, [traceId]);

  const traces: UiRuleTraces = {
    async create({ project, origin, screen, change, considerations, passes }) {
      const traceId = id("trc"), at = now();
      const stored = { ...change, ...(change.detections ? { detections: redact(change.detections, 120) } : {}) };
      const commands: CatalogCommand[] = [{
        sql: `INSERT INTO ui_rule_traces (id, project, origin, screen_name, screen_file, change_json, changed_file_count, considered_count, recommended_count, failed_count, principal, created_at, updated_at, passes_json)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`,
        values: [traceId, project, origin, screen ? redactTraceText(screen.name, 200) : null, screen?.file ?? null, JSON.stringify(stored), change.changedFiles.length,
          considerations.length, considerations.filter(rule => isRecommended(rule.explanation.outcome)).length, principal, at, at, JSON.stringify(passes ?? checkPasses)]
      }];
      commands.push(...appendRows(traceId, "rules", considerations.map(rule => ruleRow(rule, rule.explanation.outcome, rule.explanation, at))));
      commands.push(...appendRows(traceId, "events", considerations.flatMap(rule => recommended(rule).map(event => eventRow(rule, event, at)))));
      await store.batch(commands);
      return traceId;
    },

    async appendReview(traceId, review) {
      await traceRow(traceId);
      const at = now();
      const existing = new Map((await store.all("SELECT rule_id, rule_set_key, outcome FROM ui_rule_trace_rules WHERE trace_id = ?", [traceId]))
        .map(row => [`${row.rule_id}@${row.rule_set_key}`, String(row.outcome)]));
      const commands: CatalogCommand[] = [], rules: CatalogValue[][] = [], timeline: CatalogValue[][] = [];
      for (const { consideration: rule, events, verdict } of review) {
        const key = traceRuleKey(rule), outcome = existing.get(key);
        // A graded rule the trace skipped (or never saw) was named explicitly; its timeline starts with what was sent.
        if (outcome === undefined) {
          const summary = rule.explanation.outcome === "explicit" ? rule.explanation.summary : `Graded by review_ui; not considered when the trace was created. ${rule.explanation.summary}`;
          rules.push(ruleRow(rule, "explicit", { ...rule.explanation, outcome: "explicit", summary }, at));
        }
        else if (outcome === "no_match" && rule.explanation.outcome === "explicit") {
          commands.push({ sql: "UPDATE ui_rule_trace_rules SET outcome = 'explicit', explanation_json = ? WHERE trace_id = ? AND rule_id = ? AND rule_set_key = ?",
            values: [JSON.stringify(redact(rule.explanation, MAX_EXPLANATION_TEXT)), traceId, rule.ruleId, traceSetKey(rule)] });
        }
        if (outcome === undefined || (outcome === "no_match" && rule.explanation.outcome === "explicit")) {
          for (const event of recommended(rule)) timeline.push(eventRow(rule, event, at));
        }
        for (const event of events) timeline.push(eventRow(rule, event, at));
        if (verdict) commands.push({ sql: "UPDATE ui_rule_trace_rules SET verdict = ? WHERE trace_id = ? AND rule_id = ? AND rule_set_key = ?",
          values: [verdict, traceId, rule.ruleId, traceSetKey(rule)] });
      }
      // New rows first: the explicit-outcome and verdict updates above may target rules inserted here.
      await store.batch([...appendRows(traceId, "rules", rules), ...appendRows(traceId, "events", timeline), ...commands, recount(traceId, at)]);
    },

    async summary(traceId) { return summaryOf(await traceRow(traceId)); },

    async list(query) {
      const { screen, project, rule, ruleSet, outcome, limit, cursor } = parseCatalog(traceQuerySchema, query);
      const after = catalogCursor(cursor, scope);
      const where: string[] = [], values: (string | number)[] = [];
      if (screen) { where.push("t.screen_name = ?"); values.push(screen); }
      if (project) { where.push("t.project = ?"); values.push(project); }
      if (rule) {
        where.push(`EXISTS (SELECT 1 FROM ui_rule_trace_rules r WHERE r.trace_id = t.id AND r.rule_id = ?${ruleSet ? " AND r.rule_set_key = ?" : ""}${
          outcome ? ` AND r.outcome ${outcome === "recommended" ? "IN" : "NOT IN"} ${recommendedOutcomes}` : ""})`);
        values.push(rule, ...(ruleSet ? [ruleSet] : []));
      }
      if (after) { where.push("(t.created_at < ? OR (t.created_at = ? AND t.id < ?))"); values.push(after[1], after[1], after[2]); }
      const rows = await store.all(`SELECT t.*, t.created_at AS name_key FROM ui_rule_traces t ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
        ORDER BY t.created_at DESC, t.id DESC LIMIT ?`, [...values, limit + 1]);
      const facet = async (column: "screen_name" | "project") => (await store.all(`SELECT ${column} AS value FROM ui_rule_traces
        WHERE ${column} IS NOT NULL GROUP BY ${column} ORDER BY MAX(created_at) DESC LIMIT ${FACETS}`, [])).map(row => String(row.value));
      return { ...catalogPage(rows, limit, scope, summaryOf), facets: { screens: await facet("screen_name"), projects: await facet("project") } };
    },

    async get(traceId) {
      const row = await traceRow(traceId);
      const [rules, events] = await Promise.all([rulesOf(traceId),
        store.all("SELECT * FROM ui_rule_trace_events WHERE trace_id = ? ORDER BY sequence", [traceId])]);
      const timelines = new Map<string, UiRuleTraceEvent[]>();
      for (const event of events) {
        const key = `${event.rule_id}@${event.rule_set_key}`;
        timelines.set(key, [...timelines.get(key) ?? [], { kind: event.kind, at: event.at, ...JSON.parse(String(event.data_json)) } as UiRuleTraceEvent]);
      }
      return { ...summaryOf(row), change: JSON.parse(String(row.change_json)), rules: rules.map(rule => ({ ...traceRuleOf(rule), timeline: timelines.get(`${rule.rule_id}@${rule.rule_set_key}`) ?? [] })) };
    },

    async explain(traceId, ruleId, setKey) {
      const summary = await traces.summary(traceId);
      const rows = (await rulesOf(traceId)).filter(row => row.rule_id === ruleId).map(traceRuleOf);
      const chosen = setKey ? rows.find(rule => traceSetKey(rule) === setKey) : rows.find(rule => rule.explanation.outcome !== "duplicate") ?? rows[0];
      if (!chosen) throw new CatalogError(404, "not_found", `Rule ${ruleId}${setKey ? ` from ${setKey}` : ""} is not in this trace.`);
      const { key, ruleSet, revisionId, source, summary: ruleSummary, ruleExplanation, enforcement, explanation } = chosen;
      return {
        traceId, screen: summary.screen,
        rule: { ruleId, ruleSet, revisionId, source, key, summary: ruleSummary, ...(ruleExplanation ? { ruleExplanation } : {}), enforcement },
        explanation,
        others: rows.filter(rule => rule.key !== key).map(rule => ({ key: rule.key, ruleSet: rule.ruleSet, outcome: rule.explanation.outcome }))
      };
    }
  };
  return traces;
}

const isRecommended = (outcome: RuleOutcome) => outcome === "recommended" || outcome === "explicit";
const text = (value: unknown) => value === null || value === undefined ? undefined : String(value);

function summaryOf(row: CatalogRow): UiRuleTraceSummary {
  const change = JSON.parse(String(row.change_json)) as UiRuleTrace["change"];
  const name = text(row.screen_name), file = text(row.screen_file);
  const counts = { considered: Number(row.considered_count), recommended: Number(row.recommended_count), failed: Number(row.failed_count) };
  return {
    id: String(row.id), project: String(row.project), origin: row.origin as UiRuleTraceSummary["origin"], createdAt: String(row.created_at), updatedAt: String(row.updated_at),
    screen: name ? { name, ...(file ? { file } : {}) } : null, changedFiles: change.changedFiles, counts,
    passes: row.passes_json === null || row.passes_json === undefined ? [...checkPasses] : JSON.parse(String(row.passes_json)) as CheckPass[]
  };
}

function traceRuleOf(row: CatalogRow): Omit<TraceRule, "timeline"> {
  const name = text(row.rule_set_name);
  const ref = { ruleId: String(row.rule_id), ruleSet: name ? { id: String(row.rule_set_key), name } : null, revisionId: text(row.revision_id) ?? null, source: String(row.rule_source) };
  return {
    ...ref, key: traceRuleKey(ref), ...(row.reference ? { reference: String(row.reference) } : {}),
    enforcement: row.enforcement as DesignRule["enforcement"], priority: row.priority as DesignRule["priority"], summary: String(row.summary),
    ...(text(row.rule_explanation) ? { ruleExplanation: String(row.rule_explanation) } : {}),
    explanation: JSON.parse(String(row.explanation_json)) as RuleExplanation,
    verdict: (text(row.verdict) ?? null) as TraceRule["verdict"]
  };
}
