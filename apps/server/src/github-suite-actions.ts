import { RECORDS_CI_LEAF_MS } from "./records-ci-timing.js";
import { AUTOMATIC_PR_CHECK } from "../../shared/automatic-pr.js";
import { z } from "zod";
import { createInstallationToken, type GitHubAppConfig, type GitHubRepositoryRef } from "./github-app.js";
import { boundedBytes, readActionsJsonZip } from "./github-actions-artifact.js";
import { suiteCiRequestSchema, type SuiteCiRequest } from "../../shared/suite-ci.js";
import { renderSuiteCheck, repositoryJobUrlPattern, repositoryRunUrlPattern, suiteCheckAnnotations, suiteCheckDetailSchema, type SuiteCheckDetail } from "./suite-check-output.js";
import type { AutomaticPrFailure } from "./automatic-pr-evidence.js";
import { planningDigest } from "./suite-planning.js";

// Shared GitHub plumbing for the automatic "Bugspray / registered suites" check: scoped token
// requests, bounded reads, artifact downloads and check publication. Which repository and
// workflow may be touched is decided by the caller, never here.
export const actionsId = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
export { repositoryRunUrlPattern } from "./suite-check-output.js";
export const suiteCheckReasons = ["candidate_inventory_missing_or_invalid","baseline_missing_or_failed","current_evidence_unavailable_or_invalid","ci_failed_or_missing_evidence"] as const;
/** The check publication; run and job links must belong to `repository`, the one approved for this tenant. */
export function suiteCheckOperationSchema(repository: string) {
  return z.object({ kind: z.literal("suite-check"), pr: actionsId, candidate: z.string().regex(/^[a-f0-9]{40}$/), policyDigest: z.string().regex(/^[a-f0-9]{64}$/),
    state: z.enum(["pending","passed","failed"]), reason: z.enum(suiteCheckReasons).optional(),
    detail: suiteCheckDetailSchema(repositoryRunUrlPattern(repository), repositoryJobUrlPattern(repository)).optional(), request: suiteCiRequestSchema.optional() }).strict();
}
type SuiteCheckOperation = z.infer<ReturnType<typeof suiteCheckOperationSchema>>;

export type GitHubRepositoryClient = Awaited<ReturnType<typeof githubRepositoryClient>>;
/** One scoped installation token per operation; App permissions must already be granted. */
export async function githubRepositoryClient(config: GitHubAppConfig, installationId: number, repository: GitHubRepositoryRef,
  permissions: Record<string, "read" | "write">, signal: AbortSignal) {
  const token = await createInstallationToken(config, installationId, { repositoryId: repository.id, permissions });
  const prefix = `/repos/${repository.fullName}`;
  async function read(path: string, init?: RequestInit) {
    const response = await fetch(`${config.apiUrl}${prefix}${path}`, { ...init, signal: AbortSignal.any([signal, AbortSignal.timeout(RECORDS_CI_LEAF_MS)]), redirect: "manual", headers: {
      Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "Bugspray-Records-CI", Authorization: `Bearer ${token}`, ...init?.headers
    } });
    if (!response.ok && response.status !== 302) {
      await response.body?.cancel();
      // GitHub signals primary and secondary rate limits with 403/429 plus these headers.
      const limited = [403, 429].includes(response.status) && (response.headers.get("x-ratelimit-remaining") === "0" || response.headers.has("retry-after"));
      throw new Error(limited ? "records_github_rate_limited" : `records_github_http_${response.status}`);
    }
    return response;
  }
  const json = async (path: string, limit = 1024 * 1024) => JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(await boundedBytes(await read(path), limit)));
  async function dispatch(workflow: string, ref: string, inputs: Record<string, string>) {
    const body = JSON.stringify({ ref, inputs });
    if (body.length > 60000) throw new Error("records_dispatch_budget_exhausted");
    const response = await read(`/actions/workflows/${encodeURIComponent(workflow.split("/").at(-1)!)}/dispatches`, { method: "POST", headers: { "Content-Type": "application/json" }, body });
    await response.body?.cancel();
    if (response.status !== 204) throw new Error("records_dispatch_not_accepted");
    return { accepted: true };
  }
  // An artifact listed seconds after its run completes can still answer 403/404 while GitHub finalizes it.
  // Report that as not ready, which a later pass retries, rather than as a refused request.
  const notReady = (error: unknown) => {
    if (error instanceof Error && /^records_github_http_40[34]$/.test(error.message)) throw new Error("records_artifact_not_ready");
    throw error;
  };
  // Suite evidence is small JSON; a caller reading a larger report (e.g. lcov) passes its own bounds.
  async function artifact(runId: number, artifactId: number, file: string, limits = { archive: 1024 * 1024, file: 768 * 1024 }) {
    const metadata = await json(`/actions/artifacts/${artifactId}`).catch(notReady);
    if (metadata.expired || metadata.workflow_run?.id !== runId || metadata.size_in_bytes > limits.archive) throw new Error("records_artifact_binding_or_budget");
    const response = await read(`/actions/artifacts/${artifactId}/zip`).catch(notReady);
    let archive = response;
    if (response.status === 302) {
      const url = new URL(response.headers.get("Location") || ""); await response.body?.cancel();
      if (url.protocol !== "https:" || url.username || url.password || url.port || ![".blob.core.windows.net", ".actions.githubusercontent.com"].some(suffix => url.hostname.endsWith(suffix))) throw new Error("records_artifact_redirect_rejected");
      // Signed download URL receives no App token. Never log it or allow another redirect.
      archive = await fetch(url, { signal, redirect: "manual" });
      if (!archive.ok) { await archive.body?.cancel(); throw new Error("records_artifact_download_failed"); }
    }
    return { text: readActionsJsonZip(await boundedBytes(archive, limits.archive), file, limits.file) };
  }
  return { read, json, dispatch, artifact };
}

export const suiteCheckPermissions = (kind: string): Record<string, "read" | "write"> =>
  ["main", "standing-policy", "standing-manifest"].includes(kind) ? { contents: "read" } : ["pr", "open-prs", "selection"].includes(kind) ? { pull_requests: "read" }
    : kind === "suite-check" ? { checks: "write" } : { actions: kind.startsWith("dispatch") ? "write" : "read" };

type ObservedCheckRun = { id: number; status: string; conclusion: string | null; external_id: string | null };
/**
 * POSTs a new check run, or PATCHes `existingId`, and returns what GitHub applied. An accepted POST can lose its
 * response: `observe` looks for it once, and the POST is never repeated; nothing found throws `unknownCode`.
 */
export async function writeCheckRun(client: GitHubRepositoryClient, existingId: number | undefined, body: string,
  observe: () => Promise<ObservedCheckRun | undefined>, unknownCode: string): Promise<ObservedCheckRun> {
  try {
    const response = await client.read(existingId === undefined ? "/check-runs" : `/check-runs/${existingId}`,
      { method: existingId === undefined ? "POST" : "PATCH", headers: { "Content-Type": "application/json" }, body });
    return z.object({ id: actionsId, status: z.string(), conclusion: z.string().nullable(), external_id: z.string().nullable() })
      .parse(JSON.parse(new TextDecoder().decode(await boundedBytes(response, 1024 * 1024))));
  } catch (error) {
    if (existingId !== undefined) throw error;
    const observed = await observe();
    if (!observed) throw new Error(unknownCode);
    return observed;
  }
}

/**
 * This App's runs of check `name` on `sha` carrying `externalId`, newest first. Shared by the informational
 * checks that keep one run per head (merge risk, AI review).
 */
export async function listAppCheckRuns(client: GitHubRepositoryClient, appId: string, sha: string, name: string, externalId: string) {
  return z.object({ check_runs: z.array(z.object({ id: actionsId, name: z.string(), external_id: z.string().nullable(),
    status: z.enum(["queued", "in_progress", "completed"]), conclusion: z.string().nullable(), app: z.object({ id: actionsId }) })).max(100) })
    .parse(await client.json(`/commits/${sha}/check-runs?check_name=${encodeURIComponent(name)}&app_id=${encodeURIComponent(appId)}&filter=latest&per_page=100`))
    .check_runs.filter(r => r.name === name && r.app.id === Number(appId) && r.external_id === externalId).sort((a, b) => b.id - a.id);
}

/** Whether GitHub applied an informational write: the run is ours, and either completed `neutral` or still in progress. */
export function neutralCheckApplied(observed: ObservedCheckRun, externalId: string, completed: boolean) {
  return observed.external_id === externalId && (completed ? observed.status === "completed" && observed.conclusion === "neutral" : observed.status === "in_progress" && observed.conclusion === null);
}

/** This App's generations of the suites check on `candidate` for one policy, newest first. */
async function listSuiteChecks(client: GitHubRepositoryClient, appId: string, candidate: string, externalId: string) {
  const id = actionsId;
  return z.object({ check_runs: z.array(z.object({ id, name: z.string(), external_id: z.string().nullable(), status: z.enum(["queued","in_progress","completed"]), conclusion: z.string().nullable(), app: z.object({ id }) })).max(100) })
    .parse(await client.json(`/commits/${candidate}/check-runs?check_name=${encodeURIComponent(AUTOMATIC_PR_CHECK)}&app_id=${encodeURIComponent(appId)}&filter=latest&per_page=100`)).check_runs
    .filter(r=>r.name === AUTOMATIC_PR_CHECK && r.app.id === Number(appId) && (r.external_id === externalId || /^:request:[a-f0-9]{64}$/.test(r.external_id?.slice(externalId.length) ?? "") && r.external_id?.startsWith(externalId))).sort((a,b)=>b.id-a.id);
}

/** Why Bugspray stopped working on a head. Every cause is one the broker re-verifies against GitHub. */
export const SUITE_RETIRE_CAUSES = ["pr_closed", "head_moved", "not_eligible", "runner_changed"] as const;
export type SuiteRetireCause = typeof SUITE_RETIRE_CAUSES[number];
const retireCopy: Record<Exclude<SuiteRetireCause, "runner_changed">, { title: string; summary: string }> = {
  pr_closed: { title: "Stopped: the pull request was closed", summary: "The pull request was merged or closed before the registered suites finished, so Bugspray stopped waiting and cancelled the run. Nothing failed." },
  head_moved: { title: "Superseded by a newer commit", summary: "A newer commit was pushed to this pull request. The registered suites run on that commit instead; this one's run was cancelled. Nothing failed." },
  not_eligible: { title: "Stopped: the pull request is no longer eligible", summary: "The pull request became a draft or no longer matches this repository's suites policy, so Bugspray stopped and cancelled the run. Nothing failed. It runs again once the pull request is eligible." }
};
/**
 * Concludes the newest in-progress generation of the check on `candidate` as neutral. Only the broker calls this,
 * after verifying the pull request moved on. Returns whether it concluded one.
 */
export async function concludeSupersededSuiteCheck(client: GitHubRepositoryClient, appId: string, operation: { pr: number; candidate: string; policyDigest: string; cause: Exclude<SuiteRetireCause, "runner_changed"> }) {
  const externalId = `automatic-pr:v1:${operation.pr}:${operation.candidate}:${operation.policyDigest}`;
  const latest = (await listSuiteChecks(client, appId, operation.candidate, externalId))[0];
  if (!latest || latest.status === "completed") return "unchanged" as const;
  const copy = retireCopy[operation.cause];
  const body = JSON.stringify({ status: "completed", conclusion: "neutral", output: { title: copy.title, summary: `${copy.summary}\n\n- **Commit:** \`${operation.candidate}\`` } });
  const observed = await writeCheckRun(client, latest.id, body, async () => undefined, "automatic_check_retire_unknown");
  if (observed.id !== latest.id || observed.status !== "completed" || observed.conclusion !== "neutral") throw new Error("automatic_check_state_not_applied");
  return "concluded" as const;
}

/** Publishes one generation of the check, bound to its request before dispatch so late older results cannot turn it green. */
export async function publishSuiteCheck(client: GitHubRepositoryClient, appId: string, operation: SuiteCheckOperation, copy: { pending: string; passed: string }) {
  const { json } = client;
  const id = actionsId;
  const externalId = `automatic-pr:v1:${operation.pr}:${operation.candidate}:${operation.policyDigest}`;
  const listChecks = () => listSuiteChecks(client, appId, operation.candidate, externalId);
  const previous = await listChecks();
  const latest = previous[0];
  const requestExternalId = operation.request ? `${externalId}:request:${operation.request.requestId}` : undefined;
  // GitHub's documented update schema has no null-conclusion reset. Reopen with
  // a fresh check, and bind it before dispatch so late older results cannot turn it green.
  if (operation.state !== "pending" && operation.request && latest?.external_id !== requestExternalId && !(latest?.external_id === externalId && latest.status === "completed")) throw new Error("automatic_check_request_superseded");
  if (operation.state === "passed" && (!operation.request || !latest)) throw new Error("automatic_check_request_required");
  if (operation.state === "pending" && requestExternalId === latest?.external_id && latest?.status === "completed") return { accepted: true };
  const create = !latest || operation.state === "pending" && (latest.status === "completed" || !operation.request && latest.external_id !== externalId || Boolean(requestExternalId && latest.external_id !== externalId && latest.external_id !== requestExternalId));
  const boundExternalId = requestExternalId ?? (create ? externalId : latest?.external_id) ?? externalId;
  const completed = operation.state !== "pending";
  // GitHub appends annotations on every update, so they go only on the write that completes this run.
  const annotations = operation.state === "failed" && !(latest && !create && latest.status === "completed") ? suiteCheckAnnotations(operation.detail) : [];
  const rendered = renderSuiteCheck({ state: operation.state, candidate: operation.candidate, reason: operation.reason, detail: operation.detail, copy });
  const body = JSON.stringify({ name: AUTOMATIC_PR_CHECK, head_sha: operation.candidate, external_id: boundExternalId,
    status: completed ? "completed" : "in_progress", ...(completed ? { conclusion: operation.state === "passed" ? "success" : "failure" } : {}),
    // "Details" opens the public Actions job or run; the Bugspray report needs an account, so it is only a fallback.
    ...(completed && (operation.detail?.jobUrl || operation.detail?.runUrl) ? { details_url: operation.detail.jobUrl ?? operation.detail.runUrl }
      : operation.detail?.reportUrl ? { details_url: operation.detail.reportUrl } : {}),
    output: { ...rendered, ...(annotations.length ? { annotations } : {}) } });
  const observed = await writeCheckRun(client, create ? undefined : latest!.id, body,
    async () => (await listChecks()).find(r=>r.id > (latest?.id ?? 0) && r.external_id === boundExternalId), "automatic_check_create_unknown");
  if (observed.external_id !== boundExternalId || (completed ? observed.status !== "completed" || observed.conclusion !== (operation.state === "passed" ? "success" : "failure") : observed.status !== "in_progress" || observed.conclusion !== null)) throw new Error("automatic_check_state_not_applied");
  return { accepted: true };
}

/** The check publication a provider asks for. The tenant links its own report page; the broker re-publishes the detail it is given. */
export function suiteCheckRequest(input: { pr: number; candidate: string; policyDigest: string; state: "pending" | "passed" | "failed"; request?: SuiteCiRequest; reason?: AutomaticPrFailure;
  detail?: SuiteCheckDetail; reportUrl?: string }) {
  const { pr, candidate, policyDigest, state, request, reason, detail } = input, reportUrl = detail?.reportUrl ?? input.reportUrl;
  const linked = detail || reportUrl ? { ...detail, ...(reportUrl ? { reportUrl } : {}) } : undefined;
  return { kind: "suite-check" as const, pr, candidate, policyDigest, state, ...(reason ? { reason } : {}), ...(linked ? { detail: linked } : {}), ...(request ? { request } : {}) };
}
/** A one-minute readiness attestation for an environment the provider has just re-verified. */
export const verifiedAttestation = (request: SuiteCiRequest, time: number) =>
  ({ observedAt: new Date(time).toISOString(), expiresAt: new Date(time + 60000).toISOString(), ready: true, environment: request.environment });
/** Read operations every automatic provider needs from its one repository. */
export const repositoryReadOperations = [
  z.object({ kind: z.literal("main") }).strict(),
  z.object({ kind: z.literal("pr"), pr: actionsId }).strict(),
  z.object({ kind: z.literal("open-prs"), page: actionsId }).strict()
] as const;
/** Display links only: the newest accepted run per dispatch title. Trust checks stay in each provider's readResult. */
export function latestRunsByTitle<R extends { id: number; display_title: string; status: string; conclusion: string | null }>(runs: R[], requestIds: string[],
  title: (requestId: string) => string, accept: (run: R) => boolean, url: (run: R) => string) {
  const wanted = new Map(requestIds.map(id => [title(id), id])), found = new Map<string, { runId: number; status: string; conclusion: string | null; url: string }>();
  for (const r of runs) {
    const id = wanted.get(r.display_title);
    if (!id || found.has(id) || !accept(r)) continue;
    found.set(id, { runId: r.id, status: r.status, conclusion: r.conclusion, url: url(r) });
  }
  return found;
}

/** A verification re-derives what it signed; any drift from the bound value refuses. */
export const equal = async (a: unknown, b: unknown) => { if (await planningDigest(a) !== await planningDigest(b)) throw new Error("standing_binding_changed"); };
