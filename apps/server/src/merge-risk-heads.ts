import { z } from "zod";
import { mergeRiskOperationSchema, type MergeRiskCheckOperation } from "./merge-risk-github.js";
import { AUTO_MERGE_PERMISSION_MISSING, type MergeRiskAutoMergeOutcome } from "./merge-risk-marker.js";
import type { SuiteRegistryStore } from "./suite-registry-store.js";

// Durable per-head state for "Bugspray / merge risk" (migration 0057). The check is computed once, when
// the registered suites settle; this row is what lets a later event revisit that one decision without
// re-running the suites:
//   - coverage: the score read the head's CI as still running, and a workflow run for the head completed;
//   - override: enforce mode failed only the threshold gate, and a human may approve the head later;
//   - merge retry: enforce mode tried to merge and failed for a reason a later attempt can clear.
// Each is bounded here, and none bypasses the broker: every merge still goes through its re-verification.

export type MergeRiskCompletedCheck = Extract<MergeRiskCheckOperation, { state: "completed" }>;

/** A failed merge is retried no more often than this, */
export const MERGE_RISK_RETRY_INTERVAL_MS = 30 * 60_000;
/** a threshold-failed head's override is re-read no more often than this, */
export const MERGE_RISK_OVERRIDE_POLL_MS = 10 * 60_000;
/** and neither goes on for longer than this after the score, or the first retryable failure. */
export const MERGE_RISK_REEVALUATE_WINDOW_MS = 24 * 60 * 60_000;
/** Rows nothing will revisit any more are pruned after this. */
export const MERGE_RISK_HEAD_RETENTION_MS = 7 * 24 * 60 * 60_000;
/** Heads one sweep revisits; each runs under the merge-risk time budget, one after another. */
export const MERGE_RISK_SWEEP_HEADS = 3;
/** A stranded head is finished only once its suites row has been settled this long (the normal publish follows within seconds), */
export const MERGE_RISK_STRANDED_GRACE_MS = 10 * 60_000;
/** and only within this long of settling: older heads are left as they are. */
export const MERGE_RISK_STRANDED_WINDOW_MS = 24 * 60 * 60_000;

/**
 * Merge failures a later attempt can clear: the App was not yet granted Contents: write, GitHub had not
 * yet computed a clean mergeable state, or GitHub/the broker failed transiently. Every other refusal (the
 * head moved, the check is not eligible, the base branch has no required checks) is final for the head.
 */
export function retryableAutoMergeFailure(code: string | undefined): boolean {
  if (!code) return false;
  return code === AUTO_MERGE_PERMISSION_MISSING || code === "auto_merge_not_mergeable" || code === "provider_timeout" || code === "unexpected_error"
    || /_http_(?:429|5\d\d)$/.test(code) || /_rate_limited$/.test(code);
}

const sha = z.string().regex(/^[a-f0-9]{40}$/);
const rowSchema = z.object({
  pull_request_number: z.coerce.number().int().positive(), candidate_commit: sha,
  suites: z.enum(["passed", "failed"]), mode: z.enum(["shadow", "enforce"]),
  coverage: z.string().nullable(), coverage_rescored_at: z.string().nullable(), failed_gate: z.string().nullable(),
  auto_merge_status: z.string().nullable(), auto_merge_code: z.string().nullable(), merge_failed_since: z.string().nullable(),
  attempted_at: z.string(), claim: z.string().nullable(), check_json: z.string(), scored_at: z.string()
});
export type MergeRiskHead = Omit<z.infer<typeof rowSchema>, "check_json"> & { check: MergeRiskCompletedCheck };

function parseRow(raw: Record<string, unknown> | undefined): MergeRiskHead | null {
  if (!raw) return null;
  const row = rowSchema.safeParse(raw);
  if (!row.success) return null;
  // The stored check is re-published as is, so it must still satisfy the broker's strict schema.
  let check: unknown;
  try { check = mergeRiskOperationSchema.parse(JSON.parse(row.data.check_json)); } catch { return null; }
  const completed = check as MergeRiskCheckOperation;
  if (completed.kind !== "merge-risk-check" || completed.state !== "completed" || completed.pr !== row.data.pull_request_number || completed.candidate !== row.data.candidate_commit) return null;
  const { check_json: _, ...rest } = row.data;
  return { ...rest, check: completed };
}

export type MergeRiskHeads = ReturnType<typeof createMergeRiskHeads>;

export function createMergeRiskHeads(store: SuiteRegistryStore, repositoryName: string, now: () => number = Date.now) {
  const repository = repositoryName.toLowerCase();
  const where = "repository=? AND pull_request_number=? AND candidate_commit=?";
  const iso = (offsetMs = 0) => new Date(now() - offsetMs).toISOString();

  async function read(pr: number, candidate: string) {
    return parseRow((await store.all(`SELECT * FROM merge_risk_heads WHERE ${where}`, [repository, pr, candidate]))[0]);
  }
  /** Claims the head for this caller; false when another caller holds it or it is not due. */
  async function claimed(pr: number, candidate: string, token: string) {
    return (await read(pr, candidate))?.claim === token;
  }

  return {
    read,
    /**
     * Records the completed decision for a head: `check` as published before any merge outcome, and the
     * outcome when a merge was attempted. The score time and a coverage re-score claim are kept.
     */
    async record(check: MergeRiskCompletedCheck, outcome?: MergeRiskAutoMergeOutcome) {
      const time = iso();
      const { autoMerge: _, ...decision } = check;
      const failedSince = outcome?.status === "failed" && retryableAutoMergeFailure(outcome.code) ? time : null;
      await store.batch([{ sql: `INSERT INTO merge_risk_heads (repository,pull_request_number,candidate_commit,suites,mode,coverage,failed_gate,auto_merge_status,auto_merge_code,merge_failed_since,attempted_at,check_json,scored_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT (repository,pull_request_number,candidate_commit) DO UPDATE SET suites=excluded.suites,mode=excluded.mode,coverage=excluded.coverage,failed_gate=excluded.failed_gate,
          auto_merge_status=excluded.auto_merge_status,auto_merge_code=excluded.auto_merge_code,
          merge_failed_since=CASE WHEN excluded.merge_failed_since IS NULL THEN NULL ELSE COALESCE(merge_risk_heads.merge_failed_since,excluded.merge_failed_since) END,
          attempted_at=excluded.attempted_at,check_json=excluded.check_json,updated_at=excluded.updated_at`,
        values: [repository, check.pr, check.candidate, check.suites, check.mode, check.tests?.coverage.status ?? null, check.eligibility.failedGate,
          outcome?.status ?? null, outcome?.code ?? null, failedSince, time, JSON.stringify(decision), time, time] }]);
    },
    /** A new suites pass for the head reopens its check: nothing about the old decision may be revisited. */
    async forget(pr: number, candidate: string) {
      await store.batch([{ sql: `DELETE FROM merge_risk_heads WHERE ${where}`, values: [repository, pr, candidate] }]);
    },
    /** The one coverage re-score for a head whose score read CI as still running. */
    async claimCoverage(pr: number, candidate: string) {
      const token = crypto.randomUUID();
      await store.batch([{ sql: `UPDATE merge_risk_heads SET coverage_rescored_at=?,claim=? WHERE ${where} AND coverage='pending' AND coverage_rescored_at IS NULL`,
        values: [iso(), token, repository, pr, candidate] }]);
      return claimed(pr, candidate, token);
    },
    /** Claims a due sweep action: an override read or a merge retry, no more often than `intervalMs`. */
    async claimSweep(pr: number, candidate: string, intervalMs: number) {
      const token = crypto.randomUUID();
      await store.batch([{ sql: `UPDATE merge_risk_heads SET attempted_at=?,claim=? WHERE ${where} AND attempted_at<=?`,
        values: [iso(), token, repository, pr, candidate, iso(intervalMs)] }]);
      return claimed(pr, candidate, token);
    },
    /**
     * Enforce-mode heads due a sweep action, oldest attempt first: a threshold failure an override could
     * still lift, or a retryable merge failure, each inside its window.
     */
    async due(limit = MERGE_RISK_SWEEP_HEADS) {
      const window = iso(MERGE_RISK_REEVALUATE_WINDOW_MS);
      const rows = await store.all(`SELECT * FROM merge_risk_heads WHERE repository=? AND mode='enforce' AND (
          (failed_gate='threshold' AND scored_at>=? AND attempted_at<=?)
          OR (merge_failed_since IS NOT NULL AND merge_failed_since>=? AND attempted_at<=?)
        ) ORDER BY attempted_at LIMIT ?`, [repository, window, iso(MERGE_RISK_OVERRIDE_POLL_MS), window, iso(MERGE_RISK_RETRY_INTERVAL_MS), limit]);
      return rows.map(parseRow).filter(row => row !== null);
    },
    async prune() {
      await store.batch([
        { sql: "DELETE FROM merge_risk_heads WHERE repository=? AND updated_at<?", values: [repository, iso(MERGE_RISK_HEAD_RETENTION_MS)] },
        { sql: "DELETE FROM merge_risk_finalized WHERE repository=? AND finalized_at<?", values: [repository, iso(MERGE_RISK_HEAD_RETENTION_MS)] }
      ]);
    },
    /**
     * Heads of this repository whose registered-suites work settled between `since` and `until` with no
     * recorded merge-risk decision and no earlier finalize attempt (migration 0070). A head with several
     * suites rows (one per product or policy) counts only once every row has settled, and takes its best
     * state: passed over failed or blocked over superseded.
     */
    async stranded(since: string, until: string): Promise<{ pull_request_number: number; candidate_commit: string; state: "passed" | "failed" | "blocked" | "superseded" }[]> {
      const rows = await store.all(`SELECT w.pull_request_number, w.candidate_commit,
          MAX(CASE w.state WHEN 'passed' THEN 3 WHEN 'failed' THEN 2 WHEN 'blocked' THEN 2 WHEN 'superseded' THEN 1 ELSE 0 END) AS rank,
          MAX(CASE WHEN w.state='blocked' THEN 1 ELSE 0 END) AS blocked,
          MIN(CASE WHEN w.state IN ('passed','failed','blocked','superseded') THEN 1 ELSE 0 END) AS settled,
          MAX(w.updated_at) AS settled_at
        FROM automatic_pr_work w
        WHERE lower(w.repository)=?
          AND NOT EXISTS (SELECT 1 FROM merge_risk_heads h WHERE h.repository=? AND h.pull_request_number=w.pull_request_number AND h.candidate_commit=w.candidate_commit)
          AND NOT EXISTS (SELECT 1 FROM merge_risk_finalized f WHERE f.repository=? AND f.pull_request_number=w.pull_request_number AND f.candidate_commit=w.candidate_commit)
        GROUP BY w.pull_request_number, w.candidate_commit
        HAVING settled=1 AND settled_at>=? AND settled_at<=?
        ORDER BY settled_at DESC LIMIT ?`, [repository, repository, repository, since, until, MERGE_RISK_SWEEP_HEADS]);
      return rows.flatMap(row => {
        const pr = Number(row.pull_request_number), candidate = String(row.candidate_commit), rank = Number(row.rank);
        if (!Number.isInteger(pr) || pr <= 0 || !sha.safeParse(candidate).success || rank < 1) return [];
        const state = rank === 3 ? "passed" : rank === 2 ? (Number(row.blocked) === 1 ? "blocked" : "failed") : "superseded";
        return [{ pull_request_number: pr, candidate_commit: candidate, state } as const];
      });
    },
    /** Claims the head's one finalize attempt: false when an earlier sweep already tried it. */
    async claimFinalize(pr: number, candidate: string, outcome: "scored_passed" | "scored_failed" | "suites_did_not_settle"): Promise<boolean> {
      const time = iso();
      await store.batch([{ sql: `INSERT INTO merge_risk_finalized (repository,pull_request_number,candidate_commit,outcome,finalized_at) VALUES (?,?,?,?,?)
        ON CONFLICT (repository,pull_request_number,candidate_commit) DO NOTHING`, values: [repository, pr, candidate, outcome, time] }]);
      const [row] = await store.all("SELECT finalized_at FROM merge_risk_finalized WHERE repository=? AND pull_request_number=? AND candidate_commit=?", [repository, pr, candidate]);
      return row?.finalized_at === time;
    }
  };
}

// A completed workflow run, as GitHub delivers it. Only what the coverage wake needs is read.
const coverageRunSchema = z.object({ repository: z.object({ id: z.number().int().positive(), full_name: z.string().max(200) }),
  workflow_run: z.object({ event: z.string(), head_sha: sha, head_repository: z.object({ id: z.number().int().positive() }).nullable(),
    pull_requests: z.array(z.object({ number: z.number().int().positive(), head: z.object({ sha: z.string() }) })).max(100) }) });

/**
 * The heads a completed workflow run should re-score: any pull_request run of the repository itself (the
 * run that uploads coverage is the PR's own CI, not the suites workflow), for a pull request whose head is
 * the run's head and whose score is still waiting on coverage. One indexed read; every other run is skipped.
 */
export async function mergeRiskCoverageWakes(store: SuiteRegistryStore, raw: unknown): Promise<{ repositoryId: number; pr: number; candidate: string }[]> {
  const parsed = coverageRunSchema.safeParse(raw); if (!parsed.success) return [];
  const { repository, workflow_run: run } = parsed.data;
  if (run.event !== "pull_request" || run.head_repository?.id !== repository.id) return [];
  const prs = [...new Set(run.pull_requests.filter(pr => pr.head.sha === run.head_sha).map(pr => pr.number))].slice(0, 10);
  if (!prs.length) return [];
  const rows = await store.all(`SELECT pull_request_number FROM merge_risk_heads WHERE repository=? AND candidate_commit=? AND coverage='pending' AND coverage_rescored_at IS NULL AND pull_request_number IN (${prs.map(() => "?").join(",")})`,
    [repository.full_name.toLowerCase(), run.head_sha, ...prs]);
  return rows.map(row => ({ repositoryId: repository.id, pr: Number(row.pull_request_number), candidate: run.head_sha }));
}
