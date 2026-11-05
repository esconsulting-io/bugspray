import { z } from "zod";
import { createInstallationToken, type GitHubAppConfig, type GitHubRepositoryRef } from "./github-app.js";
import { boundedBytes, readActionsJsonZip } from "./github-actions-artifact.js";
import { RECORDS_REPOSITORY, RECORDS_WORKFLOW } from "../../shared/records-pilot.js";
import { suiteCiRequestSchema } from "../../shared/suite-ci.js";

const id = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
export const recordsActionsOperationSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("main") }).strict(),
  z.object({ kind: z.literal("runs") }).strict(),
  z.object({ kind: z.literal("baseline"), candidate: z.string().regex(/^[a-f0-9]{40}$/) }).strict(),
  z.object({ kind: z.literal("run"), runId: id }).strict(),
  z.object({ kind: z.literal("artifact"), runId: id, artifactId: id, file: z.enum(["approval.json", "result.json", "outcomes.json"]) }).strict(),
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
    const permissions: Record<string, "read" | "write"> = operation.kind === "main" ? { contents: "read" } : { actions: operation.kind === "dispatch" ? "write" : "read" };
    const token = await createInstallationToken(config, installationId, { repositoryId: repository.id, permissions });
    const prefix = `/repos/${RECORDS_REPOSITORY}`;
    async function read(path: string, init?: RequestInit) {
      const response = await fetch(`${config.apiUrl}${prefix}${path}`, { ...init, signal, redirect: "manual", headers: {
        Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "Bugspray-Records-CI", Authorization: `Bearer ${token}`, ...init?.headers
      } });
      if (!response.ok && response.status !== 302) { await response.body?.cancel(); throw new Error(`records_github_http_${response.status}`); }
      return response;
    }
    const json = async (path: string) => JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(await boundedBytes(await read(path), 1024 * 1024)));
    const workflow = encodeURIComponent(RECORDS_WORKFLOW.split("/").at(-1)!);
    switch (operation.kind) {
      case "main": return json("/git/ref/heads/main");
      case "baseline": return json(`/actions/runs?head_sha=${operation.candidate}&per_page=100`);
      case "runs": return json(`/actions/workflows/${workflow}/runs?event=workflow_dispatch&branch=main&per_page=100`);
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
        const body = JSON.stringify({ ref: "main", inputs: { profile: "records-bugspray", request_json: JSON.stringify(request), approval_run_id: String(operation.approvalRunId) } });
        if (body.length > 60000) throw new Error("records_dispatch_budget_exhausted");
        const response = await read(`/actions/workflows/${workflow}/dispatches`, { method: "POST", headers: { "Content-Type": "application/json" }, body });
        await response.body?.cancel();
        if (response.status !== 204) throw new Error("records_dispatch_not_accepted");
        return { accepted: true };
      }
    }
  };
}
