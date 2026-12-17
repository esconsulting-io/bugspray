import type { SuitePreflight } from "./registered-preflight.js";
import { AutomaticPrEvidenceError, failureCode, type AutomaticPrCheckDetail, type AutomaticPrFailure, isTransientFailure, isFailureCode } from "./automatic-pr-evidence.js";
import { automaticPolicyReady, automaticPrActions, automaticPrPolicySchema, automaticPrSnapshotSchema, type AutomaticPrPolicy } from "../../shared/automatic-pr.js";
import type { SuiteCiEnvironment, SuiteCiRequest } from "../../shared/suite-ci.js";
import type { SuiteCiDeliveryPolicy } from "../../shared/suite-ci-delivery.js";
import type { SuitePlan } from "../../shared/suite-planning.js";
import type { RegistryBinding, SuiteInventory } from "../../shared/suite-registry.js";
import type { SuiteRegistryStore } from "./suite-registry-store.js";
import { changedPaths, PLANNER_FALLBACK_BLOCKERS, planningDigest } from "./suite-planning.js";
import { matchesSelectionPath } from "../../shared/suite-planning.js";
import { createSuitePlanStore } from "./suite-plan-store.js";
import { NO_RUNTIME_CHANGE, noSuitesPlannerDetail, plannerDetail, receiptSuites } from "./suite-check-output.js";
import { createSuiteCiDelivery, type SuiteCiTransport } from "./suite-ci-delivery.js";
import { suiteCiRequestId, type SuiteCiCurrent } from "./suite-ci.js";
import type { GitHubWebhookEvent } from "./github-webhook.js";

export type AutomaticPrProviders = {
  installationId: number;
  /** Scopes one advance: identical evidence reads inside it are shared, never across passes. */
  pass?<T>(evaluate: () => Promise<T>): Promise<T>;
  workflowPr?(runId: number, run?: unknown): Promise<number | null>;
  readSelection?(pr: number): Promise<{ commentId: number | null; backend: unknown }>;
  /** pull_request actions this provider can be woken by; defaults to the standing-policy actions. */
  triggerActions?: readonly string[];
  planningBlockers?(pr: number, candidate: string): string[];
  listOpenPrs?(page: number): Promise<unknown[]>;
  /** Runs at the end of every full sweep, after the suites work. Best-effort: it never changes the sweep's result. */
  afterSweep?(): Promise<void>;
  executionState?(request: SuiteCiRequest): Promise<{ state: "pending" | "completed"; failed: boolean }>;
  /** Whether evidence from a run at runner revision `from` still stands at `to`. Absent: only the same revision does. */
  runnerCompatible?(from: string, to: string): Promise<boolean>;
  /** Ends superseded work on GitHub: neutral check (not for runner_changed) and the request's run cancelled. Best-effort. */
  retire?(pr: number, candidate: string, policyDigest: string, cause: RetireCause, request?: SuiteCiRequest): Promise<void>;
  /** Schedules a targeted pass for the PR soon. Absent: the next sweep or wake picks it up. */
  wake?(pr: number): Promise<void>;
  publish(pr: number, candidate: string, policyDigest: string, state: "pending" | "passed" | "failed", request?: SuiteCiRequest, reason?: AutomaticPrFailure, detail?: AutomaticPrCheckDetail, preflight?: SuitePreflight): Promise<void>;
  readPolicy(): Promise<{ policy: unknown; runnerCommit: string }>;
  readPr(pr: number): Promise<unknown>;
  plan(pr: number, candidate: string, allowModel: boolean): Promise<SuitePlan | null>;
  isCurrent(plan: SuitePlan, pr: number): Promise<boolean>;
  readInventory(binding: RegistryBinding): Promise<SuiteInventory>;
  preview(pr: number, candidate: string, runnerCommit: string, requireRemaining?: boolean): Promise<{ environment: SuiteCiEnvironment; policy: SuiteCiDeliveryPolicy; authorization: { policyId: string; policyDigest: string } } | null>;
  attest(request: SuiteCiRequest, signal: AbortSignal): Promise<unknown>;
  transport: SuiteCiTransport;
};
type RetireCause = "pr_closed" | "head_moved" | "not_eligible" | "runner_changed";
export const AUTOMATIC_CI_EVIDENCE_TIMEOUT_MS = 60 * 60 * 1000;
// A plan or qualified preview that never arrives must not leave the check in progress forever.
export const AUTOMATIC_WAIT_TIMEOUT_MS = 60 * 60 * 1000;
// Settled checks (failed/blocked) are re-verified by the sweep only this often. Their recovery events
// (a new preview, a selection, a run completion) wake them directly; re-verifying every settled row
// on every tick spent the GitHub installation's rate limit and starved PRs that were ready to dispatch.
export const AUTOMATIC_SETTLED_RETRY_MS = 30 * 60 * 1000;
// Rows the sweep advances at once. Each advance is a chain of GitHub reads, so serial passes took minutes.
const SWEEP_CONCURRENCY = 4;
// Rows one sweep advances. Ten left a busy evening's 20-30 in-flight PRs waiting several 5-minute ticks; collecting
// rows (a run may have finished) go first, and a collecting pass is now a few reads (see the fast path in evaluate).
const SWEEP_ROWS = 20;
const RETIRE_BACKLOG_ROWS = 5, RETIRE_BACKLOG_MS = 30 * 24 * 3600_000, RETIRED = "retired";
const IN_FLIGHT = ["waiting_plan", "waiting_preview", "dispatching", "collecting"];
const eligible = (pr: ReturnType<typeof automaticPrSnapshotSchema.parse>, p: AutomaticPrPolicy) => pr.state === "open" && !pr.draft && pr.base.ref === p.baseBranch && pr.base.repo.id === p.repositoryId && pr.head.repo?.id === p.repositoryId &&
  (p.schemaVersion !== 3 || !p.requiredLabels.length || p.requiredLabels.some(l => pr.labels?.some(v => v.name.toLowerCase() === l.toLowerCase())));
// A registered-suites policy sets its own deadlines; the standing pilot keeps the fixed hour.
const waitTimeoutMs = (p: AutomaticPrPolicy) => p.schemaVersion === 3 ? p.timeouts.waitMinutes * 60000 : AUTOMATIC_WAIT_TIMEOUT_MS;
const evidenceTimeoutMs = (p: AutomaticPrPolicy) => p.schemaVersion === 3 ? p.timeouts.evidenceMinutes * 60000 : AUTOMATIC_CI_EVIDENCE_TIMEOUT_MS;
const RUNNER_MOVED = "standing_runner_main_changed";
// Catalog context the planner could not read in full: a manifest that maps more workflows than the bounded
// catalog read allows (suite-planning-catalog.ts), or references it could not resolve. The planner broadens on
// these (broaden:catalog_gaps). Once the plan runs every trusted fallback suite, the missing context cannot
// narrow what executes, so it must not block dispatch. Archived references and an unreachable catalog still do.
const catalogContextBlockers = new Set(["catalog_budget_exhausted", "catalog_reference_unavailable", "catalog_reference_budget_exhausted"]);
const runsTrustedFallback = (plan: SuitePlan) =>
  plan.fallback && plan.policy.fallbackSuiteIds.every(id => plan.selectedSuites.some(s => s.suiteId === id));
// A change needs no registered suite when the reviewed standing policy lists every changed path as non-runtime,
// model_final narrowing found nothing that stops it, and the model itself asked for no suite.
// The broker re-verifies the PR's files from GitHub before it publishes the pass.
function nonRuntimeChange(p: { policy: AutomaticPrPolicy }, plan: SuitePlan) {
  const paths = "nonRuntimePaths" in p.policy ? p.policy.nonRuntimePaths ?? [] : [];
  const n = plan.narrowing;
  return paths.length > 0 && n?.mode === "model_final" && !n.notApplied.length && plan.input.changes.length > 0
    && !plan.selectedSuites.some(s => s.reasons.some(r => r.source === "planner"))
    && changedPaths(plan.input.changes).every(path => paths.some(pattern => matchesSelectionPath(path, pattern)));
}
/**
 * Whether the planner model's answer can change what runs or what passes. Under a registered-suites policy every
 * observation suite is dispatched (`suiteIds`) and must pass (`requireFullPass`), and the policy has no
 * non-runtime shortcut, so a model call only delayed dispatch (18-100 s, plus two identity re-reads): it plans
 * deterministically instead. The Syncly standing policies still gate on the selected suites and on model_final
 * non-runtime changes, so they keep the model.
 */
export const plannerModelCanChangeOutcome = (policy: AutomaticPrPolicy) => policy.schemaVersion !== 3;
/** One structured line per latency milestone, read from Workers Logs: what the dispatch and settle waited on. */
function logTiming(event: "dispatched" | "settled", fields: Record<string, unknown>) {
  console.log("Automatic PR timing", { event, ...fields });
}
// How long a targeted wake keeps re-trying a plan that is not ready before leaving it to the sweep.
const PLAN_RETRY_MS = 3 * 60_000;
const sinceMs = (time: unknown, now: number) => typeof time === "string" && Number.isFinite(Date.parse(time)) ? now - Date.parse(time) : null;
const retryablePlanBlockers = new Set(["stale_candidate_input_inventory_or_policy", "current_identity_unavailable"]);
class AutomaticPlanRejected extends Error {
  readonly blockers: string[];
  readonly retryable: boolean;
  constructor(blockers: string[]) {
    super("automatic_plan_blocked");
    // Judge the complete set before bounding diagnostics. A permanent blocker
    // must never become retryable merely because it fell outside the display limit.
    this.retryable = blockers.length > 0 && blockers.every(code => retryablePlanBlockers.has(code));
    this.blockers = [...new Set(blockers.map(code => isFailureCode(code) ? code : "invalid_plan_blocker"))].slice(0, 20);
  }
}

/** Durable join only: existing immutable plan store and CI ledger remain authoritative. */
export function createAutomaticPrFlow(store: SuiteRegistryStore, providers: AutomaticPrProviders, now = Date.now) {
  async function policy() {
    const value = await providers.readPolicy();
    const p = automaticPrPolicySchema.parse(value.policy);
    if (!/^[a-f0-9]{40}$/.test(value.runnerCommit)) throw new Error("automatic_runner_revision_invalid");
    if (!automaticPolicyReady(p, now())) return null;
    return { policy: p, runnerCommit: value.runnerCommit, digest: await planningDigest(p) };
  }
  type Policy = NonNullable<Awaited<ReturnType<typeof policy>>>;
  const key = (p: Policy, pr: number, candidate: string) => [p.policy.scope.workspaceId, p.policy.scope.repository, p.policy.scope.productId, pr, candidate, p.digest];
  const where = "workspace_id=? AND repository=? AND product_id=? AND pull_request_number=? AND candidate_commit=? AND policy_digest=?";
  async function read(p: Policy, pr: number, candidate: string) { return (await store.all(`SELECT * FROM automatic_pr_work WHERE ${where}`, key(p, pr, candidate)))[0]; }
  // waiting_since starts with a wait and survives later passes; blocked keeps it so a still-missing
  // plan/preview stays timed out, any other state clears it, and restart begins a fresh wait.
  async function update(p: Policy, pr: number, candidate: string, token: string, state: string, reason: string | null = null, restart = false) {
    const time = new Date(now()).toISOString();
    await store.batch([{ sql: `UPDATE automatic_pr_work SET state=?,reason=?,updated_at=?,waiting_since=CASE WHEN ?=1 THEN ? WHEN ? IN ('waiting_plan','waiting_preview') THEN COALESCE(waiting_since,?) WHEN ?='blocked' THEN waiting_since ELSE NULL END WHERE ${where} AND lease_token=?`,
      values: [state, reason, time, restart ? 1 : 0, time, state, time, state, ...key(p, pr, candidate), token] }]);
  }
  async function evidenceExpired(p: Policy, row: Record<string, unknown>) {
    const stored = (await store.all("SELECT created_at FROM suite_ci_deliveries WHERE workspace_id=? AND repository=? AND product_id=? AND request_id=?", [p.policy.scope.workspaceId, p.policy.scope.repository, p.policy.scope.productId, String(row.request_id)]))[0];
    return now() - Date.parse(String(stored?.created_at ?? row.updated_at)) >= evidenceTimeoutMs(p.policy);
  }
  const waitedOut = (p: Policy, row: Record<string, unknown>) => typeof row.waiting_since === "string" && now() - Date.parse(row.waiting_since) >= waitTimeoutMs(p.policy);
  async function enqueue(p: Policy, pr: number, candidate: string, pending = false) {
    const time = new Date(now()).toISOString();
    await store.batch([{sql:`INSERT INTO automatic_pr_work (workspace_id,repository,product_id,pull_request_number,candidate_commit,policy_digest,created_at,updated_at,waiting_since) VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT DO UPDATE SET state=CASE WHEN ?=1 THEN 'waiting_preview' ELSE 'waiting_plan' END,updated_at=excluded.updated_at,waiting_since=excluded.waiting_since WHERE ?=1 OR automatic_pr_work.state='superseded'`,values:[...key(p,pr,candidate),time,time,time,pending?1:0,pending?1:0]}]);
  }
  /** Why this head is no longer the PR's work, or null while it still is. */
  async function standing(p: Policy, pr: number, candidate: string): Promise<Exclude<RetireCause, "runner_changed"> | null> {
    const latest = automaticPrSnapshotSchema.parse(await providers.readPr(pr));
    if (latest.number !== pr) return "not_eligible";
    if (latest.state !== "open") return "pr_closed";
    if (latest.head.sha !== candidate) return "head_moved";
    return eligible(latest, p.policy) ? null : "not_eligible";
  }
  async function current(p: Policy, pr: number, candidate: string) { return await standing(p, pr, candidate) === null; }
  const compatible = async (from: string, to: string) => from === to || (providers.runnerCompatible ? await providers.runnerCompatible(from, to) : false);
  async function storedRequest(p: Policy, requestId: string) {
    const row = (await store.all("SELECT request_json,delivery_status FROM suite_ci_deliveries WHERE workspace_id=? AND repository=? AND product_id=? AND request_id=?", [p.policy.scope.workspaceId, p.policy.scope.repository, p.policy.scope.productId, requestId]))[0];
    return row ? { request: JSON.parse(String(row.request_json)) as SuiteCiRequest, status: String(row.delivery_status) } : null;
  }
  // A superseded check used to stay "in progress" forever and its run kept going. End both on GitHub; a failure
  // here is logged and never blocks the state change (the sweep does not revisit superseded work).
  async function retireWork(p: Policy, pr: number, candidate: string, cause: RetireCause, requestId: unknown) {
    if (!providers.retire) return false;
    try {
      const stored = typeof requestId === "string" && requestId ? await storedRequest(p, requestId) : null;
      await providers.retire(pr, candidate, p.digest, cause, stored?.request);
      return true;
    } catch (error) { console.warn("Automatic PR retire unavailable", { pr, candidate, cause, kind: failureCode(error) }); return false; }
  }
  // Superseded before retiring existed (or while GitHub was unavailable): their checks may still be in progress.
  // A few per sweep are retired and marked, so each is revisited once; recent rows are left to their own pass.
  async function retireBacklog(p: Policy) {
    if (!providers.retire) return;
    const s = p.policy.scope, since = new Date(now() - RETIRE_BACKLOG_MS).toISOString(), settled = new Date(now() - 2 * 60_000).toISOString();
    const rows = await store.all(`SELECT pull_request_number,candidate_commit,request_id FROM automatic_pr_work WHERE workspace_id=? AND repository=? AND product_id=? AND policy_digest=? AND state='superseded' AND COALESCE(reason,'')<>'${RETIRED}' AND updated_at>? AND updated_at<? ORDER BY updated_at DESC LIMIT ${RETIRE_BACKLOG_ROWS}`, [s.workspaceId, s.repository, s.productId, p.digest, since, settled]);
    for (const row of rows) {
      const pr = Number(row.pull_request_number), candidate = String(row.candidate_commit);
      const cause = await standing(p, pr, candidate).catch(() => undefined);
      if (cause === undefined || (cause && !await retireWork(p, pr, candidate, cause, row.request_id))) continue;
      await store.batch([{ sql: `UPDATE automatic_pr_work SET reason='${RETIRED}' WHERE ${where} AND state='superseded'`, values: key(p, pr, candidate) }]);
    }
  }
  async function active(p: Policy, request: SuiteCiRequest) {
    // Policy, main and the PR are independent reads; they are judged in this order.
    const latest = current(p, request.pullRequestNumber, request.identity.candidate.headCommit); latest.catch(() => {});
    const fresh = await policy();
    if (!fresh || fresh.digest !== p.digest) return { status: "blocked" as const, blockers: ["standing_policy_disabled_expired_or_changed"] };
    if (!await compatible(request.trustedAdapterRevision, fresh.runnerCommit)) return { status: "superseded" as const, reason: RUNNER_MOVED };
    if (!await latest) return { status: "superseded" as const, reason: "candidate_or_eligibility_changed" };
    const selected = await read(p, request.pullRequestNumber, request.identity.candidate.headCommit);
    if (selected?.request_id !== request.requestId) return { status: "superseded" as const, reason: "selected_environment_changed" };
    const record = await createSuitePlanStore(store, p.policy.scope).read(request.planId, request.pullRequestNumber);
    if (!record || !await providers.isCurrent(record.plan, request.pullRequestNumber)) return { status: "blocked" as const, blockers: ["automatic_plan_not_current"] };
    const requiredSuiteIds = [...new Set([...record.plan.policy.smokeSuiteIds, ...record.plan.policy.dependencySuiteIds, ...(record.plan.fallback ? record.plan.policy.fallbackSuiteIds : []), ...record.plan.selectedSuites.filter(s => s.reasons.some(r => r.source === 'registered_change_match')).map(s => s.suiteId), ...p.policy.mandatorySuiteIds])];
    const value: SuiteCiCurrent = { requestId: request.requestId, planId: request.planId, identity: record.plan.identity, pullRequestNumber: request.pullRequestNumber,
      environment: request.environment, trustedAdapterRevision: p.runnerCommit, observationSuiteIds: p.policy.observationSuiteIds, requiredSuiteIds };
    return { status: "available" as const, current: value };
  }
  // A merge to the runner's main makes in-flight work stale, not failed. Its evidence can never pass
  // (every pass re-verifies main), and the next wake plans a new request against the new main.
  async function runnerMoved(p: Policy) {
    const fresh = await policy().catch(() => null);
    if (!fresh || fresh.digest !== p.digest || fresh.runnerCommit === p.runnerCommit) return false;
    // A merge that leaves the runner untouched keeps the work; an unreadable comparison defers rather than restarts.
    return !await compatible(p.runnerCommit, fresh.runnerCommit).catch(() => true);
  }
  // Only in-flight work restarts on a runner merge. A failed check stays failed (the next pass still
  // dispatches once a preview is ready), and a wait keeps its deadline, so merges cannot extend it.
  async function replan(p: Policy, pr: number, candidate: string, token: string) {
    const state = String((await read(p, pr, candidate))?.state);
    if (state === "blocked") return;
    if (state === "waiting_plan" || state === "waiting_preview") { await update(p, pr, candidate, token, state, RUNNER_MOVED); return; }
    await retireWork(p, pr, candidate, "runner_changed", (await read(p, pr, candidate))?.request_id);
    await providers.publish(pr, candidate, p.digest, "pending").catch(() => console.warn("Automatic PR check publication unavailable", { kind: "provider_unavailable" }));
    await update(p, pr, candidate, token, "waiting_preview", RUNNER_MOVED, true);
    await providers.wake?.(pr).catch(() => console.warn("Automatic PR wake unavailable", { pr, kind: "wake_unavailable" }));
  }
  async function timedOut(p: Policy, pr: number, candidate: string, token: string, missing: "plan" | "preview" | "selection") {
    const cause = "automatic_wait_timeout";
    console.warn("Automatic PR wait timed out", { pr, candidate, missing });
    await providers.publish(pr, candidate, p.digest, "failed", undefined, "current_evidence_unavailable_or_invalid", { cause, blockers: [`waiting_for_${missing}`] }).catch(() => console.warn("Automatic PR check publication unavailable", { kind: "provider_unavailable" }));
    await update(p, pr, candidate, token, "blocked", `current_evidence_unavailable_or_invalid:${cause}`);
  }
  function delivery(p: Policy, request: SuiteCiRequest) {
    return createSuiteCiDelivery({ scope: p.policy.scope, store, admission: p.policy.schemaVersion>=2 ? "standing-request/v2" : undefined, providerTiming: "composed-standing/v2", readCurrent: () => active(p, request), readInventory: providers.readInventory,
      readPolicy: async () => { const v = await providers.preview(request.pullRequestNumber, request.identity.candidate.headCommit, p.runnerCommit); if (!v) throw new Error("automatic_preview_unavailable"); return v.policy; },
      attest: providers.attest, transport: providers.transport, now });
  }
  /** Reads a dispatched request's run and result and settles the check: passed, failed, superseded or still collecting. */
  async function collectResult(p: Policy, pr: number, candidate: string, token: string, request: SuiteCiRequest, service: ReturnType<typeof delivery>, planner: ReturnType<typeof plannerDetail>) {
    // Read the run's state before its result. GitHub can list a run as completed between the two
    // reads; read the other way round, a result read a moment too early became a failed check.
    const t0 = now();
    const execution = providers.executionState ? await providers.executionState(request) : null;
    const t1 = now();
    const collected = await service.collect(request.requestId);
    const t2 = now();
    const stored = (await store.all("SELECT created_at FROM suite_ci_deliveries WHERE workspace_id=? AND repository=? AND product_id=? AND request_id=?", [p.policy.scope.workspaceId,p.policy.scope.repository,p.policy.scope.productId,request.requestId]))[0];
    const timedOut = Boolean(stored) && now()-Date.parse(String(stored.created_at)) >= evidenceTimeoutMs(p.policy);
    const keepCollecting = async () => { await update(p, pr, candidate, token, "collecting", null); return "collecting" as const; };
    // A run still in progress with no result yet has nothing to settle; the report's currency reads (each a full
    // prepare) would only spend the pass and could turn a slow read into a failed check.
    if (collected.status === "pending" && execution && !execution.failed && execution.state !== "completed" && !timedOut) return keepCollecting();
    const report = await service.report(pr);
    const t3 = now();
    const attempt = report.attempts.find(a => a.request.requestId === request.requestId);
    // The current-state read ran out of time: unknown, not stale. Retry on the next pass; the evidence timeout still bounds it.
    if (attempt?.status === "blocked" && attempt.blockers.length > 0 && attempt.blockers.every(b => b === "ci_current_state_unavailable") && !timedOut) return keepCollecting();
    const status = attempt?.status;
    const expired = status!=="passed" && timedOut;
    const evidenceFailure = execution?.failed || (execution?.state === "completed" && status !== "passed") || expired;
    const state = evidenceFailure ? "failed" : status === "passed" ? "passed" : status && ["failed", "blocked", "partial", "invalidated", "superseded"].includes(status) ? (status === "superseded" ? "superseded" : "failed") : "collecting";
    if ((state === "failed" || state === "superseded") && await runnerMoved(p)) { await replan(p, pr, candidate, token); return "deferred" as const; }
    if (state !== "collecting") logTiming("settled", { pr, candidate, state, requestId: request.requestId, runState: execution?.state ?? null, sinceDispatchMs: sinceMs(stored?.created_at, now()), executionMs: t1 - t0, collectMs: t2 - t1, reportMs: t3 - t2 });
    // A workflow whose tests failed also concludes "failure": a trusted result that reports failed suites is a
    // test failure, not a run Bugspray could not use.
    const testsFailed = status === "failed" && Boolean(attempt?.receipt?.suites.some(s => s.reportedStatus === "failed"));
    const statuses = attempt?.suites.map(s => ({ suiteId: s.suiteId, status: s.status }));
    const detail: AutomaticPrCheckDetail = { cause: testsFailed ? "attempt_failed" : execution?.failed ? "ci_run_failed_or_untrusted" : expired ? "ci_evidence_timeout" : collected.status === "pending" ? "ci_result_not_readable_after_run_completed" : `attempt_${status ?? "missing"}`,
      blockers: [...new Set([...(attempt?.blockers ?? []), ...(collected.status === "blocked" ? collected.blockers : [])])],
      suites: statuses && (attempt?.receipt ? receiptSuites(attempt.receipt, statuses) : statuses), planner,
      ...(attempt?.receipt?.artifactUrl ? { runUrl: attempt.receipt.artifactUrl } : {}), ...(attempt?.receipt?.jobUrl ? { jobUrl: attempt.receipt.jobUrl } : {}) };
    const passedDetail: AutomaticPrCheckDetail = { suites: detail.suites, planner, ...(detail.runUrl ? { runUrl: detail.runUrl } : {}), ...(detail.jobUrl ? { jobUrl: detail.jobUrl } : {}) };
    if (state === "passed" || state === "failed") await providers.publish(pr, candidate, p.digest, state, request, state === "failed" ? "ci_failed_or_missing_evidence" : undefined, state === "failed" ? detail : passedDetail);
    if (state === "superseded") { const moved = await standing(p, pr, candidate).catch(() => null); if (moved) await retireWork(p, pr, candidate, moved, request.requestId); }
    await update(p, pr, candidate, token, state, state === "failed" ? detail.cause : null);
    // Still running, or GitHub has not yet listed a finished run as completed: a wake that knows the run finished retries.
    return state === "collecting" ? "collecting" as const : undefined;
  }
  function advance(p: Policy, pr: number, candidate: string) {
    return providers.pass ? providers.pass(() => evaluate(p, pr, candidate)) : evaluate(p, pr, candidate);
  }
  async function evaluate(p: Policy, pr: number, candidate: string) {
    const token = crypto.randomUUID(), time = new Date(now()).toISOString();
    await store.batch([{ sql: `UPDATE automatic_pr_work SET lease_token=?,lease_expires_at=? WHERE ${where} AND state<>'superseded' AND (lease_expires_at IS NULL OR lease_expires_at<?)`, values: [token, new Date(now() + 600000).toISOString(), ...key(p, pr, candidate), time] }]);
    let row = await read(p, pr, candidate);
    if (!row || row.lease_token !== token) return "busy" as const;
    try {
      const moved = await standing(p, pr, candidate);
      if (moved) { await retireWork(p, pr, candidate, moved, row.request_id); await update(p, pr, candidate, token, "superseded", "candidate_or_eligibility_changed"); return; }
      // Keep running work across merges that leave the runner untouched: rebuilding the request at the new runner
      // revision would mint a new request ID and dispatch the suites again.
      if (row.request_id) {
        const stored = await storedRequest(p, String(row.request_id));
        const revision = stored?.request.trustedAdapterRevision;
        if (revision && revision !== p.runnerCommit && ["delivered", "delivery_unknown"].includes(stored.status) && await compatible(revision, p.runnerCommit)) p = { ...p, runnerCommit: revision };
      }
      // A dispatched run only needs its result. Re-planning, re-previewing and re-verifying the dispatch on every
      // wake made each collecting pass take minutes; the result reads below still re-verify PR, runner and run.
      if (row.state === "collecting" && row.request_id) {
        const stored = await storedRequest(p, String(row.request_id));
        const record = stored && ["delivered", "delivery_unknown"].includes(stored.status) && stored.request.trustedAdapterRevision === p.runnerCommit
          ? await createSuitePlanStore(store, p.policy.scope).read(stored.request.planId, pr) : null;
        if (stored && record) {
          const planner = plannerDetail(record.plan, [...p.policy.observationSuiteIds]);
          await providers.publish(pr, candidate, p.digest, "pending", stored.request, undefined, { planner });
          return (await collectResult(p, pr, candidate, token, stored.request, delivery(p, stored.request), planner)) ?? "done" as const;
        }
      }
      if (!row.request_id && !["passed","failed","blocked"].includes(String(row.state))) await providers.publish(pr, candidate, p.digest, "pending");
      // Run the readiness read and planning concurrently; neither can authorize dispatch alone.
      const started = now(), timing: { planMs?: number; previewMs?: number } = {};
      const previewTask = providers.preview(pr, candidate, p.runnerCommit, !row.request_id).finally(() => { timing.previewMs = now() - started; });
      const planningTask = (async () => {
        const plans = createSuitePlanStore(store, p.policy.scope);
        if (row.plan_id) {
          const stored=await plans.read(String(row.plan_id),pr);
          if (stored && await providers.isCurrent(stored.plan,pr)) return stored.plan;
        }
        const allowModel = !row.planning_claim && !row.plan_id && plannerModelCanChangeOutcome(p.policy);
        if (allowModel) await store.batch([{ sql: `UPDATE automatic_pr_work SET planning_claim=?,planning_started_at=? WHERE ${where} AND lease_token=? AND planning_claim IS NULL`, values: [token, time, ...key(p, pr, candidate), token] }]);
        // An interrupted model reservation is never sampled again: recover with deterministic fallback.
        const plan = await providers.plan(pr, candidate, allowModel);
        if (!plan) return null;
        if (plan.identity.candidate.headCommit !== candidate || await planningDigest(plan.identity.scope) !== await planningDigest(p.policy.scope)) throw new Error("automatic_plan_binding_invalid");
        const fallbackCoversCatalogGaps = runsTrustedFallback(plan);
        const blockers = plan.blockers.filter(code => !PLANNER_FALLBACK_BLOCKERS.has(code) && !(fallbackCoversCatalogGaps && catalogContextBlockers.has(code)));
        if (!p.policy.mandatorySuiteIds.every(id => plan.selectedSuites.some(s => s.suiteId === id))) blockers.push("automatic_plan_missing_mandatory_suites");
        if (await planningDigest([...plan.observationSuiteIds].sort()) !== await planningDigest([...p.policy.observationSuiteIds].sort())) blockers.push("automatic_plan_inventory_mismatch");
        if (blockers.length) throw new AutomaticPlanRejected(blockers);
        await plans.saveTrusted(pr, plan);
        await store.batch([{ sql: `UPDATE automatic_pr_work SET plan_id=? WHERE ${where} AND lease_token=?`, values: [plan.id, ...key(p, pr, candidate), token] }]);
        return plan;
      })().finally(() => { timing.planMs = now() - started; });
      const results = await Promise.allSettled([planningTask, previewTask]);
      const plan = results[0].status === "fulfilled" ? results[0].value : null;
      const preview = results[1].status === "fulfilled" ? results[1].value : null;
      if (!plan && providers.planningBlockers?.(pr,candidate).some(b=>/^inventory_(missing|invalid|not_imported)$/.test(b))) throw new AutomaticPrEvidenceError("candidate_inventory_missing_or_invalid");
      if (results[0].status === "rejected") throw results[0].reason;
      // A non-runtime change that model_final cleared needs no preview and no CI run.
      if (plan && nonRuntimeChange(p, plan)) {
        await providers.publish(pr, candidate, p.digest, "passed", undefined, undefined, { cause: NO_RUNTIME_CHANGE, planner: noSuitesPlannerDetail(plan, [...p.policy.observationSuiteIds]) });
        await update(p, pr, candidate, token, "passed", NO_RUNTIME_CHANGE);
        return;
      }
      const rejected=results.find(r=>r.status==="rejected");
      if (rejected?.status==="rejected") throw rejected.reason;
      if (!plan || !preview) {
        if (waitedOut(p, row)) { await timedOut(p, pr, candidate, token, plan ? "preview" : "plan"); return; }
        await update(p, pr, candidate, token, plan ? "waiting_preview" : "waiting_plan", "current_plan_and_preview_required");
        // A plan that is not ready yet (the PR's evidence or inventory unreadable moments after a push) is retried
        // by a targeted wake within seconds rather than at the next sweep, for the wait's first few minutes only:
        // a lasting blocker (a configuration gap) is left to the sweep. A preview has its own wake events.
        if (!plan) {
          const blockers = providers.planningBlockers?.(pr, candidate) ?? [];
          console.warn("Automatic PR planning not ready", { pr, candidate, blockers });
          if ((sinceMs(row.waiting_since, now()) ?? 0) < PLAN_RETRY_MS) return "deferred" as const;
        }
        return;
      }
      const movedBeforeDispatch = await standing(p, pr, candidate);
      if (movedBeforeDispatch) { await retireWork(p, pr, candidate, movedBeforeDispatch, row.request_id); await update(p, pr, candidate, token, "superseded"); return; }
      const authorization = preview.authorization;
      if (authorization.policyDigest !== p.digest || authorization.policyId !== p.policy.policyId) throw new Error("standing_authorization_changed");
      const body = { schemaVersion: 1 as const, planId: plan.id, identity: plan.identity, pullRequestNumber: pr,
        trustedAdapterRevision: p.runnerCommit, deliveryPolicyDigest: await planningDigest(preview.policy),
        attempt: 1, mode: "observation" as const, suiteIds: [...p.policy.observationSuiteIds], selectedSuiteIds: plan.selectedSuites.map(s => s.suiteId), environment: preview.environment, canSkip: false as const, canAutoMerge: false as const };
      const request: SuiteCiRequest = { ...body, requestId: await suiteCiRequestId(body) };
      if (row.request_id !== request.requestId) {
        const ready = await providers.preview(pr,candidate,p.runnerCommit,true);
        if (!ready || await planningDigest(ready.environment) !== await planningDigest(preview.environment)) throw new AutomaticPrEvidenceError("selection_pending");
        // The request this one replaces was dispatched against a runner that has since changed: stop its run.
        if (row.request_id) {
          const replaced = await storedRequest(p, String(row.request_id));
          if (replaced && replaced.request.trustedAdapterRevision !== p.runnerCommit) await retireWork(p, pr, candidate, "runner_changed", row.request_id);
        }
      }
      // A duplicate selection event can create an unbound pending check for an
      // existing request. Bind it again without restarting its immutable execution.
      // The check says, while the suites run and after, which suites the plan chose and which it left out.
      const planner = plannerDetail(plan, [...p.policy.observationSuiteIds]);
      await providers.publish(pr,candidate,p.digest,"pending",request,undefined,{ planner });
      // New authenticated publication/backend/source => new immutable request; identical wakeups
      // reuse the same request ID and CI claim. Historical requests remain linked and immutable.
      await store.batch([{ sql: `UPDATE automatic_pr_work SET request_id=?,state='dispatching',waiting_since=NULL WHERE ${where} AND lease_token=?`, values: [request.requestId, ...key(p, pr, candidate), token] },
        { sql: "INSERT INTO automatic_pr_requests (workspace_id,repository,product_id,pull_request_number,candidate_commit,policy_digest,request_id,created_at) VALUES (?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING", values: [...key(p, pr, candidate),request.requestId,time] }]);
      const service = delivery(p, request), dispatchStarted = now();
      const dispatched = await service.dispatch(JSON.stringify(request));
      if ("preflight" in dispatched && dispatched.preflight) {
        await providers.publish(pr, candidate, p.digest, "passed", request, undefined, undefined, dispatched.preflight);
        await update(p, pr, candidate, token, "passed", "satisfied_by_receipt");
        return;
      }
      if (["delivered", "delivery_unknown"].includes(dispatched.status)) logTiming("dispatched", { pr, candidate, requestId: request.requestId, ...timing,
        dispatchMs: now() - dispatchStarted, passMs: now() - started, sinceWorkMs: sinceMs(row.created_at, now()) });
      if (["delivered", "delivery_unknown", "duplicate"].includes(dispatched.status)) {
        const settled = await collectResult(p, pr, candidate, token, request, service, planner);
        if (settled) return settled;
      } else {
        if (await runnerMoved(p)) { await replan(p, pr, candidate, token); return "deferred" as const; }
        if (dispatched.status !== "superseded") await providers.publish(pr, candidate, p.digest, "failed", request, "ci_failed_or_missing_evidence", { cause: `ci_dispatch_${dispatched.status}`, blockers: "blockers" in dispatched ? dispatched.blockers : undefined, planner });
        await update(p, pr, candidate, token, dispatched.status === "superseded" ? "superseded" : "blocked", "ci_dispatch_blocked");
      }
    } catch (error) {
      // Readiness, attestation and result reads all re-check main, so a merge mid-evaluation throws.
      if (await runnerMoved(p)) { await replan(p, pr, candidate, token); return "deferred" as const; }
      if (error instanceof AutomaticPlanRejected && error.retryable) {
        if (waitedOut(p, row)) { await timedOut(p, pr, candidate, token, "plan"); return; }
        const cause = error.blockers[0];
        console.warn("Automatic PR planning deferred", { pr, candidate, blockers: error.blockers });
        await providers.publish(pr, candidate, p.digest, "pending", undefined, undefined, { cause, blockers: error.blockers });
        await update(p, pr, candidate, token, "waiting_plan", cause);
        return "deferred" as const;
      }
      const pending = error instanceof AutomaticPrEvidenceError && error.code === "selection_pending";
      if (pending && waitedOut(p, row)) { await timedOut(p, pr, candidate, token, "selection"); return; }
      // A transient GitHub failure must not replace what the check shows: a wait stays pending under its
      // deadline, dispatched suites stay pending under the evidence deadline, and an already-failed check
      // keeps its reason. The next pass retries.
      const transient = !(error instanceof AutomaticPrEvidenceError) && isTransientFailure(error);
      const running = ["dispatching", "collecting"].includes(String(row.state));
      if (transient && (running || ["waiting_plan", "waiting_preview", "blocked"].includes(String(row.state)))) {
        if (!running && row.state !== "blocked" && waitedOut(p, row)) { await timedOut(p, pr, candidate, token, row.state === "waiting_plan" ? "plan" : "preview"); return; }
        if (!running || !await evidenceExpired(p, row)) { console.warn("Automatic PR evaluation deferred", { pr, candidate, cause: failureCode(error) }); return "deferred" as const; }
      }
      const reason: AutomaticPrFailure = error instanceof AutomaticPrEvidenceError && error.code !== "selection_pending" ? error.code : "current_evidence_unavailable_or_invalid";
      // Keep the thrown code: it is the only record of which re-verification step refused.
      const blockers = error instanceof AutomaticPlanRejected ? error.blockers : undefined;
      const cause = reason === "current_evidence_unavailable_or_invalid" ? blockers?.length === 1 ? blockers[0] : failureCode(error) : undefined;
      if (cause) console.warn("Automatic PR evaluation failed", { pr, candidate, cause, ...(blockers ? { blockers } : {}) });
      await providers.publish(pr,candidate,p.digest,pending ? "pending" : "failed",undefined,pending ? undefined : reason,cause ? { cause, ...(blockers ? { blockers } : {}) } : undefined).catch(()=>console.warn("Automatic PR check publication unavailable",{kind:"provider_unavailable"}));
      await update(p, pr, candidate, token, pending ? "waiting_preview" : "blocked", pending ? "selection_pending" : cause ? `${reason}:${cause}` : reason);
    } finally {
      await store.batch([{ sql: `UPDATE automatic_pr_work SET lease_expires_at=NULL,lease_token=NULL WHERE ${where} AND lease_token=?`, values: [...key(p, pr, candidate), token] }]);
    }
    return "done" as const;
  }
  const flow = {
    async report(pr: number) {
      const p = await policy(); if (!p) throw new Error("standing_policy_disabled");
      const scope = p.policy.scope;
      const rows = await store.all("SELECT request_json FROM suite_ci_deliveries WHERE workspace_id=? AND repository=? AND product_id=? AND pull_request_number=? ORDER BY created_at DESC LIMIT 30", [scope.workspaceId,scope.repository,scope.productId,pr]);
      const work = await store.all("SELECT request_id FROM automatic_pr_requests WHERE workspace_id=? AND repository=? AND product_id=? AND pull_request_number=? AND policy_digest=?", [scope.workspaceId,scope.repository,scope.productId,pr,p.digest]);
      const ids = new Set(work.map(w=>w.request_id));
      const snapshot = automaticPrSnapshotSchema.parse(await providers.readPr(pr));
      const selected = await read(p,pr,snapshot.head.sha);
      const requests = rows.map(r=>JSON.parse(String(r.request_json)) as SuiteCiRequest);
      const stored = requests.find(r=>r.requestId===selected?.request_id) ?? requests.find(r=>ids.has(r.requestId));
      if (!stored) return null;
      const report = await delivery(p, stored).report(pr);
      const attempts = report.attempts.filter(a=>ids.has(a.request.requestId));
      if (selected?.state === "failed" || selected?.state === "blocked") {
        const latest = attempts.find(a=>a.request.requestId===selected.request_id);
        if (latest && latest.status!=="superseded") {
          latest.status="blocked";latest.blockers=[...new Set([...latest.blockers,String(selected.reason || "ci_failed_or_missing_evidence")])];
          latest.suites=latest.suites.map(s=>({...s,status:"blocked"}));
        }
      }
      return { ...report, attempts };
    },
    // Only maps the signed run to its PR: policy, eligibility and the work row are the targeted
    // reconcile's job, which the queue retries. A GitHub read here could fail and drop the wake.
    async onWorkflow(event: { installationId: number; repositoryId: number; repository: string; runId: number; run?: unknown }) {
      if (event.installationId!==providers.installationId) return {status:"ignored"};
      const number = await providers.workflowPr?.(event.runId, event.run); if (!number) return {status:"ignored"};
      return {status:"scheduled",pullRequestNumber:number};
    },
    async onEvent(event: GitHubWebhookEvent, eventName: string) {
      if (eventName === "pull_request" && event.action === "closed") {
        const p = await policy(); if (!p) return { status: "disabled" };
        if (event.installationId !== providers.installationId || event.repositoryId !== p.policy.repositoryId || event.repository.toLowerCase() !== p.policy.scope.repository) return { status: "ignored" };
        return { status: "scheduled" };
      }
      const selectionEvent = eventName === "issue_comment" && event.previewSelectionRequested && event.commentId;
      if (!selectionEvent && (eventName !== "pull_request" || !(providers.triggerActions ?? automaticPrActions).some(a => a === event.action))) return { status: "not_triggered" };
      const p = await policy(); if (!p) return { status: "disabled" };
      // Required labels are read from the current PR (eligible), so any label change re-evaluates it.
      if (!selectionEvent && p.policy.schemaVersion === 3 && !p.policy.allowedEventActions.some(a => a === event.action)) return { status: "not_triggered" };
      if (event.installationId !== providers.installationId || event.repositoryId !== p.policy.repositoryId || event.repository.toLowerCase() !== p.policy.scope.repository ) return { status: "ignored" };
      if (selectionEvent) {
        const selected = await providers.readSelection?.(event.pullRequestNumber);
        if (!selected || selected.commentId !== event.commentId) return { status: "ignored" };
        const pr = automaticPrSnapshotSchema.parse(await providers.readPr(event.pullRequestNumber));
        if (!eligible(pr,p.policy) || pr.number !== event.pullRequestNumber) return { status: "ineligible_or_superseded" };
        await enqueue(p,pr.number,pr.head.sha,true);
        await providers.publish(pr.number,pr.head.sha,p.digest,"pending");
        return { status: "scheduled" };
      }
      if (!event.headSha || !/^[a-f0-9]{40}$/.test(event.headSha)) return {status:"ignored"};
      if (!await current(p, event.pullRequestNumber, event.headSha)) return { status: "ineligible_or_superseded" };
      await enqueue(p,event.pullRequestNumber,event.headSha);
      return { status: "scheduled" };
    },
    /**
     * A targeted wake advances only its PR and says "retry" when the work is leased or deferred. `afterRun`: the wake
     * came from a completed workflow run, so a check still collecting (GitHub's run listing lags its webhook) retries
     * shortly instead of waiting for the next sweep.
     */
    async reconcile(targetPr?: number, options: { afterRun?: boolean } = {}): Promise<"done" | "retry"> {
      const p = await policy(); if (!p) return "done";
      if (targetPr !== undefined) {
        if (!Number.isSafeInteger(targetPr) || targetPr<1) throw new Error("invalid_automatic_target");
        const pr = automaticPrSnapshotSchema.parse(await providers.readPr(targetPr));
        const live = pr.number===targetPr && eligible(pr,p.policy);
        // Older heads of this PR, or all of them once it closed: end their work now instead of on a later sweep.
        const s = p.policy.scope, inFlight = IN_FLIGHT.map(() => "?").join(",");
        const stale = await store.all(`SELECT candidate_commit FROM automatic_pr_work WHERE workspace_id=? AND repository=? AND product_id=? AND policy_digest=? AND pull_request_number=? AND state IN (${inFlight}) AND candidate_commit<>?`,
          [s.workspaceId,s.repository,s.productId,p.digest,targetPr,...IN_FLIGHT,live ? pr.head.sha : ""]);
        for (const row of stale) await advance(p,targetPr,String(row.candidate_commit));
        if (!live) return "done";
        await enqueue(p,targetPr,pr.head.sha);
        const outcome = await advance(p,targetPr,pr.head.sha);
        return outcome === "busy" || outcome === "deferred" || (outcome === "collecting" && options.afterRun) ? "retry" : "done";
      }
      if (providers.listOpenPrs) {
        const scopeValues = [p.policy.scope.workspaceId,p.policy.scope.repository,p.policy.scope.productId,p.digest];
        await store.batch([{ sql: "INSERT INTO automatic_pr_discovery (workspace_id,repository,product_id,policy_digest) VALUES (?,?,?,?) ON CONFLICT DO NOTHING", values: scopeValues }]);
        const discovery = (await store.all("SELECT next_page FROM automatic_pr_discovery WHERE workspace_id=? AND repository=? AND product_id=? AND policy_digest=?",scopeValues))[0];
        const page = Number(discovery.next_page);
        const snapshots = await providers.listOpenPrs(page);
        if (snapshots.length > 25) throw new Error("automatic_discovery_budget_exhausted");
        for (const snapshot of snapshots) {
          const pr = automaticPrSnapshotSchema.parse(snapshot);
          if (!eligible(pr,p.policy)) continue;
          await enqueue(p,pr.number,pr.head.sha);
        }
        await store.batch([{ sql: "UPDATE automatic_pr_discovery SET next_page=?,cycle_completed_at=CASE WHEN ?=1 THEN ? ELSE cycle_completed_at END WHERE workspace_id=? AND repository=? AND product_id=? AND policy_digest=? AND next_page=?",values:[snapshots.length===25?page+1:1,snapshots.length===25?0:1,new Date(now()).toISOString(),...scopeValues,page] }]);
      }
      const s = p.policy.scope;
      // New policy revision invalidates old candidates; it never reuses their authorization.
      await store.batch([{ sql: "UPDATE automatic_pr_work SET state='superseded',reason='standing_policy_changed' WHERE workspace_id=? AND repository=? AND product_id=? AND policy_digest<>? AND state<>'superseded'", values: [s.workspaceId,s.repository,s.productId,p.digest] }]);
      // In-flight work first, then settled checks due a retry; a passed check is final for its commit.
      const inFlight = IN_FLIGHT.map(() => "?").join(","), retryBefore = new Date(now() - AUTOMATIC_SETTLED_RETRY_MS).toISOString();
      const rows = await store.all(`SELECT pull_request_number,candidate_commit FROM automatic_pr_work WHERE workspace_id=? AND repository=? AND product_id=? AND policy_digest=? AND (state IN (${inFlight}) OR (state IN ('failed','blocked') AND updated_at<?)) AND COALESCE(reason,'')<>'candidate_inventory_missing_or_invalid' ORDER BY CASE WHEN state='collecting' THEN 0 WHEN state IN (${inFlight}) THEN 1 ELSE 2 END, updated_at LIMIT ${SWEEP_ROWS}`, [s.workspaceId,s.repository,s.productId,p.digest,...IN_FLIGHT,retryBefore,...IN_FLIGHT]);
      for (let i = 0; i < rows.length; i += SWEEP_CONCURRENCY) await Promise.all(rows.slice(i, i + SWEEP_CONCURRENCY).map(row => advance(p, Number(row.pull_request_number), String(row.candidate_commit))));
      await retireBacklog(p).catch(error => console.warn("Automatic PR retire backlog failed", { kind: failureCode(error) }));
      if (providers.afterSweep) await providers.afterSweep().catch(() => console.warn("Automatic PR after-sweep step failed", { kind: "after_sweep_failed" }));
      return "done";
    }
  };
  return flow;
}
