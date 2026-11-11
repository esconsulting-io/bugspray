import { RECORDS_CI_LEAF_MS } from "./records-ci-timing.js";
import { previewBackendCommand } from "../../shared/preview-selection.js";
import { AUTOMATIC_PR_CHECK, AUTOMATIC_PR_POLICY_PATH, standingAuthorizationSchema } from "../../shared/automatic-pr.js";
import { z } from "zod";
import { createInstallationToken, type GitHubAppConfig, type GitHubRepositoryRef } from "./github-app.js";
import { boundedBytes, readActionsJsonZip } from "./github-actions-artifact.js";
import { RECORDS_REPOSITORY, RECORDS_WORKFLOW } from "../../shared/records-pilot.js";

import { suiteCiRequestSchema } from "../../shared/suite-ci.js";
import { automaticCheckCategoryLabels, explainAutomaticCheckCode } from "../../shared/automatic-check-explanations.js";
import type { AutomaticPrFailure } from "./automatic-pr-evidence.js";

const id = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const code = z.string().regex(/^[a-z0-9_:.-]{1,120}$/);
// Only codes, the exact Records run URL and a tenant report page: this text is public on the pull request.
const checkDetailSchema = z.object({ cause: code.optional(), blockers: z.array(code).max(20).optional(),
  suites: z.array(z.object({ suiteId: code, status: code }).strict()).max(10).optional(),
  runUrl: z.string().regex(/^https:\/\/github\.com\/SynclyUS\/snc-spa\/actions\/runs\/[0-9]+(?:\/attempts\/[0-9]+)?$/i).optional(),
  reportUrl: z.string().regex(/^https:\/\/[a-z0-9-]{1,63}\.bugspray\.io\/automatic-checks\/[0-9]{1,10}\/[a-f0-9]{40}$/).optional() }).strict();
type CheckDetail = z.infer<typeof checkDetailSchema>;
const PENDING = "Waiting for current plan, qualified preview and all three registered suite results. Browser exploration is advisory.";
const PASSED = "All three registered frontend suites passed against the exact candidate and compatible API preview. Browser exploration is advisory.";
// GitHub shows the title and summary first: lead with what happened and whose problem it is.
function failedOutput(reason: AutomaticPrFailure | undefined, detail: CheckDetail | undefined) {
  const primary = explainAutomaticCheckCode(detail?.cause ?? reason ?? "ci_failed_or_missing_evidence");
  const summary = [`**${automaticCheckCategoryLabels[primary.category]}.** ${primary.happened}`, "", `**What to do:** ${primary.next}`,
    ...(detail?.reportUrl ? ["", `[Full explanation, timeline and suite results on Bugspray](${detail.reportUrl})`] : [])].join("\n");
  const lines = [`**Cause code:** \`${primary.code}\`${reason && reason !== primary.code ? ` (${reason})` : ""}`];
  if (detail?.blockers?.length) lines.push("", "**Blockers:**", ...detail.blockers.map(b => `- \`${b}\`: ${explainAutomaticCheckCode(b).title}`));
  if (detail?.suites?.length) lines.push("", "| Suite | Result |", "| --- | --- |", ...detail.suites.map(s => `| \`${s.suiteId}\` | ${s.status.replaceAll("_", " ")} |`));
  if (detail?.runUrl) lines.push("", `**Suite run:** ${detail.runUrl}`);
  return { title: primary.title, summary, text: lines.join("\n") };
}
export const recordsActionsOperationSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("main") }).strict(),
  z.object({ kind: z.literal("pr"), pr: id }).strict(),
  z.object({ kind: z.literal("open-prs"), page: id }).strict(),
  z.object({ kind: z.literal("selection"), pr: id }).strict(),
  z.object({ kind: z.literal("preview-runs"), headSha: z.string().regex(/^[a-f0-9]{40}$/) }).strict(),
  z.object({ kind: z.literal("standing-policy") }).strict(),
  z.object({ kind: z.literal("suite-check"), pr: id, candidate: z.string().regex(/^[a-f0-9]{40}$/), policyDigest: z.string().regex(/^[a-f0-9]{64}$/),
    state: z.enum(["pending","passed","failed"]), reason: z.enum(["candidate_inventory_missing_or_invalid","baseline_missing_or_failed","current_evidence_unavailable_or_invalid","ci_failed_or_missing_evidence"]).optional(), detail: checkDetailSchema.optional(), request: suiteCiRequestSchema.optional() }).strict(),
  z.object({ kind: z.literal("dispatch-standing"), request: suiteCiRequestSchema, authorization: standingAuthorizationSchema }).strict(),
  z.object({ kind: z.literal("runs") }).strict(),
  z.object({ kind: z.literal("baseline"), candidate: z.string().regex(/^[a-f0-9]{40}$/) }).strict(),
  z.object({ kind: z.literal("run"), runId: id }).strict(),
  z.object({ kind: z.literal("artifact"), runId: id, artifactId: id, file: z.enum(["approval.json", "result.json", "outcomes.json", "bugspray-preview.json"]) }).strict(),
  z.object({ kind: z.literal("artifacts"), runId: id }).strict(),
  z.object({ kind: z.literal("dispatch"), request: suiteCiRequestSchema, approvalRunId: id }).strict()
]);
export type RecordsActionsOperation = z.infer<typeof recordsActionsOperationSchema>;
export type RecordsActions = (operation: RecordsActionsOperation, signal: AbortSignal) => Promise<unknown>;

// This is deliberately a single existing pilot workflow, not a general Actions proxy. App
// permissions must already be granted; a failed token mint never asks for a broader credential.
export function directRecordsActions(config: GitHubAppConfig, installationId: number, repository: GitHubRepositoryRef): RecordsActions {
  if (repository.id !== 341532874 || repository.fullName.toLowerCase() !== RECORDS_REPOSITORY) throw new Error("records_repository_not_approved");
  return async (raw, signal) => {
    const operation = recordsActionsOperationSchema.parse(raw);
    const permissions: Record<string, "read" | "write"> = ["main", "standing-policy"].includes(operation.kind) ? { contents: "read" } : ["pr", "open-prs", "selection"].includes(operation.kind) ? { pull_requests: "read" } : operation.kind === "suite-check" ? { checks: "write" } : { actions: ["dispatch", "dispatch-standing"].includes(operation.kind) ? "write" : "read" };
    const token = await createInstallationToken(config, installationId, { repositoryId: repository.id, permissions });
    const prefix = `/repos/${RECORDS_REPOSITORY}`;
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
    // A 100-run GitHub page repeats full repository metadata and can exceed 1 MiB.
    // Keep list coverage while bounding decoded bytes; artifact/content reads retain 1 MiB.
    const runListLimit = 4 * 1024 * 1024;
    const json = async (path: string, limit = 1024 * 1024) => JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(await boundedBytes(await read(path), limit)));
    const workflow = encodeURIComponent(RECORDS_WORKFLOW.split("/").at(-1)!);
    async function dispatchInputs(inputs: Record<string, string>) {
      const body = JSON.stringify({ ref: "main", inputs });
      if (body.length > 60000) throw new Error("records_dispatch_budget_exhausted");
      const response = await read(`/actions/workflows/${workflow}/dispatches`, { method: "POST", headers: { "Content-Type": "application/json" }, body });
      await response.body?.cancel();
      if (response.status !== 204) throw new Error("records_dispatch_not_accepted");
      return { accepted: true };
    }
    switch (operation.kind) {
      case "main": return json("/git/ref/heads/main");
      case "pr": return json(`/pulls/${operation.pr}`);
      case "open-prs": return json(`/pulls?state=open&base=main&per_page=25&page=${operation.page}&sort=created&direction=asc`);
      case "selection": {
        const commentSchema = z.object({ id, body: z.string().max(262144).nullable(), created_at: z.iso.datetime(), user: z.object({ login: z.string().regex(/^[a-zA-Z0-9-]{1,39}(?:\[bot\])?$/) }) });
        const path = `/issues/${operation.pr}/comments?per_page=100`;
        const first = await read(path);
        const last = /<[^>]*[?&]page=([0-9]+)[^>]*>;\s*rel="last"/.exec(first.headers.get("Link") || "");
        const decode = async (response: Response) => z.array(commentSchema).max(100).parse(JSON.parse(new TextDecoder().decode(await boundedBytes(response,1024*1024))));
        let page = last ? Number(last[1]) : 1, permissions = 0;
        if (!Number.isSafeInteger(page) || page < 1) throw new Error("selection_page_invalid");
        let comments = page === 1 ? await decode(first) : (await first.body?.cancel(), await decode(await read(`${path}&page=${page}`)));
        for (let pages=0; pages<3; pages++) {
          for (const comment of [...comments].reverse()) {
            const backend = previewBackendCommand(comment.body || ""); if (!backend) continue;
            if (++permissions>10) throw new Error("selection_permission_budget_exhausted");
            const permission = z.object({ permission: z.string() }).parse(await json(`/collaborators/${encodeURIComponent(comment.user.login)}/permission`)).permission;
            if (["admin","write","maintain"].includes(permission)) return { commentId: comment.id, createdAt: comment.created_at, backend };
          }
          if (page === 1) return { commentId: null, createdAt: null, backend: {kind:"dev-next",origin:"https://api.next.syncly-dev.net"} };
          page--; comments = await decode(await read(`${path}&page=${page}`));
        }
        throw new Error("selection_history_budget_exhausted");
      }
      case "preview-runs": return json(`/actions/workflows/pr-preview-deploy.yml/runs?head_sha=${operation.headSha}&per_page=100`, runListLimit);
      case "suite-check": {
        const externalId = `automatic-pr:v1:${operation.pr}:${operation.candidate}:${operation.policyDigest}`;
        const listChecks = async () => z.object({ check_runs: z.array(z.object({ id, name: z.string(), external_id: z.string().nullable(), status: z.enum(["queued","in_progress","completed"]), conclusion: z.string().nullable(), app: z.object({ id }) })).max(100) }).parse(await json(`/commits/${operation.candidate}/check-runs?check_name=${encodeURIComponent(AUTOMATIC_PR_CHECK)}&app_id=${encodeURIComponent(config.appId)}&filter=latest&per_page=100`)).check_runs.filter(r=>r.name === AUTOMATIC_PR_CHECK && r.app.id === Number(config.appId) && (r.external_id === externalId || /^:request:[a-f0-9]{64}$/.test(r.external_id?.slice(externalId.length) ?? "") && r.external_id?.startsWith(externalId))).sort((a,b)=>b.id-a.id);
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
        const body = JSON.stringify({ name: AUTOMATIC_PR_CHECK, head_sha: operation.candidate, external_id: boundExternalId,
          status: completed ? "completed" : "in_progress", ...(completed ? { conclusion: operation.state === "passed" ? "success" : "failure" } : {}),
          ...(operation.detail?.reportUrl || (completed && operation.detail?.runUrl) ? { details_url: operation.detail?.reportUrl ?? operation.detail?.runUrl } : {}),
          output: operation.state === "failed" ? failedOutput(operation.reason, operation.detail)
            : { title: "Registered suite validation", summary: operation.state === "passed" ? PASSED : PENDING } });
        let observed;
        try {
          const response = await read(create ? "/check-runs" : `/check-runs/${latest!.id}`, { method: create ? "POST" : "PATCH", headers: { "Content-Type": "application/json" }, body });
          observed = z.object({ id, status: z.string(), conclusion: z.string().nullable(), external_id: z.string() }).parse(JSON.parse(new TextDecoder().decode(await boundedBytes(response,1024*1024))));
        } catch (error) {
          if (!create) throw error;
          // An accepted POST can lose its response. Observe once; never repeat the POST.
          observed = (await listChecks()).find(r=>r.id > (latest?.id ?? 0) && r.external_id === boundExternalId);
          if (!observed) throw new Error("automatic_check_create_unknown");
        }
        if (observed.external_id !== boundExternalId || (completed ? observed.status !== "completed" || observed.conclusion !== (operation.state === "passed" ? "success" : "failure") : observed.status !== "in_progress" || observed.conclusion !== null)) throw new Error("automatic_check_state_not_applied");
        return { accepted: true };
      }
      case "standing-policy": return json(`/contents/${AUTOMATIC_PR_POLICY_PATH}?ref=main`);
      case "dispatch-standing": {
        if (operation.request.identity.scope.repository !== RECORDS_REPOSITORY) throw new Error("records_standing_binding");
        return dispatchInputs({ profile: "records-bugspray", request_json: JSON.stringify(operation.request), standing_policy_json: JSON.stringify(operation.authorization) });
      }
      case "baseline": return json(`/actions/runs?head_sha=${operation.candidate}&per_page=100`, runListLimit);
      case "runs": return json(`/actions/workflows/${workflow}/runs?event=workflow_dispatch&branch=main&per_page=100`, runListLimit);
      case "run": return json(`/actions/runs/${operation.runId}`);
      case "artifacts": return json(`/actions/runs/${operation.runId}/artifacts?per_page=100`);
      case "artifact": {
        const metadata = await json(`/actions/artifacts/${operation.artifactId}`);
        if (metadata.expired || metadata.workflow_run?.id !== operation.runId || metadata.size_in_bytes > 1024 * 1024) throw new Error("records_artifact_binding_or_budget");
        const response = await read(`/actions/artifacts/${operation.artifactId}/zip`);
        let archive = response;
        if (response.status === 302) {
          const url = new URL(response.headers.get("Location") || ""); await response.body?.cancel();
          if (url.protocol !== "https:" || url.username || url.password || url.port || ![".blob.core.windows.net", ".actions.githubusercontent.com"].some(suffix => url.hostname.endsWith(suffix))) throw new Error("records_artifact_redirect_rejected");
          // Signed download URL receives no App token. Never log it or allow another redirect.
          archive = await fetch(url, { signal, redirect: "manual" });
          if (!archive.ok) { await archive.body?.cancel(); throw new Error("records_artifact_download_failed"); }
        }
        return { text: readActionsJsonZip(await boundedBytes(archive, 1024 * 1024), operation.file, 768 * 1024) };
      }
      case "dispatch": {
        const request = operation.request;
        if (request.identity.scope.repository !== RECORDS_REPOSITORY || !request.deliveryPolicyDigest) throw new Error("records_dispatch_binding");
        return dispatchInputs({ profile: "records-bugspray", request_json: JSON.stringify(request), approval_run_id: String(operation.approvalRunId) });
      }
    }
  };
}
