import type express from "express";
import type { LinkedPullRequestReadiness } from "../../shared/types.js";
import { z } from "zod";
import type { SuiteRegistryStore } from "./suite-registry-store.js";
import { auditCommand } from "./audit-events.js";
import { canManageSuiteDiscovery } from "./suite-discovery-routes.js";
import { HttpError } from "./validation.js";

const requestSchema = z.object({ expectedHeadSha: z.string().regex(/^[a-f0-9]{40}$/) }).strict();
const refusals: Record<string, string> = {
  auto_merge_permission_missing: "The GitHub App lacks permission for this operation. Merging needs Contents: write; updating also needs Pull requests: write.",
  auto_merge_requires_branch_protection: "The base branch must require status checks before Bugspray can merge this PR.",
  auto_merge_not_mergeable: "GitHub is blocking this merge. Check required checks, reviews, conflicts and branch rules on GitHub.",
  auto_merge_head_moved: "The PR commit changed. Link and verify the current commit before merging.",
  auto_merge_pr_not_open: "This pull request is closed.",
  auto_merge_pr_draft: "Mark this pull request ready for review on GitHub before merging.",
  auto_merge_rejected: "GitHub rejected the merge. Check the repository's merge settings.",
  manual_merge_invalid_link: "This fix does not have a valid GitHub PR link and commit.",
  manual_merge_pr_mismatch: "GitHub returned a different pull request. The operation was refused.",
  manual_pr_readiness_unavailable: "GitHub could not report merge readiness. Refresh to try again.",
  manual_update_fork: "Update this fork's branch on GitHub. Bugspray can update branches in the connected repository only.",
  manual_update_not_behind: "This branch cannot be updated automatically. Refresh its status; resolve any conflicts on GitHub.",
  manual_update_rejected: "GitHub refused the branch update. Refresh its status; the head may have changed or conflicts may need resolving."
};

/** Both runtimes resolve the target from persisted verification data; clients submit only the confirmed SHA. */
export function registerFindingPrMergeRoute(app: express.Express, options: {
  store: SuiteRegistryStore;
  merge: (installationId: number, url: string, sha: string) => Promise<{ status: "merged" }>;
  readiness: (installationId: number, url: string, sha: string) => Promise<LinkedPullRequestReadiness>;
  update: (installationId: number, url: string, sha: string) => Promise<{ status: "updating" }>;
}) {
  for (const operation of ["merge", "update", "readiness"] as const) app[operation === "readiness" ? "get" : "post"](`/api/repro-runs/:id/${operation === "readiness" ? "pull-request-readiness" : `${operation}-pull-request`}`, async (req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    let target = req.path;
    let status = 500;
    const actor = String(res.locals.bugsprayActor || "local");
    try {
      if (operation !== "readiness" && !canManageSuiteDiscovery(res.locals)) throw new HttpError(403, "Only a workspace administrator can merge or update pull requests.");
      const request = operation === "readiness" ? undefined : requestSchema.safeParse(req.body);
      if (request && !request.success) throw new HttpError(400, "Confirm the full commit SHA before continuing.");
      const [run] = await options.store.all(`SELECT r.verification_pull_request_url, r.verification_commit_sha
        FROM repro_runs r JOIN findings f ON f.id = r.finding_id
        WHERE r.id = ? AND f.archived_at IS NULL`, [String(req.params.id)]);
      if (!run) throw new HttpError(404, "Fix verification not found.");
      const url = String(run.verification_pull_request_url || "");
      const sha = String(run.verification_commit_sha || "");
      if (!url || !sha) throw new HttpError(409, "Link a fix PR and commit before continuing.");
      const expectedHeadSha = request?.success ? request.data.expectedHeadSha : sha;
      if (operation === "merge" && sha !== expectedHeadSha) throw new HttpError(409, refusals.auto_merge_head_moved!);
      const [settings] = await options.store.all("SELECT github_installation_id FROM settings WHERE id = 1", []);
      const installationId = Number(settings?.github_installation_id);
      if (!Number.isSafeInteger(installationId) || installationId < 1) throw new HttpError(409, "Connect GitHub in Settings before continuing.");
      target = `${url}@${expectedHeadSha}`;
      const result = await options[operation](installationId, url, operation === "readiness" ? sha : expectedHeadSha);
      status = operation === "update" ? 202 : 200;
      res.status(status).json(result);
    } catch (error) {
      const code = error instanceof Error ? error.message : "";
      const refusal = refusals[code];
      const failure = refusal ? new HttpError(code === "auto_merge_permission_missing" ? 403 : 409, refusal) : error;
      status = Number((failure as { status?: number })?.status) || 502;
      next(failure);
    } finally {
      // Audit failures must never turn an already-completed remote merge into an apparent failed merge.
      try { if (operation !== "readiness") await options.store.batch([auditCommand(actor, operation === "merge" ? "MERGE_LINKED_PULL_REQUEST" : "UPDATE_LINKED_PULL_REQUEST", target, status)]); }
      catch (error) { console.warn("Could not audit linked pull request merge", error); }
    }
  });
}
