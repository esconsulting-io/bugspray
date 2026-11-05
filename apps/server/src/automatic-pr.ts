import { automaticPrActions, automaticPrSnapshotSchema, standingExecutionPolicySchema, type StandingAuthorization, type StandingExecutionPolicy } from "../../shared/automatic-pr.js";
import type { SuiteCiEnvironment, SuiteCiRequest } from "../../shared/suite-ci.js";
import type { SuiteCiDeliveryPolicy } from "../../shared/suite-ci-delivery.js";
import type { SuitePlan } from "../../shared/suite-planning.js";
import type { RegistryBinding, SuiteInventory } from "../../shared/suite-registry.js";
import type { SuiteRegistryStore } from "./suite-registry-store.js";
import { planningDigest } from "./suite-planning.js";
import { createSuitePlanStore } from "./suite-plan-store.js";
import { createSuiteCiDelivery, type SuiteCiTransport } from "./suite-ci-delivery.js";
import { suiteCiRequestId, type SuiteCiCurrent } from "./suite-ci.js";
import type { GitHubWebhookEvent } from "./github-webhook.js";

export type AutomaticPrProviders = {
  installationId: number;
  publish(pr: number, candidate: string, policyDigest: string, state: "pending" | "passed" | "failed", request?: SuiteCiRequest): Promise<void>;
  readPolicy(): Promise<{ policy: unknown; runnerCommit: string }>;
  readPr(pr: number): Promise<unknown>;
  plan(pr: number, candidate: string, allowModel: boolean): Promise<SuitePlan | null>;
  isCurrent(plan: SuitePlan, pr: number): Promise<boolean>;
  readInventory(binding: RegistryBinding): Promise<SuiteInventory>;
  preview(pr: number, candidate: string, runnerCommit: string): Promise<{ environment: SuiteCiEnvironment; policy: SuiteCiDeliveryPolicy; authorization: StandingAuthorization } | null>;
  attest(request: SuiteCiRequest, signal: AbortSignal): Promise<unknown>;
  transport: SuiteCiTransport;
};
const terminal = ["passed", "failed", "superseded", "blocked"];
const eligible = (pr: ReturnType<typeof automaticPrSnapshotSchema.parse>, p: StandingExecutionPolicy) => pr.state === "open" && !pr.draft && pr.base.ref === p.baseBranch && pr.base.repo.id === p.repositoryId && pr.head.repo?.id === p.repositoryId;
const allowedPlanBlockers = new Set(["observation_execution_not_authorized", "planner_unavailable", "planner_budget_exhausted", "invalid_planner_output", "sampling_host_unavailable", "request_budget_exhausted", "response_budget_exhausted", "model_timeout", "model_incomplete_response", "model_or_input_failure"]);

/** Durable join only: existing immutable plan store and CI ledger remain authoritative. */
export function createAutomaticPrFlow(store: SuiteRegistryStore, providers: AutomaticPrProviders, now = Date.now) {
  async function policy() {
    const value = await providers.readPolicy();
    const p = standingExecutionPolicySchema.parse(value.policy);
    if (!/^[a-f0-9]{40}$/.test(value.runnerCommit)) throw new Error("automatic_runner_revision_invalid");
    if (!p.enabled || !p.expiresAt || Date.parse(p.expiresAt) <= now() || !p.dispatcher || !p.allowedApiPrs.length || !p.defaultApiPr || !p.allowedApiPrs.includes(p.defaultApiPr)) return null;
    return { policy: p, runnerCommit: value.runnerCommit, digest: await planningDigest(p) };
  }
  type Policy = NonNullable<Awaited<ReturnType<typeof policy>>>;
  const key = (p: Policy, pr: number, candidate: string) => [p.policy.scope.workspaceId, p.policy.scope.repository, p.policy.scope.productId, pr, candidate, p.digest];
  const where = "workspace_id=? AND repository=? AND product_id=? AND pull_request_number=? AND candidate_commit=? AND policy_digest=?";
  async function read(p: Policy, pr: number, candidate: string) { return (await store.all(`SELECT * FROM automatic_pr_work WHERE ${where}`, key(p, pr, candidate)))[0]; }
  async function update(p: Policy, pr: number, candidate: string, token: string, state: string, reason: string | null = null) {
    await store.batch([{ sql: `UPDATE automatic_pr_work SET state=?,reason=?,updated_at=? WHERE ${where} AND lease_token=?`, values: [state, reason, new Date(now()).toISOString(), ...key(p, pr, candidate), token] }]);
  }
  async function current(p: Policy, pr: number, candidate: string) {
    const latest = automaticPrSnapshotSchema.parse(await providers.readPr(pr));
    return latest.number === pr && eligible(latest, p.policy) && latest.head.sha === candidate;
  }
  async function active(p: Policy, request: SuiteCiRequest) {
    const fresh = await policy();
    if (!fresh || fresh.digest !== p.digest || fresh.runnerCommit !== request.trustedAdapterRevision) return { status: "blocked" as const, blockers: ["standing_policy_disabled_expired_or_changed"] };
    if (!await current(p, request.pullRequestNumber, request.identity.candidate.headCommit)) return { status: "superseded" as const, reason: "candidate_or_eligibility_changed" };
    const record = await createSuitePlanStore(store, p.policy.scope).read(request.planId, request.pullRequestNumber);
    if (!record || !await providers.isCurrent(record.plan, request.pullRequestNumber)) return { status: "blocked" as const, blockers: ["automatic_plan_not_current"] };
    const requiredSuiteIds = [...new Set([...record.plan.policy.smokeSuiteIds, ...record.plan.policy.dependencySuiteIds, ...(record.plan.fallback ? record.plan.policy.fallbackSuiteIds : []), ...p.policy.mandatorySuiteIds])];
    const value: SuiteCiCurrent = { requestId: request.requestId, planId: request.planId, identity: record.plan.identity, pullRequestNumber: request.pullRequestNumber,
      environment: request.environment, trustedAdapterRevision: p.runnerCommit, observationSuiteIds: p.policy.observationSuiteIds, requiredSuiteIds };
    return { status: "available" as const, current: value };
  }
  function delivery(p: Policy, request: SuiteCiRequest) {
    return createSuiteCiDelivery({ scope: p.policy.scope, store, readCurrent: () => active(p, request), readInventory: providers.readInventory,
      readPolicy: async () => { const v = await providers.preview(request.pullRequestNumber, request.identity.candidate.headCommit, p.runnerCommit); if (!v) throw new Error("automatic_preview_unavailable"); return v.policy; },
      attest: providers.attest, transport: providers.transport, now });
  }
  async function advance(p: Policy, pr: number, candidate: string) {
    const token = crypto.randomUUID(), time = new Date(now()).toISOString();
    await store.batch([{ sql: `UPDATE automatic_pr_work SET lease_token=?,lease_expires_at=? WHERE ${where} AND state NOT IN ('passed','failed','blocked','superseded') AND (lease_expires_at IS NULL OR lease_expires_at<?)`, values: [token, new Date(now() + 600000).toISOString(), ...key(p, pr, candidate), time] }]);
    let row = await read(p, pr, candidate);
    if (!row || row.lease_token !== token || terminal.includes(String(row.state))) return;
    try {
      if (!await current(p, pr, candidate)) { await update(p, pr, candidate, token, "superseded", "candidate_or_eligibility_changed"); return; }
      await providers.publish(pr, candidate, p.digest, "pending");
      // Run the readiness read and planning concurrently; neither can authorize dispatch alone.
      const previewTask = providers.preview(pr, candidate, p.runnerCommit);
      const planningTask = (async () => {
        const plans = createSuitePlanStore(store, p.policy.scope);
        if (row.plan_id) return (await plans.read(String(row.plan_id), pr))?.plan ?? null;
        const allowModel = !row.planning_claim;
        if (allowModel) await store.batch([{ sql: `UPDATE automatic_pr_work SET planning_claim=?,planning_started_at=? WHERE ${where} AND lease_token=? AND planning_claim IS NULL`, values: [token, time, ...key(p, pr, candidate), token] }]);
        // An interrupted model reservation is never sampled again: recover with deterministic fallback.
        const plan = await providers.plan(pr, candidate, allowModel);
        if (!plan) return null;
        if (plan.identity.candidate.headCommit !== candidate || await planningDigest(plan.identity.scope) !== await planningDigest(p.policy.scope)) throw new Error("automatic_plan_binding_invalid");
        if (plan.blockers.some(b => !allowedPlanBlockers.has(b)) || !p.policy.mandatorySuiteIds.every(id => plan.selectedSuites.some(s => s.suiteId === id)) || await planningDigest([...plan.observationSuiteIds].sort()) !== await planningDigest([...p.policy.observationSuiteIds].sort())) throw new Error("automatic_plan_blocked");
        await plans.saveTrusted(pr, plan);
        await store.batch([{ sql: `UPDATE automatic_pr_work SET plan_id=? WHERE ${where} AND lease_token=?`, values: [plan.id, ...key(p, pr, candidate), token] }]);
        return plan;
      })();
      const results = await Promise.allSettled([planningTask, previewTask]);
      if (results.some(r => r.status === "rejected")) throw new Error("automatic_provider_unavailable");
      const plan = results[0].status === "fulfilled" ? results[0].value : null;
      const preview = results[1].status === "fulfilled" ? results[1].value : null;
      if (!plan || !preview) { await update(p, pr, candidate, token, plan ? "waiting_preview" : "waiting_plan", "current_plan_and_preview_required"); return; }
      if (!await current(p, pr, candidate)) { await update(p, pr, candidate, token, "superseded"); return; }
      const authorization = preview.authorization;
      if (authorization.policyDigest !== p.digest || authorization.policyId !== p.policy.policyId) throw new Error("standing_authorization_changed");
      const body = { schemaVersion: 1 as const, planId: plan.id, identity: plan.identity, pullRequestNumber: pr,
        trustedAdapterRevision: p.runnerCommit, deliveryPolicyDigest: await planningDigest(preview.policy),
        attempt: 1, mode: "observation" as const, suiteIds: [...p.policy.observationSuiteIds], selectedSuiteIds: plan.selectedSuites.map(s => s.suiteId), environment: preview.environment, canSkip: false as const, canAutoMerge: false as const };
      const request: SuiteCiRequest = { ...body, requestId: await suiteCiRequestId(body) };
      row = await read(p, pr, candidate);
      if (row.request_id && row.request_id !== request.requestId) { await update(p, pr, candidate, token, "blocked", "automatic_request_binding_changed"); return; }
      await store.batch([{ sql: `UPDATE automatic_pr_work SET request_id=?,state='dispatching' WHERE ${where} AND lease_token=?`, values: [request.requestId, ...key(p, pr, candidate), token] }]);
      const service = delivery(p, request);
      const dispatched = await service.dispatch(JSON.stringify(request));
      if (["delivered", "delivery_unknown", "duplicate"].includes(dispatched.status)) {
        await service.collect(request.requestId);
        const report = await service.report(pr);
        const attempt = report.attempts.find(a => a.request.requestId === request.requestId);
        const status = attempt?.status;
        const state = status === "passed" ? "passed" : status && ["failed", "blocked", "partial", "invalidated", "superseded"].includes(status) ? (status === "superseded" ? "superseded" : "failed") : "collecting";
        if (state === "passed" || state === "failed") await providers.publish(pr, candidate, p.digest, state, request);
        await update(p, pr, candidate, token, state);
      } else await update(p, pr, candidate, token, dispatched.status === "superseded" ? "superseded" : "blocked", "ci_dispatch_blocked");
    } catch {
      // Retry provider outages via cron; never publish success without a correlated CI receipt.
      await update(p, pr, candidate, token, "waiting_plan", "automatic_provider_unavailable_or_invalid");
    } finally {
      await store.batch([{ sql: `UPDATE automatic_pr_work SET lease_expires_at=NULL,lease_token=NULL WHERE ${where} AND lease_token=?`, values: [...key(p, pr, candidate), token] }]);
    }
  }
  return {
    async report(pr: number) {
      const p = await policy(); if (!p) throw new Error("standing_policy_disabled");
      const scope = p.policy.scope;
      const rows = await store.all("SELECT request_json FROM suite_ci_deliveries WHERE workspace_id=? AND repository=? AND product_id=? AND pull_request_number=? ORDER BY created_at DESC LIMIT 30", [scope.workspaceId,scope.repository,scope.productId,pr]);
      const work = await store.all("SELECT request_id FROM automatic_pr_work WHERE workspace_id=? AND repository=? AND product_id=? AND pull_request_number=? AND policy_digest=?", [scope.workspaceId,scope.repository,scope.productId,pr,p.digest]);
      const ids = new Set(work.map(w=>w.request_id));
      const stored = rows.map(r=>JSON.parse(String(r.request_json)) as SuiteCiRequest).find(r=>ids.has(r.requestId));
      if (!stored) return null;
      const report = await delivery(p, stored).report(pr);
      return { ...report, attempts: report.attempts.filter(a=>ids.has(a.request.requestId)) };
    },
    async onEvent(event: GitHubWebhookEvent, eventName: string) {
      if (eventName !== "pull_request" || !automaticPrActions.some(a => a === event.action)) return { status: "not_triggered" };
      const p = await policy(); if (!p) return { status: "disabled" };
      if (event.installationId !== providers.installationId || event.repositoryId !== p.policy.repositoryId || event.repository.toLowerCase() !== p.policy.scope.repository || !event.headSha || !/^[a-f0-9]{40}$/.test(event.headSha)) return { status: "ignored" };
      if (!await current(p, event.pullRequestNumber, event.headSha)) return { status: "ineligible_or_superseded" };
      const time = new Date(now()).toISOString();
      await store.batch([{ sql: `INSERT INTO automatic_pr_work (workspace_id,repository,product_id,pull_request_number,candidate_commit,policy_digest,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`, values: [...key(p, event.pullRequestNumber, event.headSha), time, time] }]);
      return { status: "scheduled" };
    },
    async reconcile() {
      const p = await policy(); if (!p) return;
      const s = p.policy.scope;
      // New policy revision invalidates old candidates; it never reuses their authorization.
      await store.batch([{ sql: "UPDATE automatic_pr_work SET state='superseded',reason='standing_policy_changed' WHERE workspace_id=? AND repository=? AND product_id=? AND policy_digest<>? AND state<>'superseded'", values: [s.workspaceId,s.repository,s.productId,p.digest] }]);
      const rows = await store.all("SELECT pull_request_number,candidate_commit FROM automatic_pr_work WHERE workspace_id=? AND repository=? AND product_id=? AND policy_digest=? AND state NOT IN ('passed','failed','blocked','superseded') ORDER BY updated_at LIMIT 10", [s.workspaceId,s.repository,s.productId,p.digest]);
      for (const row of rows) await advance(p, Number(row.pull_request_number), String(row.candidate_commit));
    }
  };
}
