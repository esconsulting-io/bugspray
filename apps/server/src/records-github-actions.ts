import { previewBackendCommand } from "../../shared/preview-selection.js";
import { AUTOMATIC_PR_POLICY_PATH, standingAuthorizationSchema } from "../../shared/automatic-pr.js";
import { z } from "zod";
import type { GitHubAppConfig, GitHubRepositoryRef } from "./github-app.js";
import { boundedBytes } from "./github-actions-artifact.js";
import { RECORDS_MANIFEST_PATH, RECORDS_REPOSITORY, RECORDS_WORKFLOW } from "../../shared/records-pilot.js";
import { suiteCiRequestSchema } from "../../shared/suite-ci.js";
import { actionsId as id, githubRepositoryClient, repositoryReadOperations, publishSuiteCheck, suiteCheckOperationSchema, suiteCheckPermissions } from "./github-suite-actions.js";

const PENDING = "Waiting for a current plan, qualified preview and the selected suite results. Browser exploration is advisory.";
export const recordsActionsOperationSchema = z.discriminatedUnion("kind", [
  ...repositoryReadOperations,
  z.object({ kind: z.literal("selection"), pr: id }).strict(),
  z.object({ kind: z.literal("preview-runs"), headSha: z.string().regex(/^[a-f0-9]{40}$/) }).strict(),
  z.object({ kind: z.literal("standing-policy") }).strict(),
  // The suite manifest at the exact runner commit: it names the standing job the runner verifies.
  z.object({ kind: z.literal("standing-manifest"), commit: z.string().regex(/^[a-f0-9]{40}$/) }).strict(),
  // Only the exact Records run URL is linked from this public check.
  suiteCheckOperationSchema("SynclyUS/snc-spa"),
  z.object({ kind: z.literal("dispatch-standing"), request: suiteCiRequestSchema, authorization: standingAuthorizationSchema }).strict(),
  z.object({ kind: z.literal("runs") }).strict(),
  // Files the exact candidate changes against main (three-dot, as the PR diff). Read-only.
  z.object({ kind: z.literal("candidate-files"), candidate: z.string().regex(/^[a-f0-9]{40}$/) }).strict(),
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
    const client = await githubRepositoryClient(config, installationId, { id: repository.id, fullName: RECORDS_REPOSITORY }, suiteCheckPermissions(operation.kind), signal);
    const { read, json } = client;
    // A 100-run GitHub page repeats full repository metadata and can exceed 1 MiB.
    // Keep list coverage while bounding decoded bytes; artifact/content reads retain 1 MiB.
    const runListLimit = 4 * 1024 * 1024;
    const workflow = encodeURIComponent(RECORDS_WORKFLOW.split("/").at(-1)!);
    const dispatchInputs = (inputs: Record<string, string>) => client.dispatch(RECORDS_WORKFLOW, "main", inputs);
    switch (operation.kind) {
      case "main": return json("/git/ref/heads/main");
      case "pr": return json(`/pulls/${operation.pr}`);
      case "candidate-files": return json(`/compare/main...${operation.candidate}?per_page=1`);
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
        const count = operation.request?.selectedSuiteIds.length;
        return publishSuiteCheck(client, config.appId, operation, { pending: PENDING,
          passed: `${count ?? "All"} selected suite${count === 1 ? "" : "s"} passed against the exact candidate and qualified backend. Browser exploration is advisory.` });
      }
      case "standing-policy": return json(`/contents/${AUTOMATIC_PR_POLICY_PATH}?ref=main`);
      case "standing-manifest": return json(`/contents/${RECORDS_MANIFEST_PATH}?ref=${operation.commit}`);
      case "dispatch-standing": {
        if (operation.request.identity.scope.repository !== RECORDS_REPOSITORY) throw new Error("records_standing_binding");
        return dispatchInputs({ profile: "records-bugspray", request_json: JSON.stringify(operation.request), standing_policy_json: JSON.stringify(operation.authorization) });
      }
      case "baseline": return json(`/actions/runs?head_sha=${operation.candidate}&per_page=100`, runListLimit);
      case "runs": return json(`/actions/workflows/${workflow}/runs?event=workflow_dispatch&branch=main&per_page=100`, runListLimit);
      case "run": return json(`/actions/runs/${operation.runId}`);
      case "artifacts": return json(`/actions/runs/${operation.runId}/artifacts?per_page=100`);
      case "artifact": return client.artifact(operation.runId, operation.artifactId, operation.file);
      case "dispatch": {
        const request = operation.request;
        if (request.identity.scope.repository !== RECORDS_REPOSITORY || !request.deliveryPolicyDigest) throw new Error("records_dispatch_binding");
        return dispatchInputs({ profile: "records-bugspray", request_json: JSON.stringify(request), approval_run_id: String(operation.approvalRunId) });
      }
    }
  };
}
