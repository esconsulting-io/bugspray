import { z } from "zod";
import { AI_RISK_SIGNAL_KINDS, type AiReviewFinding, type AiReviewResult, type AiRiskSignal } from "./ai-review.js";
import type { SuiteRegistryStore } from "./suite-registry-store.js";

// Durable "Bugspray / AI review" outcomes, one per pull request head (migration 0059). The head SHA is the
// key, so a re-delivered event finds the review already done instead of paying for a second one, and the
// per-tenant daily cap counts today's rows. Works against the SQLite and D1 stores alike; each tenant has
// its own database, so "per tenant" is "in this store".

export type AiReviewRecord = {
  repository: string;
  pr: number;
  headSha: string;
  status: AiReviewResult["status"];
  reason: string | null;
  verdict: "no_concerns" | "concerns" | "critical" | null;
  summary: string | null;
  /** 0-100; null for not_reviewed and failed outcomes and rows recorded before migration 0061. */
  risk: number | null;
  riskReason: string | null;
  findings: AiReviewFinding[];
  /** Validated risk signals; empty for not_reviewed and failed outcomes and rows recorded before migration 0071. */
  signals: AiRiskSignal[];
  provider: string | null;
  model: string | null;
  tier: "small" | "large" | null;
  promptTokens: number | null;
  completionTokens: number | null;
  createdAt: string;
  updatedAt: string;
};

const sha = z.string().regex(/^[a-f0-9]{40}$/);
const findingSchema = z.object({
  severity: z.enum(["critical", "warning", "suggestion"]), path: z.string(), line: z.number().int().positive(), title: z.string(), body: z.string()
}).strict();
const signalSchema = z.object({ kind: z.enum(AI_RISK_SIGNAL_KINDS), path: z.string(), line: z.number().int().positive(), reason: z.string() }).strict();
const nullableCount = z.coerce.number().int().nonnegative().nullable();
const rowSchema = z.object({
  repository: z.string(), pull_request_number: z.coerce.number().int().positive(), head_sha: sha,
  status: z.enum(["reviewed", "not_reviewed", "failed"]), reason: z.string().nullable(),
  verdict: z.enum(["no_concerns", "concerns", "critical"]).nullable(), summary: z.string().nullable(),
  risk: z.coerce.number().int().min(0).max(100).nullable(), risk_reason: z.string().nullable(), findings_json: z.string(), signals_json: z.string().nullable(),
  provider: z.string().nullable(), model: z.string().nullable(), tier: z.enum(["small", "large"]).nullable(),
  prompt_tokens: nullableCount, completion_tokens: nullableCount, created_at: z.string(), updated_at: z.string()
});

function parseRow(raw: Record<string, unknown> | undefined): AiReviewRecord | null {
  if (!raw) return null;
  const row = rowSchema.safeParse({ ...raw, prompt_tokens: raw.prompt_tokens ?? null, completion_tokens: raw.completion_tokens ?? null, risk: raw.risk ?? null, risk_reason: raw.risk_reason ?? null, signals_json: raw.signals_json ?? null });
  if (!row.success) return null;
  let findings: AiReviewFinding[];
  try { findings = z.array(findingSchema).parse(JSON.parse(row.data.findings_json)); } catch { return null; }
  // Signals only ever raise a score: an unreadable column reads as none rather than hiding the whole review.
  let signals: AiRiskSignal[] = [];
  try { signals = row.data.signals_json ? z.array(signalSchema).parse(JSON.parse(row.data.signals_json)) : []; } catch { signals = []; }
  const r = row.data;
  return {
    repository: r.repository, pr: r.pull_request_number, headSha: r.head_sha, status: r.status, reason: r.reason, verdict: r.verdict,
    summary: r.summary, risk: r.risk, riskReason: r.risk_reason, findings, signals, provider: r.provider, model: r.model, tier: r.tier,
    promptTokens: r.prompt_tokens, completionTokens: r.completion_tokens, createdAt: r.created_at, updatedAt: r.updated_at
  };
}

/** The start of `now`'s UTC day, as stored timestamps compare. */
export function aiReviewDayStart(now: number): string {
  const day = new Date(now);
  return new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate())).toISOString();
}

export type AiReviewStore = ReturnType<typeof createAiReviewStore>;

/** A claim older than this is stale: its holder outlived the review's own time limit and the publishes around it. */
export const AI_REVIEW_CLAIM_STALE_MS = 5 * 60_000;
const CLAIM_RETENTION_MS = 24 * 60 * 60_000;

export function createAiReviewStore(store: SuiteRegistryStore, now: () => number = Date.now) {
  const where = "repository=? AND pull_request_number=? AND head_sha=?";
  const iso = (offsetMs = 0) => new Date(now() - offsetMs).toISOString();
  return {
    /**
     * Claims the head's review for this caller (migration 0060): false while another caller holds a claim
     * that is not yet stale, so a duplicate delivery never runs a second model call beside the first.
     */
    async claim(repository: string, pr: number, headSha: string, staleMs = AI_REVIEW_CLAIM_STALE_MS): Promise<boolean> {
      const token = crypto.randomUUID(), key = [repository.toLowerCase(), pr, headSha];
      await store.batch([
        { sql: "DELETE FROM ai_review_claims WHERE claimed_at<?", values: [iso(CLAIM_RETENTION_MS)] },
        { sql: `INSERT INTO ai_review_claims (repository,pull_request_number,head_sha,claim,claimed_at) VALUES (?,?,?,?,?)
          ON CONFLICT (repository,pull_request_number,head_sha) DO UPDATE SET claim=excluded.claim,claimed_at=excluded.claimed_at WHERE ai_review_claims.claimed_at<?`,
        values: [...key, token, iso(), iso(staleMs)] }
      ]);
      const [row] = await store.all(`SELECT claim FROM ai_review_claims WHERE ${where}`, key);
      return row?.claim === token;
    },
    /** Gives the head's claim up, e.g. after a failed review, so its retry can take it at once. */
    async release(repository: string, pr: number, headSha: string): Promise<void> {
      await store.batch([{ sql: `DELETE FROM ai_review_claims WHERE ${where}`, values: [repository.toLowerCase(), pr, headSha] }]);
    },
    async read(repository: string, pr: number, headSha: string): Promise<AiReviewRecord | null> {
      return parseRow((await store.all(`SELECT * FROM ai_reviews WHERE ${where}`, [repository.toLowerCase(), pr, headSha]))[0]);
    },
    /** Records a head's outcome, replacing an earlier one for the same head (e.g. a retry after `failed`). */
    async record(repository: string, pr: number, headSha: string, result: AiReviewResult): Promise<void> {
      if (!sha.safeParse(headSha).success) throw new Error("ai review: head SHA must be 40 lowercase hex characters");
      const time = new Date(now()).toISOString();
      const reviewed = result.status === "reviewed" ? result : null;
      const called = result.status === "not_reviewed" ? null : result;
      const usage = reviewed?.usage ?? (result.status === "failed" ? result.usage : null);
      await store.batch([{
        sql: `INSERT INTO ai_reviews (repository,pull_request_number,head_sha,status,reason,verdict,summary,risk,risk_reason,findings_json,signals_json,provider,model,tier,prompt_tokens,completion_tokens,created_at,updated_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
          ON CONFLICT (repository,pull_request_number,head_sha) DO UPDATE SET status=excluded.status,reason=excluded.reason,verdict=excluded.verdict,
            summary=excluded.summary,risk=excluded.risk,risk_reason=excluded.risk_reason,findings_json=excluded.findings_json,signals_json=excluded.signals_json,provider=excluded.provider,model=excluded.model,tier=excluded.tier,
            prompt_tokens=excluded.prompt_tokens,completion_tokens=excluded.completion_tokens,created_at=excluded.created_at,updated_at=excluded.updated_at`,
        values: [
          repository.toLowerCase(), pr, headSha, result.status, result.status === "reviewed" ? null : result.reason,
          reviewed?.verdict ?? null, reviewed?.summary ?? null, reviewed?.risk ?? null, reviewed?.riskReason ?? null, JSON.stringify(reviewed?.findings ?? []), reviewed ? JSON.stringify(reviewed.signals) : null,
          called?.provider ?? null, called?.model ?? null, called?.tier ?? null,
          usage?.promptTokens ?? null, usage?.completionTokens ?? null, time, time
        ]
      }]);
    },
    /**
     * Model reviews this tenant ran today (UTC): every reviewed or failed row, since either called a provider.
     * A re-record moves a row to today, so a retried head counts once, on the day of its last attempt.
     */
    async countToday(): Promise<number> {
      const [row] = await store.all("SELECT COUNT(*) AS count FROM ai_reviews WHERE created_at>=? AND status IN ('reviewed','failed')", [aiReviewDayStart(now())]);
      return Number(row?.count ?? 0);
    }
  };
}
