import { RECORDS_CI_READINESS_MS, RECORDS_CI_RESULT_MS, RECORDS_CI_DISPATCH_MS } from "./records-ci-timing.js";
import { suitePreflightSchema, type SuitePreflight } from "./registered-preflight.js";
import { z } from "zod";
import { registryBindingSchema, registryScopeSchema, type RegistryBinding, type SuiteInventory } from "../../shared/suite-registry.js";
import { suiteCiRequestSchema, suiteCiResultSchema, type SuiteCiRequest } from "../../shared/suite-ci.js";
import type { SuiteCiReceipt, SuiteCiReport } from "../../shared/suite-ci-delivery.js";
import type { SuiteRegistryStore } from "./suite-registry-store.js";
import { checkSuiteCiRequest, correlateSuiteCiResult, parseSuiteCiArtifact, suiteCiValueDigest, type SuiteCiCurrent } from "./suite-ci.js";
import { suiteCiReadiness } from "./suite-ci-readiness.js";
import { failureCode, isFailureCode, isTransientFailure } from "./automatic-pr-evidence.js";

export type SuiteCiTransport = {
  // Implement using an authorized CI provider; never interpret manifest locators as commands.
  preflight?(request: SuiteCiRequest, signal: AbortSignal): Promise<SuitePreflight | null>;
  dispatch(request: SuiteCiRequest, signal: AbortSignal): Promise<void>;
  // Fetch authenticated, size-bounded CI evidence. No public callback or arbitrary URL fetch.
  readResult(request: SuiteCiRequest, signal: AbortSignal): Promise<string | null>;
};
export type SuiteCiActive = { status: "superseded"; reason: string } | { status: "blocked"; blockers: string[] } | { status: "available"; current: SuiteCiCurrent };
const prSchema = suiteCiRequestSchema.shape.pullRequestNumber;
const requestIdSchema = z.string().regex(/^[a-f0-9]{64}$/);

// Library boundary only. No production factory, webhook, provider credentials or trigger is wired.
// The context is established by a trusted authorized coordinator, never from request-body fields.
export function createSuiteCiDelivery(context: {
  scope: unknown; store: SuiteRegistryStore;
  // Trusted server composition only; never selected by request JSON or model output.
  admission?: "standing-request/v2";
  providerTiming?: "composed-standing/v2";
  readCurrent(pr: number, signal: AbortSignal): Promise<SuiteCiActive>;
  readInventory(binding: RegistryBinding): Promise<SuiteInventory>;
  readPolicy(signal: AbortSignal, request: SuiteCiRequest): Promise<unknown>;
  attest(request: SuiteCiRequest, signal: AbortSignal): Promise<unknown>;
  transport: SuiteCiTransport; now?: () => number;
}) {
  const scope = registryScopeSchema.parse(context.scope), store = context.store;
  const values = [scope.workspaceId, scope.repository, scope.productId];
  const where = "workspace_id=? AND repository=? AND product_id=?";
  const now = context.now ?? Date.now;
  const composed = context.providerTiming === "composed-standing/v2";
  function bounded<T>(operation: (signal: AbortSignal) => Promise<T>, timeoutMs = 15000): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const controller = new AbortController();
      const timer = setTimeout(() => { controller.abort(); reject(new Error("suite_ci_provider_deadline")); }, timeoutMs);
      // Keep a provider's own snake_case code (so retries and logs can tell what failed); collapse anything else.
      Promise.resolve().then(() => operation(controller.signal)).then(resolve, error => reject(error instanceof Error && isFailureCode(error.message) ? error : new Error("suite_ci_provider_unavailable"))).finally(() => clearTimeout(timer));
    });
  }
  function readCurrentState(pr: number) {
    // Approval, fresh source/planning identity and policy are separate bounded reads.
    // Their composition needs its own finite budget; leaf I/O stays at 15 seconds.
    return bounded(signal => context.readCurrent(pr, signal), 45000);
  }
  function checkScope(request: SuiteCiRequest) {
    if (request.identity.scope.workspaceId !== scope.workspaceId || request.identity.scope.repository !== scope.repository || request.identity.scope.productId !== scope.productId) throw new Error("suite_ci_scope_mismatch");
  }
  async function row(id: string) {
    requestIdSchema.parse(id);
    return (await store.all(`SELECT * FROM suite_ci_deliveries WHERE ${where} AND request_id=?`, [...values, id]))[0];
  }
  async function active(request: SuiteCiRequest) {
    const latest = await readCurrentState(request.pullRequestNumber);
    if (latest.status !== "available") return latest;
    if (!latest.current.requiredSuiteIds.length) return { status: "blocked" as const, blockers: ["mandatory_smoke_unavailable"] };
    const check = await checkSuiteCiRequest(request, latest.current);
    return check.status === "current" ? latest : check;
  }
  async function readiness(request: SuiteCiRequest) {
    const [inventory, policy, attestation] = await Promise.all([
      bounded(() => context.readInventory(registryBindingSchema.parse(request.identity.inventory))),
      bounded(signal => context.readPolicy(signal, request), composed ? RECORDS_CI_READINESS_MS : 15000), bounded(signal => context.attest(request, signal), composed ? RECORDS_CI_READINESS_MS : 15000)
    ]);
    return suiteCiReadiness(request, inventory, policy, attestation, now());
  }
  async function deliveryState(id: string, token: string, state: string, blockers: string[] = []) {
    await store.batch([{ sql: `UPDATE suite_ci_deliveries SET delivery_status=?,blockers_json=? WHERE ${where} AND request_id=? AND claim_token=? AND delivery_status='reserved'`, values: [state, JSON.stringify(blockers), ...values, id, token] }]);
  }
  // The blocker stays generic on the check; the log keeps the coded cause so an operator can find it.
  const unavailable = (blocker: string, pr: number) => (error: unknown) => {
    console.warn("Suite CI state unavailable", { blocker, pr, cause: failureCode(error) });
    return { status: "blocked" as const, blockers: [blocker] };
  };
  // While collecting, a transient GitHub answer waits for the next pass. Timeouts stay bounded and block.
  const retryLater = (error: unknown) => isTransientFailure(error) && failureCode(error) !== "provider_timeout";
  const collecting = (pr: number) => (error: unknown) => retryLater(error)
    ? (console.warn("Suite CI state unavailable", { blocker: "pending_retry", pr, cause: failureCode(error) }), { status: "pending" as const })
    : unavailable("ci_current_state_unavailable", pr)(error);
  return {
    async dispatch(requestJson: string) {
      const request = parseSuiteCiArtifact(suiteCiRequestSchema, requestJson); checkScope(request);
      const current = await active(request).catch(unavailable("ci_current_state_unavailable", request.pullRequestNumber));
      if (current.status !== "available") return current;
      const blockers = await readiness(request).catch(() => ["ci_readiness_unavailable"]);
      const token = crypto.randomUUID();
      await store.batch([{ sql: `INSERT INTO suite_ci_deliveries
        (workspace_id,repository,product_id,request_id,pull_request_number,plan_id,attempt,request_json,claim_token,delivery_status,created_at,admission_version)
        VALUES (?,?,?,?,?,?,?,?,?,'reserved',?,?) ON CONFLICT DO NOTHING`,
        values: [...values, request.requestId, request.pullRequestNumber, request.planId, request.attempt, JSON.stringify(request), token, new Date(now()).toISOString(), context.admission ?? "plan-attempt/v1"] }]);
      const claimed = await row(request.requestId);
      if (!claimed) return { status: "rejected" as const, reason: "attempt_already_reserved" };
      if (claimed.delivery_status === "satisfied_by_receipt") {
        if (blockers.length) return { status: "blocked" as const, blockers };
        return { status: "satisfied_by_receipt" as const, preflight: suitePreflightSchema.parse(JSON.parse(String(claimed.preflight_json))) };
      }
      if (claimed.claim_token !== token) return { status: "duplicate" as const, deliveryStatus: String(claimed.delivery_status) };
      if (blockers.length) { await deliveryState(request.requestId, token, "blocked", blockers); return { status: "blocked" as const, blockers }; }
      let invoked = false;
      // Re-read after reservation; a stale preflight cannot launch a new candidate's work.
      try {
        const latest = await active(request);
        if (latest.status !== "available") {
          await deliveryState(request.requestId, token, latest.status === "superseded" ? "superseded" : "blocked");
          return latest;
        }
        const nextBlockers = await readiness(request);
        if (nextBlockers.length) { await deliveryState(request.requestId, token, "blocked", nextBlockers); return { status: "blocked" as const, blockers: nextBlockers }; }
        // An unavailable lookup (including an older broker) always falls through to CI.
        if (context.transport.preflight) {
          const preflight = await bounded(signal => context.transport.preflight!(request, signal), RECORDS_CI_DISPATCH_MS)
            .catch(error => { console.warn("Suite preflight unavailable", { cause: failureCode(error) }); return null; });
          if (preflight) {
            await store.batch([{ sql: `UPDATE suite_ci_deliveries SET delivery_status='satisfied_by_receipt',preflight_json=?
              WHERE ${where} AND request_id=? AND claim_token=? AND delivery_status='reserved'`,
              values: [JSON.stringify(preflight), ...values, request.requestId, token] }]);
            return { status: "satisfied_by_receipt" as const, preflight };
          }
        }
        invoked = true;
        await bounded(signal => context.transport.dispatch(request, signal), composed ? RECORDS_CI_DISPATCH_MS : 15000);
      } catch {
        // A timeout/exception can follow remote acceptance. Never automatically resend this ID.
        if (!invoked) {
          const unavailable = ["ci_preflight_unavailable"];
          await deliveryState(request.requestId, token, "blocked", unavailable);
          return { status: "blocked" as const, blockers: unavailable };
        }
        await deliveryState(request.requestId, token, "delivery_unknown");
        return { status: "delivery_unknown" as const, requestId: request.requestId };
      }
      const after = await active(request).catch(() => null);
      const state = after?.status === "superseded" ? "superseded" : after?.status === "available" ? "delivered" : "delivery_unknown";
      await deliveryState(request.requestId, token, state);
      return { status: state, requestId: request.requestId };
    },
    async collect(requestId: string) {
      const stored = await row(requestId);
      if (!stored || stored.delivery_status === "satisfied_by_receipt") return { status: "not_found" as const };
      const request = parseSuiteCiArtifact(suiteCiRequestSchema, String(stored.request_json)); checkScope(request);
      // Results are read the moment GitHub reports the run complete, when its artifact can still be finalizing.
      // A transient read failure leaves the request pending for the next pass instead of settling it blocked.
      const read = await bounded(signal => context.transport.readResult(request, signal), composed ? RECORDS_CI_RESULT_MS : 15000).then(json => ({ json }), (error: unknown) => ({ error }));
      if ("error" in read) {
        console.warn("Suite CI evidence unavailable", { pr: request.pullRequestNumber, cause: failureCode(read.error) });
        if (retryLater(read.error)) return { status: "pending" as const };
        return { status: "blocked" as const, blockers: ["ci_evidence_unavailable"] };
      }
      const json = read.json;
      if (json === null) return { status: "pending" as const };
      const result = parseSuiteCiArtifact(suiteCiResultSchema, json);
      let latest = await readCurrentState(request.pullRequestNumber).catch(collecting(request.pullRequestNumber));
      if (latest.status !== "available") return latest;
      let correlated = await correlateSuiteCiResult({ request: JSON.stringify(request), result: json, current: latest.current });
      if (correlated.status === "rejected" || correlated.status === "duplicate") return correlated;
      const blockers = correlated.status === "superseded" ? [] : await readiness(request).catch(() => ["ci_readiness_unavailable"]);
      // Refresh once more after asynchronous readiness reads; do not persist a stale success.
      latest = await readCurrentState(request.pullRequestNumber).catch(collecting(request.pullRequestNumber));
      if (latest.status !== "available") return latest;
      correlated = await correlateSuiteCiResult({ request: JSON.stringify(request), result: json, current: latest.current });
      if (correlated.status === "rejected" || correlated.status === "duplicate") return correlated;
      const status = correlated.status === "superseded" ? "superseded" : blockers.length ? "invalidated" as const : correlated.status;
      const receipt: SuiteCiReceipt = {
        status, reason: blockers.length ? blockers.join(",") : "reason" in correlated ? correlated.reason ?? null : null,
        artifactUrl: result.artifactUrl, ...(result.jobUrl ? { jobUrl: result.jobUrl } : {}), runId: result.runId, runAttempt: result.runAttempt,
        suites: request.suiteIds.map(suiteId => {
          const outcome = result.outcomes.find(s => s.suiteId === suiteId);
          return { suiteId, reportedStatus: outcome?.status ?? "not_run", tests: outcome?.tests ?? 0, skipped: outcome?.skipped ?? 0, durationMs: outcome?.durationMs ?? 0,
            ...(outcome?.failures?.length ? { failures: outcome.failures } : {}) };
        })
      };
      const digest = await suiteCiValueDigest(result), token = crypto.randomUUID();
      await store.batch([{ sql: `UPDATE suite_ci_deliveries SET receipt_digest=?,receipt_json=?,summary_digest=?,receipt_claim=? WHERE ${where} AND request_id=? AND receipt_digest IS NULL`,
        values: [digest, JSON.stringify(receipt), await suiteCiValueDigest(receipt), token, ...values, requestId] }]);
      const saved = (await row(requestId))!;
      if (saved.receipt_digest !== digest) return { status: "rejected" as const, reason: "conflicting_callback" };
      return { status: saved.receipt_claim === token ? "recorded" as const : "duplicate" as const, receipt };
    },
    async report(rawPr: number): Promise<SuiteCiReport> {
      const pr = prSchema.parse(rawPr);
      const rows = await store.all(`SELECT * FROM suite_ci_deliveries WHERE ${where} AND pull_request_number=? ORDER BY created_at DESC,request_id LIMIT 31`, [...values, pr]);
      const latest = await readCurrentState(pr).catch(unavailable("ci_current_state_unavailable", pr));
      const attempts = [];
      for (const stored of rows.slice(0, 30)) {
        const request = parseSuiteCiArtifact(suiteCiRequestSchema, String(stored.request_json)); checkScope(request);
        const receipt: SuiteCiReceipt | null = stored.receipt_json ? JSON.parse(String(stored.receipt_json)) : null;
        if (receipt && await suiteCiValueDigest(receipt) !== stored.summary_digest) throw new Error("suite_ci_corrupt_receipt");
        const check = latest.status === "available" ? await checkSuiteCiRequest(request, latest.current) : latest;
        const blockers = [...new Set([...JSON.parse(String(stored.blockers_json)), ...(check.status === "current" ? await readiness(request).catch(() => ["ci_readiness_unavailable"]) : [])])] as string[];
        const status = check.status !== "current" ? check.status : blockers.length ? (receipt ? "invalidated" : "blocked") : receipt?.status ?? "not_run";
        const usable = ["passed", "failed", "partial"].includes(status) || (status === "blocked" && receipt?.reason === null);
        const suites = request.suiteIds.map(suiteId => ({ suiteId,
          status: usable ? receipt?.suites.find(s => s.suiteId === suiteId)?.reportedStatus ?? "not_run" : status
        }));
        attempts.push({ request, suites, deliveryStatus: String(stored.delivery_status), status, receipt, blockers: check.status === "blocked" ? check.blockers : blockers,
          evidenceDigest: stored.receipt_digest == null ? null : String(stored.receipt_digest) });
      }
      const finalCurrent = await readCurrentState(pr).catch(unavailable("ci_current_state_unavailable", pr));
      for (const attempt of attempts) {
        const finalCheck = finalCurrent.status === "available" ? await checkSuiteCiRequest(attempt.request, finalCurrent.current) : finalCurrent;
        if (finalCheck.status !== "current") {
          attempt.status = finalCheck.status;
          attempt.suites = attempt.suites.map(s => ({ ...s, status: finalCheck.status }));
          if (finalCheck.status === "blocked") attempt.blockers = finalCheck.blockers;
        }
      }
      return { attempts, hasMore: rows.length > 30, canSkip: false as const, canAutoMerge: false as const };
    }
  };
}
